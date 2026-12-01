import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  type Conversation,
  type ConversationId,
  configure,
  type Harness,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { type EnvBuilder, messageContent } from "./attachments";
import { type BindTarget, bindAddress } from "./bind";
import {
  ChannelsDoc,
  conversationAddresses,
  deleteConversation,
  findBinding,
  setBinding,
} from "./doc";
import { type EventsWatch, watchEvents } from "./events";
import type { Reporter } from "./report";
import type { AdapterLookup } from "./send";
import { deliveryStatus } from "./status";
import { messageData, submission } from "./submission";
import type {
  AdapterReport,
  AddressKey,
  ChannelRegistration,
  ChannelResponse,
  ChannelsOptions,
  DeliverOptions,
  DeliveryReceipt,
  DeliveryStatus,
  InboundMessage,
  ResponseResult,
} from "./types";

const context = BACKGROUND_CONTEXT;

export type ChannelsHub = {
  start(): Promise<void>;
  stop(): Promise<void>;
  register(channel: string, registration: ChannelRegistration): Promise<void>;
  unregister(channel: string): Promise<void>;
  deliver(
    channel: string,
    message: InboundMessage,
    options?: DeliverOptions,
  ): Promise<DeliveryReceipt | undefined>;
  bind(target: BindTarget, conversationId: ConversationId): Promise<void>;
  addresses(conversationId: ConversationId): Promise<AddressKey[]>;
  conversationOf(key: AddressKey): Promise<ConversationId | undefined>;
  status(deliveryId: SubmissionId): Promise<DeliveryStatus | undefined>;
  cancel(key: AddressKey): Promise<void>;
  clear(key: AddressKey): Promise<void>;
  compact(key: AddressKey): Promise<void>;
  end(key: AddressKey): Promise<void>;
  respond(key: AddressKey, response: ChannelResponse): Promise<ResponseResult>;
};

export type HubSetup = {
  options: ChannelsOptions;
  channels: Map<string, ChannelRegistration>;
  registration(channel: string): ChannelRegistration;
  adapterFor: AdapterLookup;
  activate(channel: string): void;
  deactivate(channel: string): void;
  report: Reporter;
  env: EnvBuilder | undefined;
};

export type HubOptions = { env?: EnvBuilder };

export function createHub(harness: Harness, setup: HubSetup): ChannelsHub {
  const tails = new Map<string, Promise<unknown>>();
  const tailChannels = new Map<string, string>();
  const controller = new AbortController();
  const started = new Map<
    string,
    { registration: ChannelRegistration; ready: Promise<void> }
  >();
  const transitions = new Map<string, Promise<void>>();
  let starting: Promise<void> | undefined;
  let watching: Promise<EventsWatch> | undefined;
  let stopping: Promise<void> | undefined;

  function serial<T>(key: AddressKey, run: () => Promise<T>): Promise<T> {
    if (stopping !== undefined)
      return Promise.reject(new Error("Channels hub is stopped"));
    const id = JSON.stringify([key.channel, key.address]);
    const result = (tails.get(id) ?? Promise.resolve()).then(run);
    const tail = result.catch(() => undefined);
    tails.set(id, tail);
    tailChannels.set(id, key.channel);
    void tail.then(() => {
      if (tails.get(id) !== tail) return;
      tails.delete(id);
      tailChannels.delete(id);
    });
    return result;
  }

  async function conversationFor(
    key: AddressKey,
    message: InboundMessage,
    registration: ChannelRegistration,
    create: boolean,
  ): Promise<ConversationId | undefined> {
    const canonical = {
      channel: key.channel,
      address: message.conversationAddress ?? key.address,
    };
    const factory = create ? registration.conversation : undefined;
    return harness.commit(async (tx) => {
      const state = await tx.doc(ChannelsDoc);
      const existing = findBinding(state, key);
      if (existing !== undefined) return existing.conversationId;
      const bound = findBinding(state, canonical);
      if (bound !== undefined) {
        setBinding(state, key, {
          conversationId: bound.conversationId,
          via: canonical.address,
        });
        return bound.conversationId;
      }
      const created = factory?.(message, { channel: key.channel });
      if (created === undefined) return undefined;
      const record = await tx.createConversation({
        ownership: { kind: "ownerless" },
      });
      await configure(tx, record.id, created.agent ?? {});
      await created.init?.(tx, record.id);
      await bindAddress(tx, canonical, record.id);
      if (key.address !== canonical.address)
        setBinding(state, key, {
          conversationId: record.id,
          via: canonical.address,
        });
      return record.id;
    }, context);
  }

  async function admit(
    key: AddressKey,
    message: InboundMessage,
    registration: ChannelRegistration,
    options: Required<DeliverOptions>,
    conversationId: ConversationId,
  ): Promise<DeliveryReceipt | undefined> {
    const conversation = await harness.conversation(conversationId, context);
    if (conversation === undefined)
      throw new Error(`Conversation ${conversationId} not found`);
    const content = await messageContent(
      message,
      {
        adapter: registration.adapter,
        env: setup.env,
        read: harness,
        conversationId,
      },
      context,
    );
    const admitted = await harness.commit(async (tx) => {
      const known = await tx.submissionByRequest(
        conversationId,
        message.requestId,
      );
      if (known !== undefined)
        return { submissionId: known.id, duplicate: true };
      const state = await tx.doc(ChannelsDoc);
      const stored = findBinding(state, key);
      if (message.addressData !== undefined || message.cursor !== undefined) {
        const addressData = message.addressData ?? stored?.addressData;
        const cursor = message.cursor ?? stored?.cursor;
        setBinding(state, key, {
          conversationId,
          ...(addressData === undefined ? {} : { addressData }),
          ...(stored?.via === undefined ? {} : { via: stored.via }),
          ...(cursor === undefined ? {} : { cursor }),
        });
      }
      const storedData = stored?.addressData;
      const addressData =
        message.addressData ??
        (storedData === undefined ? undefined : copyJson(storedData));
      const data = messageData(key, message, addressData);
      const draft = submission(message.requestId, content, data, options);
      const submissionId = await conversation.admit(tx, draft);
      return { submissionId, duplicate: false };
    }, context);
    setup.report({ kind: "admitted", ...key, conversationId, ...admitted });
    return { submissionId: admitted.submissionId, conversationId };
  }

  const deliver: ChannelsHub["deliver"] = async (channel, message, options) => {
    const registration = setup.registration(channel);
    const key = { channel, address: message.address };
    const canonical = {
      channel,
      address: message.conversationAddress ?? message.address,
    };
    const resolved = {
      whenBusy:
        options?.whenBusy ??
        registration.whenBusy ??
        setup.options.whenBusy ??
        "queue",
      run: options?.run ?? true,
      create: options?.create ?? true,
    };
    const conversationId = await serial(canonical, () =>
      conversationFor(
        key,
        message,
        registration,
        resolved.run && resolved.create,
      ),
    );
    if (conversationId === undefined) {
      setup.report({ kind: "ignored", ...key });
      return undefined;
    }
    return serial(key, () =>
      admit(key, message, registration, resolved, conversationId),
    );
  };

  async function bind(target: BindTarget, conversationId: ConversationId) {
    setup.registration(target.channel);
    return serial(target, () =>
      harness.commit((tx) => bindAddress(tx, target, conversationId), context),
    );
  }

  function atAddress(
    key: AddressKey,
    run: (conversation: Conversation) => Promise<void>,
  ): Promise<void> {
    return serial(key, async () => {
      const state = await harness.snapshot(ChannelsDoc, context);
      const binding = findBinding(state, key);
      if (binding === undefined) return;
      const conversation = await harness.conversation(
        binding.conversationId,
        context,
      );
      if (conversation !== undefined) await run(conversation);
    });
  }

  const cancel = (conversation: Conversation) =>
    conversation.abort(context, { background: true });
  const cancelAt = (key: AddressKey) => atAddress(key, cancel);
  const clear = (key: AddressKey) =>
    atAddress(key, async (conversation) => {
      await cancel(conversation);
      await conversation.reset(undefined, context);
    });
  const compact = (key: AddressKey) =>
    atAddress(key, async (conversation) => {
      await conversation.compact(undefined, context);
    });
  const end = (key: AddressKey) =>
    atAddress(key, async (conversation) => {
      await cancel(conversation);
      await harness.commit(async (tx) => {
        const state = await tx.doc(ChannelsDoc);
        deleteConversation(state, conversation.id);
      }, context);
    });

  async function respond(
    key: AddressKey,
    response: ChannelResponse,
  ): Promise<ResponseResult> {
    return serial(key, async () => {
      const responders = setup.options.responders;
      const prefix = response.ref.split(":", 1)[0];
      if (responders === undefined || !Object.hasOwn(responders, prefix))
        return "not_found";
      const responder = responders[prefix];
      const state = await harness.snapshot(ChannelsDoc, context);
      const binding = findBinding(state, key);
      if (binding === undefined) return "not_found";
      return responder(harness, binding.conversationId, response, context);
    });
  }

  async function addresses(conversationId: ConversationId) {
    const state = await harness.snapshot(ChannelsDoc, context);
    return conversationAddresses(state, conversationId);
  }

  async function conversationOf(key: AddressKey) {
    const state = await harness.snapshot(ChannelsDoc, context);
    return findBinding(state, key)?.conversationId;
  }

  function adapterContext(channel: string, signal: AbortSignal) {
    async function command<T>(run: () => Promise<T>): Promise<T> {
      setup.registration(channel);
      return run();
    }
    return {
      deliver: (message: InboundMessage, options?: DeliverOptions) =>
        deliver(channel, message, options),
      cancel: (address: string) =>
        command(() => cancelAt({ channel, address })),
      clear: (address: string) => command(() => clear({ channel, address })),
      compact: (address: string) =>
        command(() => compact({ channel, address })),
      end: (address: string) => command(() => end({ channel, address })),
      bind: (address: string, conversationId: ConversationId) =>
        command(() => bind({ channel, address }, conversationId)),
      respond: (address: string, response: ChannelResponse) =>
        command(() => respond({ channel, address }, response)),
      binding: async (address: string) => {
        const state = await harness.snapshot(ChannelsDoc, context);
        return findBinding(state, { channel, address });
      },
      report: (report: AdapterReport) => setup.report({ ...report, channel }),
      signal,
    };
  }

  async function drain(channel?: string): Promise<void> {
    await Promise.all(
      [...tails]
        .filter(
          ([id]) => channel === undefined || tailChannels.get(id) === channel,
        )
        .map(([, tail]) => tail),
    );
  }

  async function ensureWatcher(registration: ChannelRegistration) {
    if (registration.adapter.events === undefined) return;
    watching ??= watchEvents(harness, setup.adapterFor, setup.report);
    await watching;
  }

  async function startAdapter(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    if (setup.channels.get(channel) !== registration) return;
    await registration.adapter.start?.(
      adapterContext(channel, controller.signal),
    );
    if (setup.channels.get(channel) === registration) setup.activate(channel);
  }

  function launch(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    const existing = started.get(channel);
    if (existing?.registration === registration) return existing.ready;
    const ready = startAdapter(channel, registration);
    started.set(channel, { registration, ready });
    return ready;
  }

  async function startAll(): Promise<void> {
    const registrations = [...setup.channels];
    await Promise.all(
      registrations.map(([channel, registration]) =>
        launch(channel, registration),
      ),
    );
    await Promise.all(
      registrations.map(([, registration]) => ensureWatcher(registration)),
    );
  }

  function start(): Promise<void> {
    if (starting !== undefined || stopping !== undefined)
      return Promise.reject(new Error("Channels hub can only start once"));
    starting = startAll();
    return starting;
  }

  function transition(
    channel: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const previous = transitions.get(channel) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(run);
    transitions.set(channel, result);
    void result.then(
      () => {
        if (transitions.get(channel) === result) transitions.delete(channel);
      },
      () => {
        if (transitions.get(channel) === result) transitions.delete(channel);
      },
    );
    return result;
  }

  async function add(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    if (stopping !== undefined) throw new Error("Channels hub is stopped");
    if (setup.channels.has(channel))
      throw new Error(`Channel ${channel} exists`);
    setup.channels.set(channel, registration);
    setup.deactivate(channel);
    if (starting === undefined) return;
    try {
      await launch(channel, registration);
      await ensureWatcher(registration);
    } catch (error) {
      if (setup.channels.get(channel) === registration)
        setup.channels.delete(channel);
      if (started.get(channel)?.registration === registration)
        started.delete(channel);
      await Promise.resolve()
        .then(() => registration.adapter.stop?.())
        .catch(() => undefined);
      throw error;
    }
  }

  function register(
    channel: string,
    registration: ChannelRegistration,
  ): Promise<void> {
    return transition(channel, () => add(channel, registration));
  }

  async function remove(channel: string): Promise<void> {
    if (stopping !== undefined) throw new Error("Channels hub is stopped");
    if (setup.channels.get(channel) === undefined) return;
    setup.channels.delete(channel);
    setup.deactivate(channel);
    const current = started.get(channel);
    if (current === undefined) return;
    await current.ready.catch(() => undefined);
    await drain(channel);
    try {
      await current.registration.adapter.stop?.();
    } finally {
      if (started.get(channel) === current) started.delete(channel);
    }
  }

  function unregister(channel: string): Promise<void> {
    return transition(channel, () => remove(channel));
  }

  async function stopAdapters(): Promise<void> {
    await starting?.catch(() => undefined);
    await Promise.all(
      [...transitions.values()].map((pending) =>
        pending.catch(() => undefined),
      ),
    );
    await Promise.all(
      [...started.values()].map(({ ready }) => ready.catch(() => undefined)),
    );
    await drain();
    const watcher = await watching;
    await watcher?.stop();
    controller.abort();
    if (starting === undefined) return;
    await Promise.all(
      [...started.values()].map(({ registration }) =>
        registration.adapter.stop?.(),
      ),
    );
  }

  function stop(): Promise<void> {
    stopping ??= stopAdapters();
    return stopping;
  }

  return {
    start,
    stop,
    register,
    unregister,
    deliver,
    bind,
    cancel: cancelAt,
    clear,
    compact,
    end,
    respond,
    addresses,
    conversationOf,
    status: (deliveryId) => deliveryStatus(harness, deliveryId),
  };
}
