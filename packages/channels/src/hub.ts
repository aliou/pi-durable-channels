import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  type ConversationId,
  configure,
  type Harness,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { createAdapterRuntime } from "./adapter-runtime";
import { type EnvBuilder, messageContent } from "./attachments";
import { type BindTarget, bindAddress } from "./bind";
import { createConversationOperations } from "./conversation-operations";
import { ChannelsDoc, findBinding, setBinding } from "./doc";
import type { Presentation } from "./presentation";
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
import { assertWritable } from "./writable";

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
  presentation: Presentation;
  activate(channel: string): void;
  deactivate(channel: string): void;
  report: Reporter;
  env: EnvBuilder | undefined;
};

export type HubOptions = { env?: EnvBuilder };

export function createHub(harness: Harness, setup: HubSetup): ChannelsHub {
  const { isWritable } = setup.options;
  const tails = new Map<string, Promise<unknown>>();
  const tailChannels = new Map<string, string>();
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
    canonical: AddressKey,
    message: InboundMessage,
    registration: ChannelRegistration,
    create: boolean,
  ): Promise<ConversationId | undefined> {
    const factory = create ? registration.conversation : undefined;
    return harness.commit(async (tx) => {
      const state = await tx.doc(ChannelsDoc);
      const existing = findBinding(state, key);
      const bound = existing ?? findBinding(state, canonical);
      if (bound !== undefined) {
        if (isWritable !== undefined)
          await assertWritable(isWritable, tx, key, bound.conversationId);
        else if (existing === undefined)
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
      if (isWritable !== undefined)
        await assertWritable(isWritable, tx, key, record.id);
      await bindAddress(tx, canonical, record.id);
      if (isWritable === undefined && key.address !== canonical.address)
        setBinding(state, key, {
          conversationId: record.id,
          via: canonical.address,
        });
      return record.id;
    }, context);
  }

  async function admit(
    key: AddressKey,
    canonical: AddressKey,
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
      const state =
        isWritable === undefined ? undefined : await tx.doc(ChannelsDoc);
      const exact = state === undefined ? undefined : findBinding(state, key);
      if (isWritable !== undefined && state !== undefined) {
        const bound = exact ?? findBinding(state, canonical);
        if (bound?.conversationId !== conversationId)
          throw new Error(`Stale binding for ${key.channel}:${key.address}`);
        await assertWritable(isWritable, tx, key, conversationId);
      }
      const known = await tx.submissionByRequest(
        conversationId,
        message.requestId,
      );
      if (state !== undefined && exact === undefined)
        setBinding(state, key, { conversationId, via: canonical.address });
      if (known !== undefined)
        return { submissionId: known.id, duplicate: true };
      const bindings = state === undefined ? await tx.doc(ChannelsDoc) : state;
      const stored = findBinding(bindings, key);
      if (message.addressData !== undefined || message.cursor !== undefined) {
        const addressData = message.addressData ?? stored?.addressData;
        const cursor = message.cursor ?? stored?.cursor;
        setBinding(bindings, key, {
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
      if (isWritable !== undefined)
        await assertWritable(isWritable, tx, key, conversationId);
      if (options.run && registration.adapter.presentation !== undefined) {
        const { author: _author, ...target } = data;
        const destination = registration.adapter.presentation.target(target);
        if (destination !== undefined)
          await setup.presentation.enroll(
            tx,
            submissionId,
            target,
            destination,
          );
      }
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
        canonical,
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
      admit(key, canonical, message, registration, resolved, conversationId),
    );
  };

  const operations = createConversationOperations(harness, {
    registration: setup.registration,
    responders: setup.options.responders,
    isWritable,
    serial,
  });

  function adapterContext(channel: string, signal: AbortSignal) {
    async function command<T>(run: () => Promise<T>): Promise<T> {
      setup.registration(channel);
      return run();
    }
    return {
      deliver: (message: InboundMessage, options?: DeliverOptions) =>
        deliver(channel, message, options),
      cancel: (address: string) =>
        command(() => operations.cancel({ channel, address })),
      clear: (address: string) =>
        command(() => operations.clear({ channel, address })),
      compact: (address: string) =>
        command(() => operations.compact({ channel, address })),
      end: (address: string) =>
        command(() => operations.end({ channel, address })),
      bind: (address: string, conversationId: ConversationId) =>
        command(() => operations.bind({ channel, address }, conversationId)),
      respond: (address: string, response: ChannelResponse) =>
        command(() => operations.respond({ channel, address }, response)),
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

  const runtime = createAdapterRuntime(harness, {
    channels: setup.channels,
    adapterFor: setup.adapterFor,
    presentation: setup.presentation,
    activate: setup.activate,
    deactivate: setup.deactivate,
    report: setup.report,
    stopped: () => stopping !== undefined,
    context: adapterContext,
    drain,
  });

  function stop(): Promise<void> {
    stopping ??= runtime.stop();
    return stopping;
  }

  return {
    start: runtime.start,
    stop,
    register: runtime.register,
    unregister: runtime.unregister,
    deliver,
    ...operations,
    status: (deliveryId) => deliveryStatus(harness, deliveryId),
  };
}
