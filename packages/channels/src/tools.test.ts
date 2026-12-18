import {
  context,
  conversationOf,
  entriesOf,
  eventually,
  type Responder,
  textOf,
} from "@aliou/pi-durable-testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { testAdapter } from "../../recording/test-adapter";
import { createWeb, inbound, setup } from "../test/support";
import type { ChannelHistoryRequest } from "./index";
import { ChannelsDoc, findBinding } from "./index";

describe("tools", () => {
  const callTool = (name: string, args: Record<string, string>) =>
    ((text, last) =>
      last?.role === "user" && text.startsWith("call")
        ? fauxAssistantMessage(fauxToolCall(name, args), {
            stopReason: "toolUse",
          })
        : fauxAssistantMessage(`done: ${text}`)) satisfies Responder;

  it("send_message delivers to an address of the conversation with its address data, retrying failures", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("hi", "evt-0"));
    await harness.waitForIdle(context);
    await hub.bind(
      { channel: "web", address: "thread-2", addressData: { team: "t2" } },
      first.conversationId,
    );
    test.adapter.sent.length = 0;
    test.state.respond = callTool("send_message", {
      channel: "web",
      address: "thread-2",
      text: "ping",
    });
    test.adapter.failures = 1;

    await deliver(inbound("call", "evt-1"));
    await harness.waitForIdle(context);
    await eventually(
      () =>
        test.adapter.sent.filter(
          ({ message }) => message.address === "thread-2",
        ).length === 2,
    );
    const notifications = test.adapter.sent.filter(
      ({ message }) => message.address === "thread-2",
    );
    expect(
      notifications.map(({ message, ctx }) => [
        message.parts,
        ctx.addressData,
        ctx.replyContext,
      ]),
    ).toEqual([
      [[{ type: "text", text: "ping" }], { team: "t2" }, undefined],
      [[{ type: "text", text: "ping" }], { team: "t2" }, undefined],
    ]);
    expect(notifications[0]?.ctx.idempotencyKey).toMatch(/^notify:/);
    expect(notifications[1]?.ctx.idempotencyKey).toBe(
      notifications[0]?.ctx.idempotencyKey,
    );
    const reply = test.adapter.sent.find(
      ({ message }) => message.address === "thread-1",
    );
    expect(reply?.message.parts[0]?.text).toMatch(
      /^done: Message queued for thread-2/,
    );
    await harness.close(context);
  });

  it("send_message refuses unknown addresses and addresses of other conversations", async () => {
    const test = setup();
    const { harness, deliver } = await test.open(new MemoryStorage());
    await deliver(inbound("hi", "evt-0", { address: "thread-2" }));
    await harness.waitForIdle(context);
    test.adapter.sent.length = 0;
    for (const address of ["nobody", "thread-2"]) {
      test.state.respond = callTool("send_message", {
        channel: "web",
        address,
        text: "ping",
      });
      await deliver(inbound("call", `evt-${address}`));
      await harness.waitForIdle(context);
    }
    expect(
      test.adapter.sent.map(({ message }) => [
        message.address,
        message.parts[0]?.text,
      ]),
    ).toEqual([
      ["thread-1", "done: Unknown address nobody on channel web."],
      ["thread-1", "done: Unknown address thread-2 on channel web."],
    ]);
    await harness.close(context);
  });

  it("no_reply ends the run with an empty reply, which the adapter can use to clear its state", async () => {
    const test = setup({ respond: callTool("no_reply", {}) });
    const { harness, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("call nobody", "evt-1"));
    await harness.waitForIdle(context);
    expect(test.adapter.sent.map(({ message }) => message.parts)).toEqual([[]]);
    const conversation = await conversationOf(harness, receipt.conversationId);
    const entries = await entriesOf(conversation);
    expect(entries.some((entry) => textOf(entry).startsWith("done"))).toBe(
      false,
    );
    await harness.close(context);
  });

  it("list_addresses lists the conversation's own addresses, without transport data", async () => {
    const test = setup({ respond: callTool("list_addresses", {}) });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await deliver(inbound("x", "evt-0", { address: "ops-room" }));
    const first = await deliver(
      inbound("hi", "evt-1", { addressData: { secret: "s" } }),
    );
    await harness.waitForIdle(context);
    await hub.bind({ channel: "web", address: "pr-1" }, first.conversationId);
    await deliver(inbound("call", "evt-2"));
    await harness.waitForIdle(context);
    const reply = test.adapter.sent.at(-1)?.message.parts[0]?.text ?? "";
    expect(JSON.parse(reply.replace(/^done: /, ""))).toEqual([
      { channel: "web", address: "thread-1" },
      { channel: "web", address: "pr-1" },
    ]);
    await harness.close(context);
  });

  it("reads history through an owned alias without changing admission state", async () => {
    const adapter = testAdapter();
    const requests: ChannelHistoryRequest[] = [];
    let signal: AbortSignal | undefined;
    adapter.history = async (request, ctx) => {
      requests.push(request);
      signal = ctx.signal;
      return { content: "earlier messages", cursor: "next", truncated: false };
    };
    const test = setup({
      channels: { web: { adapter, conversation: createWeb } },
      respond: callTool("read_history", {
        channel: "web",
        address: "alias-1",
        after: "opaque-after",
        before: "opaque-before",
      }),
    });
    const storage = new MemoryStorage();
    const { harness, deliver } = await test.open(storage);
    await deliver(
      inbound("hello", "evt-1", {
        address: "alias-1",
        conversationAddress: "canonical",
        cursor: "admission-cursor",
      }),
    );
    await harness.waitForIdle(context);
    await deliver(
      inbound("call", "evt-2", {
        address: "alias-1",
        conversationAddress: "canonical",
      }),
      { create: false },
    );
    await harness.waitForIdle(context);

    expect(requests).toEqual([
      {
        address: "alias-1",
        after: "opaque-after",
        before: "opaque-before",
        maxBytes: 32768,
      },
    ]);
    expect(signal).toBeInstanceOf(AbortSignal);
    const reply = adapter.sent.at(-1)?.message.parts[0]?.text ?? "";
    expect(JSON.parse(reply.replace(/^done: /, ""))).toEqual({
      content: "earlier messages",
      cursor: "next",
      truncated: false,
    });
    const state = await harness.snapshot(ChannelsDoc, context);
    expect(
      findBinding(state, { channel: "web", address: "alias-1" })?.cursor,
    ).toBe("admission-cursor");
    const submissions = await storage.scanSubmissions(
      {},
      10,
      undefined,
      context,
    );
    expect(submissions.items).toHaveLength(2);
    await harness.close(context);
  });

  it("bounds history content without splitting UTF-8 and keeps the continuation cursor", async () => {
    const adapter = testAdapter();
    const content = `${"a".repeat(32767)}\u{1f600}tail`;
    adapter.history = async () => ({
      content,
      cursor: "continue",
      truncated: false,
    });
    const test = setup({
      channels: { web: { adapter, conversation: createWeb } },
      respond: callTool("read_history", {
        channel: "web",
        address: "thread-1",
      }),
    });
    const { harness, deliver } = await test.open(new MemoryStorage());
    await deliver(inbound("call", "evt-1"));
    await harness.waitForIdle(context);

    const reply = adapter.sent.at(-1)?.message.parts[0]?.text ?? "";
    const result = JSON.parse(reply.replace(/^done: /, "")) as {
      content: string;
      cursor: string;
      truncated: boolean;
    };
    expect(result).toEqual({
      content: "a".repeat(32767),
      cursor: "continue",
      truncated: true,
    });
    expect(new TextEncoder().encode(result.content)).toHaveLength(32767);
    await harness.close(context);
  });

  it("rejects history for another conversation and for an adapter without history", async () => {
    const adapter = testAdapter();
    adapter.history = async () => ({ content: "secret", truncated: false });
    const quiet = testAdapter();
    const test = setup({
      channels: {
        web: { adapter, conversation: createWeb },
        chat: { adapter: quiet },
      },
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const own = await deliver(inbound("own", "evt-1"));
    await deliver(inbound("other", "evt-2", { address: "other" }));
    await hub.bind({ channel: "chat", address: "chat-1" }, own.conversationId);
    await harness.waitForIdle(context);

    for (const [channel, address] of [
      ["web", "other"],
      ["chat", "chat-1"],
    ]) {
      test.state.respond = callTool("read_history", { channel, address });
      await deliver(inbound("call", `evt-${channel}`));
      await harness.waitForIdle(context);
    }
    const replies = adapter.sent
      .slice(-2)
      .map(({ message }) => message.parts[0]?.text);
    expect(replies).toEqual([
      "done: Unknown address other on channel web.",
      "done: History is unavailable on channel chat.",
    ]);
    await harness.close(context);
  });

  it("returns adapter history failures as tool errors", async () => {
    const adapter = testAdapter();
    adapter.history = async () => {
      throw new Error("source denied");
    };
    const test = setup({
      channels: { web: { adapter, conversation: createWeb } },
      respond: callTool("read_history", {
        channel: "web",
        address: "thread-1",
      }),
    });
    const { harness, deliver } = await test.open(new MemoryStorage());
    await deliver(inbound("call", "evt-1"));
    await harness.waitForIdle(context);
    expect(adapter.sent.at(-1)?.message.parts[0]?.text).toBe(
      "done: History read failed: source denied",
    );
    await harness.close(context);
  });
});
