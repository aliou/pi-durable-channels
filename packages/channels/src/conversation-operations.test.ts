import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  accepted,
  context,
  conversationOf,
  createWeb,
  entriesOf,
  gate,
  inbound,
  setup,
  startedAdapter,
  testAdapter,
  userTexts,
} from "./test-support";
import type { ChannelResponse } from "./types";

const response: ChannelResponse = {
  ref: "ask-user:question-1",
  value: "yes",
  author: "ana",
  requestId: "response-1",
};

describe("adapter conversation commands", () => {
  it("clears the bound conversation", async () => {
    const { adapter, started } = startedAdapter();
    const test = setup({ adapter });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("one", "evt-1"));
    await harness.waitForIdle(context);

    await started().clear("thread-1");
    const second = await accepted(started().deliver(inbound("two", "evt-2")));
    await harness.waitForIdle(context);

    const conversation = await conversationOf(harness, second.conversationId);
    await expect(userTexts(conversation)).resolves.toEqual(["two"]);
    await harness.close(context);
  });

  it("keeps commands on the adapter's channel", async () => {
    const { adapter, started } = startedAdapter();
    const chat = testAdapter();
    const test = setup({
      channels: {
        web: { adapter, conversation: createWeb },
        chat: { adapter: chat, conversation: createWeb },
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    const web = await accepted(hub.deliver("web", inbound("web", "evt-1")));
    const other = await accepted(hub.deliver("chat", inbound("chat", "evt-2")));
    await harness.waitForIdle(context);

    await started().clear("thread-1");

    const webConversation = await conversationOf(harness, web.conversationId);
    const chatConversation = await conversationOf(
      harness,
      other.conversationId,
    );
    await expect(userTexts(webConversation)).resolves.toEqual([]);
    await expect(userTexts(chatConversation)).resolves.toEqual(["chat"]);
    await harness.close(context);
  });

  it("compacts the bound conversation", async () => {
    const { adapter, started } = startedAdapter();
    const test = setup({
      adapter,
      settings: { compaction: { keepRecentTokens: 1 } },
      respond: (text) =>
        fauxAssistantMessage(
          text.includes("summar") ? "summary" : `echo ${text}`,
        ),
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const receipt = await deliver(inbound("one", "evt-1"));
    await harness.waitForIdle(context);

    await started().compact("thread-1");
    await harness.waitForIdle(context);

    const conversation = await conversationOf(harness, receipt.conversationId);
    const entries = await entriesOf(conversation);
    expect(entries.map((entry) => entry.kind)).toContain("pi.compaction");
    await harness.close(context);
  });

  it("ends the bound conversation", async () => {
    const { adapter, started } = startedAdapter();
    const test = setup({ adapter });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const first = await deliver(inbound("one", "evt-1"));

    await started().end("thread-1");
    const second = await accepted(started().deliver(inbound("two", "evt-2")));
    await harness.waitForIdle(context);

    expect(second.conversationId).not.toBe(first.conversationId);
    await harness.close(context);
  });

  it("binds its address to another conversation", async () => {
    const { adapter, started } = startedAdapter();
    const test = setup({ adapter });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const first = await deliver(inbound("one", "evt-1"));

    await started().bind("thread-2", first.conversationId);
    const second = await accepted(
      started().deliver(inbound("two", "evt-2", { address: "thread-2" })),
    );
    await harness.waitForIdle(context);

    expect(second.conversationId).toBe(first.conversationId);
    expect(adapter.sent.map(({ message }) => message.address)).toEqual([
      "thread-1",
      "thread-2",
    ]);
    await harness.close(context);
  });
});

describe("responses", () => {
  it.each(["unknown", "toString", "constructor"])(
    "returns not_found for the unregistered %s prefix",
    async (prefix) => {
      let calls = 0;
      const test = setup({
        responders: {
          "ask-user": async () => {
            calls++;
            return "accepted";
          },
        },
      });
      const { harness, hub, deliver } = await test.open(new MemoryStorage());
      await deliver(inbound("hello", "evt-1"));

      await expect(
        hub.respond(
          { channel: "web", address: "thread-1" },
          { ...response, ref: `${prefix}:question-1` },
        ),
      ).resolves.toBe("not_found");

      expect(calls).toBe(0);
      await harness.close(context);
    },
  );

  it("returns not_found for an unbound address without calling the responder", async () => {
    let calls = 0;
    const test = setup({
      responders: {
        "ask-user": async () => {
          calls++;
          return "accepted";
        },
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());

    await expect(
      hub.respond({ channel: "web", address: "other" }, response),
    ).resolves.toBe("not_found");

    expect(calls).toBe(0);
    await harness.close(context);
  });

  it("routes a response to its responder and returns each result", async () => {
    const seen: Array<{
      conversationId: ConversationId;
      response: ChannelResponse;
      callContext: unknown;
    }> = [];
    const results = ["accepted", "duplicate"] as const;
    const test = setup({
      responders: {
        "ask-user": async (_harness, conversationId, received, callContext) => {
          seen.push({ conversationId, response: received, callContext });
          return results[seen.length - 1];
        },
      },
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    const key = { channel: "web", address: "thread-1" };

    await expect(hub.respond(key, response)).resolves.toBe("accepted");
    await expect(hub.respond(key, response)).resolves.toBe("duplicate");

    expect(seen).toEqual([
      {
        conversationId: receipt.conversationId,
        response,
        callContext: context,
      },
      {
        conversationId: receipt.conversationId,
        response,
        callContext: context,
      },
    ]);
    await harness.close(context);
  });

  it("drains adapter responses before unregistering", async () => {
    const { adapter, started } = startedAdapter();
    const entered = gate();
    const finish = gate();
    let stops = 0;
    adapter.stop = async () => {
      stops++;
    };
    const test = setup({
      adapter,
      responders: {
        "ask-user": async () => {
          entered.open();
          await finish.promise;
          return "accepted";
        },
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    await accepted(hub.deliver("web", inbound("hello", "evt-1")));

    const responding = started().respond("thread-1", response);
    await entered.promise;
    const unregistering = hub.unregister("web");
    expect(stops).toBe(0);
    finish.open();
    await expect(responding).resolves.toBe("accepted");
    await unregistering;

    expect(stops).toBe(1);
    await harness.close(context);
  });

  it("rejects adapter commands after unregistering", async () => {
    const { adapter, started } = startedAdapter();
    const test = setup({ adapter });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    await accepted(hub.deliver("web", inbound("hello", "evt-1")));

    await hub.unregister("web");

    await expect(started().clear("thread-1")).rejects.toThrow("No channel web");
    await harness.close(context);
  });

  it("lets an adapter respond at one of its addresses", async () => {
    const { adapter, started } = startedAdapter();
    const test = setup({
      adapter,
      responders: { "ask-user": async () => "invalid" },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await accepted(hub.deliver("web", inbound("hello", "evt-1")));
    await hub.start();

    await expect(started().respond("thread-1", response)).resolves.toBe(
      "invalid",
    );

    await harness.close(context);
  });
});
