import { context, MODEL } from "@aliou/pi-durable-testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineExtension,
  defineTool,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { testAdapter } from "../../recording/test-adapter";
import { createWeb, inbound, setup } from "../test/support";
import { ChannelsDoc, ConversationReadOnlyError } from "./index";

describe("binding", () => {
  it("guards both bind APIs without masking registration or binding conflicts", async () => {
    const denied = new Set<ConversationId>();
    const test = setup({
      isWritable: ({ conversationId }) => !denied.has(conversationId),
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("one", "evt-1"));
    const other = await deliver(inbound("two", "evt-2", { address: "other" }));
    await harness.waitForIdle(context);
    const target = {
      channel: "web",
      address: "alias",
      addressData: { source: "test" },
    };
    const before = await harness.snapshot(ChannelsDoc, context);
    denied.add(first.conversationId);
    await expect(hub.bind(target, first.conversationId)).rejects.toBeInstanceOf(
      ConversationReadOnlyError,
    );
    await expect(
      harness.commit(
        (tx) => test.channels.bind(tx, target, first.conversationId),
        context,
      ),
    ).rejects.toBeInstanceOf(ConversationReadOnlyError);
    await expect(
      hub.bind({ ...target, address: "other" }, first.conversationId),
    ).rejects.toThrow("belongs to another conversation");
    await expect(
      hub.bind({ ...target, channel: "missing" }, first.conversationId),
    ).rejects.toThrow("No channel missing");
    await expect(harness.snapshot(ChannelsDoc, context)).resolves.toEqual(
      before,
    );
    await hub.bind(target, other.conversationId);
    denied.clear();
    await expect(hub.conversationOf(target)).resolves.toBe(
      other.conversationId,
    );
    await harness.close(context);
  });

  it("routes a bound address to an existing conversation and refuses to move it", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const root = await harness.root(context, { agent: { model: MODEL } });
    await hub.bind({ channel: "web", address: "pr-42" }, root.id);
    await hub.bind({ channel: "web", address: "pr-42" }, root.id);
    const receipt = await deliver(
      inbound("CI failed", "ci-1", { address: "pr-42" }),
    );
    await harness.waitForIdle(context);
    expect(receipt.conversationId).toBe(root.id);
    expect(
      test.adapter.sent.map(({ message }) => [
        message.address,
        message.parts[0]?.text,
      ]),
    ).toEqual([["pr-42", "echo CI failed"]]);
    const other = await deliver(inbound("hi", "evt-1"));
    await expect(
      hub.bind({ channel: "web", address: "pr-42" }, other.conversationId),
    ).rejects.toThrow("belongs to another conversation");
    await harness.close(context);
  });

  it("binds from a tool in the tool's own commit", async () => {
    const test = setup({
      extend: (channels) => [
        defineExtension({
          name: "test-pr",
          tools: [
            defineTool({
              name: "open_pr",
              description: "Open a pull request",
              parameters: obj({}),
              execute: async (_args, api, ctx) => {
                await api.commit(
                  (tx) =>
                    channels.bind(
                      tx,
                      { channel: "web", address: "pr-7" },
                      api.conversationId,
                    ),
                  ctx,
                );
                return { output: [{ type: "text", text: "opened pr-7" }] };
              },
            }),
          ],
        }),
      ],
      respond: (text, last) =>
        last?.role === "user" && text === "open"
          ? fauxAssistantMessage(fauxToolCall("open_pr", {}), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage(`echo ${text}`),
    });
    const { harness, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("open", "evt-1"));
    await harness.waitForIdle(context);
    const review = await deliver(
      inbound("please rename x", "review-1", { address: "pr-7" }),
    );
    await harness.waitForIdle(context);
    expect(review.conversationId).toBe(first.conversationId);
    expect(
      test.adapter.sent.map(({ message }) => [
        message.address,
        message.parts[0]?.text,
      ]),
    ).toEqual([
      ["thread-1", "echo opened pr-7"],
      ["pr-7", "echo please rename x"],
    ]);
    await harness.close(context);
  });

  it("ignores unbound addresses without a conversation factory, or when it declines", async () => {
    const quiet = testAdapter();
    const picky = testAdapter();
    const test = setup({
      channels: {
        quiet: { adapter: quiet },
        picky: {
          adapter: picky,
          conversation: (message) =>
            message.address.startsWith("case:") ? createWeb() : undefined,
        },
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await expect(
      hub.deliver("quiet", inbound("hi", "evt-1")),
    ).resolves.toBeUndefined();
    await expect(
      hub.deliver("picky", inbound("hi", "evt-2")),
    ).resolves.toBeUndefined();
    const accepted = await hub.deliver(
      "picky",
      inbound("hi", "evt-3", { address: "case:1" }),
    );
    await harness.waitForIdle(context);
    expect(accepted).toBeDefined();
    expect(quiet.sent).toEqual([]);
    expect(
      test.channelReports.filter(({ kind }) => kind === "ignored"),
    ).toEqual([
      { kind: "ignored", channel: "quiet", address: "thread-1" },
      { kind: "ignored", channel: "picky", address: "thread-1" },
    ]);
    expect(picky.sent.map(({ message }) => message.address)).toEqual([
      "case:1",
    ]);
    await harness.close(context);
  });

  it("records the address data and alias a send returns, for later replies and deliveries", async () => {
    const test = setup();
    test.adapter.result = ({ ctx }) =>
      ctx.addressData === undefined
        ? { addressData: { thread: "t9" }, alias: "t9" }
        : undefined;
    const { harness, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("one", "evt-1", { address: "case:1" }));
    await harness.waitForIdle(context);
    const second = await deliver(
      inbound("two", "evt-2", { address: "case:1" }),
    );
    const third = await deliver(inbound("three", "evt-3", { address: "t9" }));
    await harness.waitForIdle(context);
    expect(
      new Set([first, second, third].map((r) => r.conversationId)).size,
    ).toBe(1);
    expect(
      test.adapter.sent.map(({ message, ctx }) => [
        message.address,
        ctx.addressData,
      ]),
    ).toEqual([
      ["case:1", undefined],
      ["case:1", { thread: "t9" }],
      ["t9", { thread: "t9" }],
    ]);
    await harness.close(context);
  });

  it("reads the addresses of a conversation, aliases included, and the conversation of an address", async () => {
    const test = setup();
    test.adapter.result = () => ({ alias: "t9" });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("one", "evt-1", { address: "case:1" }));
    await harness.waitForIdle(context);
    await expect(hub.addresses(first.conversationId)).resolves.toEqual([
      { channel: "web", address: "case:1" },
      { channel: "web", address: "t9" },
    ]);
    await expect(
      hub.conversationOf({ channel: "web", address: "t9" }),
    ).resolves.toBe(first.conversationId);
    await expect(
      hub.conversationOf({ channel: "web", address: "nobody" }),
    ).resolves.toBeUndefined();
    await hub.end({ channel: "web", address: "case:1" });
    await expect(hub.addresses(first.conversationId)).resolves.toEqual([]);
    await expect(
      hub.conversationOf({ channel: "web", address: "t9" }),
    ).resolves.toBeUndefined();
    await harness.close(context);
  });
});
