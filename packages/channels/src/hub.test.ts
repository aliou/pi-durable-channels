import {
  context,
  conversationOf,
  entriesOf,
  eventually,
  gate,
  holdTool,
  MODEL,
  textOf,
} from "@aliou/pi-durable-testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type ConversationId,
  defineDoc,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { startedAdapter, testAdapter } from "../../recording/test-adapter";
import { accepted, createWeb, inbound, setup, stateOf } from "../test/support";
import type { AdapterStart } from "./index";
import { ChannelsDoc, ConversationReadOnlyError, findBinding } from "./index";

describe("delivery", () => {
  it("rolls back a submission when the final policy check refuses it", async () => {
    const test = setup({
      isWritable: async ({ reader, channel, address }) => {
        const bindings = await reader.doc(ChannelsDoc);
        return findBinding(bindings, { channel, address })?.cursor !== "denied";
      },
    });
    const storage = new MemoryStorage();
    const { harness, hub } = await test.open(storage);
    const message = inbound("one", "evt-1", {
      conversationAddress: "canonical",
      cursor: "denied",
      addressData: { source: "test" },
    });
    await expect(hub.deliver("web", message)).rejects.toBeInstanceOf(
      ConversationReadOnlyError,
    );
    const canonical = { channel: "web", address: "canonical" };
    const id = await hub.conversationOf(canonical);
    if (id === undefined) throw new Error("creation did not commit");
    await expect(hub.addresses(id)).resolves.toEqual([canonical]);
    const conversation = await conversationOf(harness, id);
    const entries = await entriesOf(conversation);
    expect(entries.some(({ kind }) => kind === "channel.message")).toBe(false);
    const submissions = await storage.scanSubmissions(
      {},
      10,
      undefined,
      context,
    );
    expect(submissions.items).toEqual([]);
    expect(test.channelReports).toEqual([]);
    await harness.close(context);
  });

  it("checks the requested address and resolved conversation through both entry points", async () => {
    const { adapter, started } = startedAdapter();
    const denied = new Set<ConversationId>();
    const test = setup({
      adapter,
      isWritable: ({ conversationId }) => !denied.has(conversationId),
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const first = await deliver(inbound("one", "evt-1"));
    const second = await deliver(inbound("two", "evt-2", { address: "other" }));
    denied.add(first.conversationId);
    await expect(
      hub.deliver(
        "web",
        inbound("one", "evt-1", { conversationAddress: "other" }),
        {
          run: false,
          whenBusy: "steer",
        },
      ),
    ).rejects.toMatchObject({
      name: "ConversationReadOnlyError",
      code: "conversation_read_only",
      channel: "web",
      address: "thread-1",
      conversationId: first.conversationId,
    });
    const alias = inbound("one", "evt-1", {
      address: "alias",
      conversationAddress: "thread-1",
    });
    await expect(
      started().deliver(alias, { create: false, whenBusy: "queue" }),
    ).rejects.toBeInstanceOf(ConversationReadOnlyError);
    await expect(started().binding("alias")).resolves.toBeUndefined();
    await expect(
      started().deliver(inbound("missing", "evt-3", { address: "missing" }), {
        create: false,
      }),
    ).resolves.toBeUndefined();
    const allowed = await deliver(
      inbound("allowed", "evt-4", { address: "other" }),
    );
    expect(allowed.conversationId).toBe(second.conversationId);
    denied.clear();
    await expect(started().deliver(alias, { create: false })).resolves.toEqual(
      first,
    );
    await expect(started().binding("alias")).resolves.toEqual({
      conversationId: first.conversationId,
      via: "thread-1",
    });
    await harness.waitForIdle(context);
    await hub.stop();
    await harness.close(context);
  });

  it("reads initialized documents and rolls back denied creation", async () => {
    const Policy = defineDoc<{ writable: boolean }>({
      kind: "test.channel-policy",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "current",
      initial: () => ({ writable: true }),
      checkpointWhen: () => false,
    });
    const test = setup({
      conversation: () => ({
        ...createWeb(),
        init: async (tx, id) => {
          const policy = await tx.doc(Policy, id);
          policy.writable = false;
        },
      }),
      isWritable: async ({ reader, conversationId }) => {
        const policy = await reader.doc(Policy, conversationId);
        return policy.writable;
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await expect(
      hub.deliver(
        "web",
        inbound("one", "evt-1", {
          conversationAddress: "canonical",
        }),
      ),
    ).rejects.toBeInstanceOf(ConversationReadOnlyError);
    const conversations = await harness.commit(
      (tx) => tx.scanConversations({}, 10),
      context,
    );
    expect(conversations.items).toEqual([]);
    await expect(
      hub.conversationOf({ channel: "web", address: "canonical" }),
    ).resolves.toBeUndefined();
    await expect(
      hub.conversationOf({ channel: "web", address: "thread-1" }),
    ).resolves.toBeUndefined();
    await harness.close(context);
  });

  it("creates a conversation for a new address with the host's config and replies to it", async () => {
    const work = holdTool({});
    const test = setup({
      extensions: [work],
      conversation: (message) => ({
        agent: {
          model: MODEL,
          extensions: [work],
          instructions: `web/${message.address}`,
        },
      }),
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const message = inbound("hello", "evt-1", {
      replyContext: { url: "r1" },
      addressData: { team: "t1" },
    });
    const receipt = await deliver(message);

    await harness.waitForIdle(context);
    const conversation = await conversationOf(harness, receipt.conversationId);
    const agent = await conversation.agent(context);
    expect(agent.instructions).toBe("web/thread-1");
    expect(agent.extensions.map((extension) => extension.name)).toEqual([
      "test-work",
      "channels",
    ]);
    const entries = await entriesOf(conversation);
    const input = entries.find((entry) => entry.kind === "channel.message");
    expect(input?.data).toEqual({
      author: "ana",
      channel: "web",
      address: "thread-1",
      addressData: { team: "t1" },
      replyContext: { url: "r1" },
    });
    expect(test.adapter.sent).toEqual([
      {
        message: {
          address: "thread-1",
          parts: [{ type: "text", text: "echo hello" }],
        },
        ctx: {
          addressData: { team: "t1" },
          replyContext: { url: "r1" },
          idempotencyKey: `reply:${input?.id}`,
        },
      },
    ]);
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    await harness.close(context);
  });

  it("initializes documents with the configured agent in the creating commit", async () => {
    const InitDoc = defineDoc<{ agent: string | null }>({
      kind: "test.channel-init",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "current",
      initial: () => ({ agent: null }),
      checkpointWhen: () => false,
    });
    const test = setup({
      conversation: () => ({
        agent: { model: MODEL, instructions: "Configured during creation" },
        init: async (tx, conversationId) => {
          const agent = await tx.doc(AgentDoc, conversationId);
          const state = await tx.doc(InitDoc, conversationId);
          state.agent = agent.instructions ?? null;
        },
      }),
    });
    const { harness, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    await expect(
      harness.snapshot(InitDoc, receipt.conversationId, context),
    ).resolves.toEqual({
      agent: "Configured during creation",
    });
    await harness.close(context);
  });

  it("rolls back conversation creation and binding when init fails", async () => {
    const test = setup({
      conversation: () => ({
        agent: { model: MODEL },
        init: () => {
          throw new Error("init failed");
        },
      }),
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await expect(
      hub.deliver("web", {
        ...inbound("hello", "evt-1", { cursor: "cursor-1" }),
        conversationAddress: "canonical",
      }),
    ).rejects.toThrow("init failed");
    await expect(
      hub.conversationOf({ channel: "web", address: "thread-1" }),
    ).resolves.toBeUndefined();
    await expect(
      hub.conversationOf({ channel: "web", address: "canonical" }),
    ).resolves.toBeUndefined();
    const conversations = await harness.commit(
      (tx) => tx.scanConversations({}, 10),
      context,
    );
    expect(conversations.items).toEqual([]);
    await harness.close(context);
  });

  it("runs neither the factory nor init for an existing binding", async () => {
    const calls = { factory: 0, init: 0 };
    const test = setup({
      conversation: () => {
        calls.factory++;
        return {
          agent: { model: MODEL },
          init: () => {
            calls.init++;
          },
        };
      },
    });
    const { harness, deliver } = await test.open(new MemoryStorage());
    await deliver(inbound("one", "evt-1"));
    await deliver(inbound("two", "evt-2"));
    expect(calls).toEqual({ factory: 1, init: 1 });
    await harness.close(context);
  });

  it("finishes asynchronous init before admitting the message", async () => {
    const entered = gate();
    const finish = gate();
    const test = setup({
      conversation: () => ({
        agent: { model: MODEL },
        init: async () => {
          entered.open();
          await finish.promise;
        },
      }),
    });
    const storage = new MemoryStorage();
    const { harness, hub } = await test.open(storage);
    let admitted = false;
    const delivery = accepted(
      hub.deliver("web", inbound("hello", "evt-1")),
    ).then((receipt) => {
      admitted = true;
      return receipt;
    });
    await entered.promise;
    expect(admitted).toBe(false);
    const pending = await storage.scanSubmissions({}, 10, undefined, context);
    expect(pending.items).toEqual([]);
    finish.open();
    const receipt = await delivery;
    const stored = await storage.scanSubmissions({}, 10, undefined, context);
    expect(stored.items.map(({ id }) => id)).toEqual([receipt.submissionId]);
    await expect(
      hub.conversationOf({ channel: "web", address: "thread-1" }),
    ).resolves.toBe(receipt.conversationId);
    await harness.close(context);
  });

  it("continues the same conversation for the same address and keeps address data", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(
      inbound("one", "evt-1", { addressData: { team: "t1" } }),
    );
    await harness.waitForIdle(context);
    const second = await deliver(
      inbound("two", "evt-2", { replyContext: { url: "r2" } }),
    );
    await harness.waitForIdle(context);
    const other = await deliver(
      inbound("three", "evt-3", { address: "thread-2" }),
    );
    await harness.waitForIdle(context);

    expect(second.conversationId).toBe(first.conversationId);
    expect(other.conversationId).not.toBe(first.conversationId);
    expect(
      test.adapter.sent.map(({ message, ctx }) => [
        message.address,
        message.parts[0]?.text,
        ctx.addressData,
      ]),
    ).toEqual([
      ["thread-1", "echo one", { team: "t1" }],
      ["thread-1", "echo two", { team: "t1" }],
      ["thread-2", "echo three", undefined],
    ]);
    expect(test.adapter.sent[1]?.ctx.replyContext).toEqual({ url: "r2" });
    await harness.close(context);
  });

  it("keeps addresses and request IDs with separators distinct", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const a = await deliver(inbound("a", "x/y", { address: "a/b" }));
    const b = await deliver(inbound("b", "x/y", { address: "a" }));
    const c = await deliver(inbound("c", "x", { address: "a/b" }));
    await harness.waitForIdle(context);
    expect(new Set([a.conversationId, b.conversationId]).size).toBe(2);
    expect(c.conversationId).toBe(a.conversationId);
    expect(c.submissionId).not.toBe(a.submissionId);
    expect(test.adapter.sent).toHaveLength(3);
    await harness.close(context);
  });

  it("returns the original receipt for a repeated request ID, without another run or reply", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("hello", "evt-1"));
    const inFlight = await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    const after = await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(inFlight).toEqual(first);
    expect(after).toEqual(first);
    expect(test.adapter.sent).toHaveLength(1);
    const admitted = { kind: "admitted", channel: "web", address: "thread-1" };
    expect(
      test.channelReports.filter(({ kind }) => kind === "admitted"),
    ).toEqual([
      { ...admitted, ...first, duplicate: false },
      { ...admitted, ...first, duplicate: true },
      { ...admitted, ...first, duplicate: true },
    ]);
    await harness.close(context);
  });

  it("keeps address data when a repeated request ID carries other data", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const first = inbound("one", "evt-1", { addressData: { url: "a" } });
    await deliver(first);
    await harness.waitForIdle(context);
    const retry = inbound("one", "evt-1", { addressData: { url: "b" } });
    await deliver(retry);
    await deliver(inbound("two", "evt-2"));
    await harness.waitForIdle(context);
    expect(test.adapter.sent.map(({ ctx }) => ctx.addressData)).toEqual([
      { url: "a" },
      { url: "a" },
    ]);
    await harness.close(context);
  });

  it("tells a shared conversation factory which channel a message came from", async () => {
    const seen: string[] = [];
    const factory = (_message: unknown, { channel }: { channel: string }) => {
      seen.push(channel);
      return { agent: { model: MODEL, instructions: channel } };
    };
    const test = setup({
      channels: {
        web: { adapter: testAdapter(), conversation: factory },
        chat: { adapter: testAdapter(), conversation: factory },
      },
    });
    const { harness, deliver } = await test.open(new MemoryStorage());
    const web = await deliver(inbound("hi", "evt-1"), undefined, "web");
    const chat = await deliver(inbound("hi", "evt-2"), undefined, "chat");
    await harness.waitForIdle(context);
    expect(seen).toEqual(["web", "chat"]);
    const instructions = await Promise.all(
      [web, chat].map(async ({ conversationId }) => {
        const conversation = await conversationOf(harness, conversationId);
        const agent = await conversation.agent(context);
        return agent.instructions;
      }),
    );
    expect(instructions).toEqual(["web", "chat"]);
    await harness.close(context);
  });

  it("binds one conversation per address across hubs of one harness", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const other = test.channels.hub(harness);
    const [a, b] = await Promise.all([
      deliver(inbound("one", "evt-1")),
      accepted(other.deliver("web", inbound("two", "evt-2"))),
    ]);
    await harness.waitForIdle(context);
    expect(b.conversationId).toBe(a.conversationId);
    await harness.close(context);
  });

  it("joins an unbound alias to its conversation address without creating a conversation", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const canonical = await deliver(
      inbound("canonical", "evt-1", {
        addressData: { source: "canonical" },
        cursor: "canonical-cursor",
      }),
    );
    const alias = await deliver(
      inbound("alias", "evt-2", {
        address: "alias-1",
        conversationAddress: "thread-1",
        addressData: { source: "alias" },
        cursor: "alias-cursor",
      }),
      { create: false },
    );
    await harness.waitForIdle(context);

    expect(alias.conversationId).toBe(canonical.conversationId);
    const state = await harness.snapshot(ChannelsDoc, context);
    expect(findBinding(state, { channel: "web", address: "thread-1" })).toEqual(
      {
        conversationId: canonical.conversationId,
        addressData: { source: "canonical" },
        cursor: "canonical-cursor",
      },
    );
    expect(findBinding(state, { channel: "web", address: "alias-1" })).toEqual({
      conversationId: canonical.conversationId,
      addressData: { source: "alias" },
      via: "thread-1",
      cursor: "alias-cursor",
    });
    expect(test.adapter.sent.map(({ message }) => message.address)).toEqual([
      "thread-1",
      "alias-1",
    ]);
    await harness.close(context);
  });

  it("creates one conversation for concurrent aliases of one new canonical address", async () => {
    let created = 0;
    const test = setup({
      conversation: () => {
        created++;
        return createWeb();
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    const delivery = (address: string, requestId: string) =>
      accepted(
        hub.deliver("web", {
          ...inbound(address, requestId, { address }),
          conversationAddress: "canonical",
          addressData: { address },
          cursor: `cursor-${address}`,
        }),
      );
    const [first, second] = await Promise.all([
      delivery("alias-1", "evt-1"),
      delivery("alias-2", "evt-2"),
    ]);
    await harness.waitForIdle(context);

    expect(second.conversationId).toBe(first.conversationId);
    expect(created).toBe(1);
    await expect(hub.addresses(first.conversationId)).resolves.toEqual([
      { channel: "web", address: "canonical" },
      { channel: "web", address: "alias-1" },
      { channel: "web", address: "alias-2" },
    ]);
    const state = await harness.snapshot(ChannelsDoc, context);
    expect(
      findBinding(state, { channel: "web", address: "canonical" }),
    ).toEqual({ conversationId: first.conversationId });
    expect(findBinding(state, { channel: "web", address: "alias-1" })).toEqual({
      conversationId: first.conversationId,
      via: "canonical",
      addressData: { address: "alias-1" },
      cursor: "cursor-alias-1",
    });
    const conversation = await conversationOf(harness, first.conversationId);
    const view = await conversation.context(context);
    const prompt = JSON.stringify(
      view.messages.find(({ role }) => role === "system"),
    );
    expect(prompt).toContain("web: canonical");
    expect(prompt).not.toContain("web: alias-1");
    expect(prompt).not.toContain("web: alias-2");
    await harness.close(context);
  });

  it("prefers an exact binding over another conversation address", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("one", "evt-1"));
    const other = await deliver(
      inbound("two", "evt-2", { address: "thread-2" }),
    );
    const exact = await deliver(
      inbound("three", "evt-3", { conversationAddress: "thread-2" }),
      { create: false },
    );
    await expect(
      hub.deliver(
        "web",
        {
          ...inbound("ignored", "evt-4", { address: "unknown" }),
          conversationAddress: "missing",
        },
        { create: false },
      ),
    ).resolves.toBeUndefined();
    await harness.waitForIdle(context);

    expect(exact.conversationId).toBe(first.conversationId);
    expect(exact.conversationId).not.toBe(other.conversationId);
    const state = await harness.snapshot(ChannelsDoc, context);
    expect(
      findBinding(state, { channel: "web", address: "thread-1" })?.via,
    ).toBeUndefined();
    await harness.close(context);
  });

  it("serializes first deliveries to one address across different conversation addresses", async () => {
    const downloading = gate();
    const downloaded = gate();
    const test = setup();
    test.adapter.fetchFile = async (url) => {
      if (url === "slow") {
        downloading.open();
        await downloaded.promise;
      }
      return new TextEncoder().encode("notes");
    };
    const { harness, hub } = await test.open(new MemoryStorage());
    const first = hub.deliver("web", {
      ...inbound("slow", "evt-2", {
        conversationAddress: "fallback-a",
        cursor: "cursor-slow",
      }),
      files: [{ name: "notes.txt", mimeType: "text/plain", url: "slow" }],
    });
    await downloading.promise;
    let secondAdmitted = false;
    const second = hub
      .deliver(
        "web",
        inbound("fast", "evt-3", {
          conversationAddress: "fallback-b",
          cursor: "cursor-fast",
        }),
      )
      .then((receipt) => {
        secondAdmitted = true;
        return receipt;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondAdmitted).toBe(false);

    downloaded.open();
    const [slow, fast] = await Promise.all([first, second]);
    await harness.waitForIdle(context);
    expect(fast?.conversationId).toBe(slow?.conversationId);
    const state = await harness.snapshot(ChannelsDoc, context);
    expect(
      findBinding(state, { channel: "web", address: "thread-1" })?.cursor,
    ).toBe("cursor-fast");
    await harness.close(context);
  });

  it("advances cursors only for new admissions and preserves them in binding updates", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(
      inbound("one", "evt-1", {
        conversationAddress: "canonical",
        addressData: { version: 1 },
        cursor: "cursor-1",
      }),
    );
    const duplicate = await deliver(
      inbound("one", "evt-1", {
        conversationAddress: "canonical",
        addressData: { version: 2 },
        cursor: "cursor-2",
      }),
    );
    await deliver(
      inbound("two", "evt-2", {
        conversationAddress: "canonical",
        addressData: { version: 3 },
      }),
    );
    expect(duplicate).toEqual(first);
    await hub.bind(
      { channel: "web", address: "thread-1", addressData: { version: 4 } },
      first.conversationId,
    );
    test.adapter.result = () => ({ addressData: { version: 5 } });
    await deliver(
      inbound("three", "evt-3", {
        conversationAddress: "canonical",
        cursor: "cursor-3",
      }),
    );
    await harness.waitForIdle(context);

    const state = await harness.snapshot(ChannelsDoc, context);
    expect(findBinding(state, { channel: "web", address: "thread-1" })).toEqual(
      {
        conversationId: first.conversationId,
        addressData: { version: 5 },
        via: "canonical",
        cursor: "cursor-3",
      },
    );
    await harness.close(context);
  });

  it("rejects a delivery for an unknown channel", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    await expect(hub.deliver("slack", inbound("hi", "evt-1"))).rejects.toThrow(
      "No channel slack",
    );
    const root = await harness.root(context, { agent: { model: MODEL } });
    await expect(
      hub.bind({ channel: "slack", address: "x" }, root.id),
    ).rejects.toThrow("No channel slack");
    await harness.close(context);
  });
});

describe("busy conversations", () => {
  async function busySetup(
    whenBusy?: "queue" | "steer",
    channelBusy?: "queue" | "steer",
  ) {
    const held: { gate?: ReturnType<typeof gate> } = { gate: gate() };
    const work = holdTool(held);
    const test = setup({
      extensions: [work],
      ...(channelBusy === undefined ? {} : { channelBusy }),
      ...(whenBusy === undefined ? {} : { whenBusy }),
      respond: (text, last) =>
        last?.role === "user" && text === "start"
          ? fauxAssistantMessage(fauxToolCall("work", {}), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage(`answer to ${text}`),
    });
    const opened = await test.open(new MemoryStorage());
    const first = await opened.deliver(inbound("start", "evt-1"));
    await eventually(async () => {
      const state = await stateOf(opened.hub, first.submissionId);
      return state === "running";
    });
    return { ...opened, test, held, first };
  }

  it("queues a message by default: it gets its own run and reply", async () => {
    const { harness, hub, deliver, test, held } = await busySetup();
    const second = await deliver(inbound("later", "evt-2"));
    await expect(hub.status(second.submissionId)).resolves.toEqual({
      state: "queued",
    });
    held.gate?.open();
    await harness.waitForIdle(context);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["answer to worked", "answer to later"]);
    await harness.close(context);
  });

  it("steers the current run when the delivery asks for it", async () => {
    const { harness, hub, deliver, test, held, first } = await busySetup();
    const second = await deliver(inbound("also this", "evt-2"), {
      whenBusy: "steer",
    });
    held.gate?.open();
    await harness.waitForIdle(context);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual([undefined, "answer to also this"]);
    expect(test.adapter.sent.map(({ message }) => message.parts)).toEqual([
      [],
      [{ type: "text", text: "answer to also this" }],
    ]);
    expect(test.adapter.sent.map(({ ctx }) => ctx.idempotencyKey)).toEqual([
      expect.stringMatching(/^reply:/),
      expect.stringMatching(/^reply:/),
    ]);
    expect(test.adapter.sent[0]?.ctx.idempotencyKey).not.toBe(
      test.adapter.sent[1]?.ctx.idempotencyKey,
    );
    await expect(hub.status(first.submissionId)).resolves.toEqual({
      state: "done",
    });
    await expect(hub.status(second.submissionId)).resolves.toEqual({
      state: "done",
    });
    await harness.close(context);
  });

  it("uses the createChannels default", async () => {
    const { harness, deliver, test, held } = await busySetup("steer");
    await deliver(inbound("also this", "evt-2"));
    held.gate?.open();
    await harness.waitForIdle(context);
    expect(test.adapter.sent).toHaveLength(2);
    expect(test.adapter.sent.map(({ message }) => message.parts)).toEqual([
      [],
      [{ type: "text", text: "answer to also this" }],
    ]);
    await harness.close(context);
  });

  it("uses the channel registration default", async () => {
    const { harness, deliver, test, held } = await busySetup(
      undefined,
      "steer",
    );
    await deliver(inbound("also this", "evt-2"));
    held.gate?.open();
    await harness.waitForIdle(context);
    expect(test.adapter.sent.map(({ message }) => message.parts)).toEqual([
      [],
      [{ type: "text", text: "answer to also this" }],
    ]);
    await harness.close(context);
  });

  it("answers once at each address sharing a steered run", async () => {
    const { harness, hub, deliver, test, held, first } = await busySetup();
    await hub.bind(
      { channel: "web", address: "thread-2" },
      first.conversationId,
    );
    await deliver(inbound("second address", "evt-2", { address: "thread-2" }), {
      whenBusy: "steer",
    });
    held.gate?.open();
    await harness.waitForIdle(context);

    expect(
      test.adapter.sent.map(({ message }) => [message.address, message.parts]),
    ).toEqual([
      ["thread-1", [{ type: "text", text: "answer to second address" }]],
      ["thread-2", [{ type: "text", text: "answer to second address" }]],
    ]);
    await harness.close(context);
  });
});

describe("adapters", () => {
  it("start hands each adapter a deliver bound to its channel", async () => {
    const adapter = testAdapter();
    const started: Partial<AdapterStart> = {};
    adapter.start = (ctx) => {
      Object.assign(started, ctx);
    };
    const test = setup({
      channels: { web: { adapter, conversation: createWeb } },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    const receipt = await started.deliver?.(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(receipt?.conversationId).toBeDefined();
    expect(adapter.sent.map(({ message }) => message.parts[0]?.text)).toEqual([
      "echo hello",
    ]);
    await expect(started.binding?.("thread-1")).resolves.toEqual({
      conversationId: receipt?.conversationId,
    });
    expect(started.signal?.aborted).toBe(false);
    await hub.stop();
    expect(started.signal?.aborted).toBe(true);
    await harness.close(context);
  });

  it("passes an adapter's reports to onReport with its channel", async () => {
    const adapter = testAdapter();
    adapter.start = ({ report }) => {
      report({ kind: "skipped", detail: "bot message" });
      report({ kind: "adapter_error", error: "socket closed" });
    };
    const test = setup({
      channels: { chat: { adapter, conversation: createWeb } },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    expect(test.channelReports).toEqual([
      { kind: "skipped", channel: "chat", detail: "bot message" },
      { kind: "adapter_error", channel: "chat", error: "socket closed" },
    ]);
    await harness.close(context);
  });

  it("never creates a conversation for a stored message", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    await expect(
      hub.deliver("web", inbound("chatter", "evt-1"), { run: false }),
    ).resolves.toBeUndefined();
    await harness.close(context);
  });

  it("runs a message that may not create a conversation only on a bound address", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const options = { create: false };
    await expect(
      hub.deliver("web", inbound("chatter", "evt-1"), options),
    ).resolves.toBeUndefined();
    const first = await deliver(inbound("hi", "evt-2"));
    const followUp = await deliver(inbound("more", "evt-3"), options);
    await harness.waitForIdle(context);
    expect(followUp.conversationId).toBe(first.conversationId);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["echo hi", "echo more"]);
    await harness.close(context);
  });

  it("stores a message without a run, and the next run sees it", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("hi", "evt-0"));
    await harness.waitForIdle(context);
    test.adapter.sent.length = 0;
    const note = await deliver(
      inbound("the customer is on vacation", "evt-1"),
      {
        run: false,
      },
    );
    await harness.waitForIdle(context);
    await expect(hub.status(note.submissionId)).resolves.toEqual({
      state: "done",
    });
    expect(test.adapter.sent).toEqual([]);
    await deliver(inbound("what do we know?", "evt-2"));
    await harness.waitForIdle(context);
    const conversation = await conversationOf(harness, note.conversationId);
    const view = await conversation.context(context);
    expect(
      view.messages
        .filter((message) => message.role === "user")
        .map((message) => textOf({ model: [message] })),
    ).toEqual(["hi", "the customer is on vacation", "what do we know?"]);
    expect(note.conversationId).toBe(first.conversationId);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["echo what do we know?"]);
    await harness.close(context);
  });
});
