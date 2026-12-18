import {
  context,
  conversationOf,
  entriesOf,
  eventually,
  gate,
  holdTool,
  textOf,
  userTexts,
} from "@aliou/pi-durable-testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type ConversationId, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { startedAdapter, testAdapter } from "../../recording/test-adapter";
import { accepted, createWeb, inbound, setup, stateOf } from "../test/support";
import { ChannelsDoc, ConversationReadOnlyError } from "./index";
import type { ChannelResponse } from "./types";

const response: ChannelResponse = {
  ref: "ask-user:question-1",
  value: "yes",
  author: "ana",
  requestId: "response-1",
};

describe("adapter conversation commands", () => {
  it("rejects commands and responses without dispatching, and still allows reads", async () => {
    const { adapter, started } = startedAdapter();
    const denied = new Set<ConversationId>();
    const failure = new Error("policy failed");
    let fail = false;
    const dispatched: ConversationId[] = [];
    const test = setup({
      adapter,
      isWritable: async ({ conversationId }) => {
        if (fail) throw failure;
        return !denied.has(conversationId);
      },
      responders: {
        "ask-user": async (_harness, id) => {
          dispatched.push(id);
          return "accepted";
        },
      },
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const first = await deliver(inbound("one", "evt-1"));
    const other = await deliver(inbound("two", "evt-2", { address: "other" }));
    await harness.waitForIdle(context);
    const key = { channel: "web", address: "thread-1" };
    const conversation = await conversationOf(harness, first.conversationId);
    const entries = await entriesOf(conversation);
    const bindings = await harness.snapshot(ChannelsDoc, context);
    denied.add(first.conversationId);
    for (const command of ["cancel", "clear", "compact", "end"] as const) {
      await expect(hub[command](key)).rejects.toBeInstanceOf(
        ConversationReadOnlyError,
      );
      await expect(started()[command](key.address)).rejects.toBeInstanceOf(
        ConversationReadOnlyError,
      );
    }
    await expect(hub.respond(key, response)).rejects.toBeInstanceOf(
      ConversationReadOnlyError,
    );
    await expect(
      started().respond(key.address, response),
    ).rejects.toBeInstanceOf(ConversationReadOnlyError);
    await expect(
      hub.respond(key, { ...response, ref: "missing:1" }),
    ).resolves.toBe("not_found");
    await expect(started().respond("missing", response)).resolves.toBe(
      "not_found",
    );
    fail = true;
    await expect(hub.respond(key, response)).rejects.toBe(failure);
    fail = false;
    expect(dispatched).toEqual([]);
    await expect(hub.conversationOf(key)).resolves.toBe(first.conversationId);
    await expect(hub.addresses(first.conversationId)).resolves.toEqual([key]);
    await expect(entriesOf(conversation)).resolves.toEqual(entries);
    await expect(harness.snapshot(ChannelsDoc, context)).resolves.toEqual(
      bindings,
    );
    await expect(started().respond("other", response)).resolves.toBe(
      "accepted",
    );
    denied.clear();
    await expect(started().respond(key.address, response)).resolves.toBe(
      "accepted",
    );
    expect(dispatched).toEqual([other.conversationId, first.conversationId]);
    await hub.stop();
    await harness.close(context);
  });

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

describe("lifecycle", () => {
  async function busy() {
    const held: { gate?: ReturnType<typeof gate> } = { gate: gate() };
    const work = holdTool(held);
    const test = setup({
      extensions: [work],
      respond: (text, last) =>
        last?.role === "user" && text.startsWith("start")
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
    const queued = await opened.deliver(inbound("queued", "evt-2"));
    return { ...opened, test, held, first, queued };
  }

  const key = { channel: "web", address: "thread-1" };

  it("cancel stops the run and withdraws queued messages, leaving the binding", async () => {
    const { harness, hub, test, deliver, first, queued, held } = await busy();
    await hub.cancel(key);
    held.gate?.open();
    await harness.waitForIdle(context);
    await expect(hub.status(first.submissionId)).resolves.toEqual({
      state: "aborted",
    });
    await expect(hub.status(queued.submissionId)).resolves.toEqual({
      state: "aborted",
    });
    expect(test.adapter.sent).toEqual([]);
    const next = await deliver(inbound("again", "evt-3"));
    await harness.waitForIdle(context);
    expect(next.conversationId).toBe(first.conversationId);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["answer to again"]);
    await harness.close(context);
  });

  it("cancel aborts a reply that is still being sent", async () => {
    const test = setup();
    test.adapter.hold = true;
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    await eventually(() => test.adapter.sent.length === 1);
    await hub.cancel(key);
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "aborted",
    });
    await harness.close(context);
  });

  it("clear starts a fresh context in the same conversation", async () => {
    const test = setup();
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("one", "evt-1"));
    await harness.waitForIdle(context);
    await hub.clear(key);
    const second = await deliver(inbound("two", "evt-2"));
    await harness.waitForIdle(context);
    expect(second.conversationId).toBe(first.conversationId);
    const conversation = await conversationOf(harness, first.conversationId);
    const view = await conversation.context(context);
    expect(
      view.messages
        .filter((message) => message.role === "user")
        .map((message) => textOf({ model: [message] })),
    ).toEqual(["two"]);
    await harness.close(context);
  });

  it("compact summarizes the conversation", async () => {
    const test = setup({
      settings: { compaction: { keepRecentTokens: 1 } },
      respond: (text) =>
        fauxAssistantMessage(
          text.includes("summar") ? "summary" : `echo ${text}`,
        ),
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const first = await deliver(inbound("one", "evt-1"));
    await harness.waitForIdle(context);
    await hub.compact(key);
    await harness.waitForIdle(context);
    const conversation = await conversationOf(harness, first.conversationId);
    const entries = await entriesOf(conversation);
    expect(entries.map((entry) => entry.kind)).toContain("pi.compaction");
    await harness.close(context);
  });

  it("end cancels outstanding work and unmaps every address; the next message starts fresh", async () => {
    const { harness, hub, test, deliver, first, held } = await busy();
    await hub.bind(
      { channel: "web", address: "alias-1" },
      first.conversationId,
    );
    await hub.end(key);
    held.gate?.open();
    await harness.waitForIdle(context);
    expect(test.adapter.sent).toEqual([]);
    const next = await deliver(inbound("again", "evt-3"));
    await harness.waitForIdle(context);
    expect(next.conversationId).not.toBe(first.conversationId);
    const aliased = await deliver(
      inbound("hi", "evt-5", { address: "alias-1" }),
    );
    expect(aliased.conversationId).not.toBe(first.conversationId);
    expect(aliased.conversationId).not.toBe(next.conversationId);
    await harness.waitForIdle(context);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["answer to again", "answer to hi"]);
    await harness.close(context);
  });

  it("end racing a delivery leaves no reply from the old binding", async () => {
    const { harness, hub, test, deliver, first, held } = await busy();
    const ending = hub.end(key);
    const late = deliver(inbound("late", "evt-4"));
    held.gate?.open();
    await ending;
    const receipt = await late;
    await harness.waitForIdle(context);
    expect(receipt.conversationId).not.toBe(first.conversationId);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["answer to late"]);
    await harness.close(context);
  });

  it("ignores an address without a binding", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.end(key);
    await hub.cancel(key);
    await harness.close(context);
  });
});
