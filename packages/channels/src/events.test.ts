import {
  context,
  conversationOf,
  entriesOf,
  eventually,
  type Gate,
  gate,
  holdTool,
  type Responder,
} from "@aliou/pi-durable-testing";
import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { testAdapter } from "../../recording/test-adapter";
import { createWeb, inbound, setup, stateOf } from "../test/support";
import type { AdapterStart, ChannelEvent, ReplyTarget } from "./index";

type Seen = { target: ReplyTarget; event: ChannelEvent };

describe("events", () => {
  function withEvents(test: ReturnType<typeof setup>) {
    const seen: Seen[] = [];
    const started: Partial<AdapterStart> = {};
    const sentAtEnd: number[] = [];
    test.adapter.events = (target, event) => {
      seen.push({ target, event });
      if (event.type === "run_ended") sentAtEnd.push(test.adapter.sent.length);
    };
    test.adapter.start = (ctx) => {
      Object.assign(started, ctx);
    };
    return { seen, started, sentAtEnd };
  }

  const eventsOf = (seen: Seen[]) => seen.map(({ event }) => event);
  const ended = (seen: Seen[]) => () =>
    seen.some(({ event }) => event.type === "run_ended");

  const toolThenAnswer =
    (first: AssistantMessage, answer = "done"): Responder =>
    (_text, last) =>
      last?.role === "user" ? first : fauxAssistantMessage(answer);

  it("starts adapters before watching their events", async () => {
    const held: { gate?: Gate } = { gate: gate() };
    const test = setup({
      extensions: [holdTool(held)],
      respond: toolThenAnswer(
        fauxAssistantMessage(fauxToolCall("work", {}), {
          stopReason: "toolUse",
        }),
      ),
    });
    const log: (ChannelEvent["type"] | "start")[] = [];
    test.adapter.events = (_target, event) => {
      log.push(event.type);
    };
    test.adapter.start = () => {
      log.push("start");
    };
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    await eventually(async () => {
      const state = await stateOf(hub, receipt.submissionId);
      return state === "running";
    });

    await hub.start();
    held.gate?.open();
    await harness.waitForIdle(context);
    await eventually(() => log.includes("run_ended"));

    expect(log[0]).toBe("start");
    expect(log).toContain("run_started");
    await harness.close(context);
  });

  it("reports a run's narration and tool calls in order, without the answer, keyed like the reply", async () => {
    const test = setup({
      extensions: [holdTool({})],
      respond: toolThenAnswer(
        fauxAssistantMessage(
          [fauxText("Let me check."), fauxToolCall("work", {})],
          { stopReason: "toolUse" },
        ),
      ),
    });
    const { seen, sentAtEnd } = withEvents(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const receipt = await deliver(
      inbound("hello", "evt-1", { replyContext: { ts: "1" } }),
    );
    await harness.waitForIdle(context);
    await eventually(ended(seen));
    const conversation = await conversationOf(harness, receipt.conversationId);
    const entries = await entriesOf(conversation);
    const narrated = entries.find((entry) =>
      entry.model?.some((message) => message.role === "assistant"),
    );
    const call = narrated?.model?.[0];
    const callId =
      call?.role === "assistant"
        ? call.content.find((part) => part.type === "toolCall")?.id
        : undefined;
    expect(eventsOf(seen)).toEqual([
      { type: "run_started" },
      { type: "text", id: String(narrated?.id), text: "Let me check." },
      { type: "tool_started", id: callId, name: "work", args: {} },
      {
        type: "tool_finished",
        id: callId,
        name: "work",
        isError: false,
        output: "worked",
      },
      { type: "run_ended", outcome: "completed" },
    ]);
    expect(sentAtEnd).toEqual([1]);
    const [sent] = test.adapter.sent;
    expect(sent?.message.parts).toEqual([{ type: "text", text: "done" }]);
    expect(new Set(seen.map(({ target }) => JSON.stringify(target)))).toEqual(
      new Set([
        JSON.stringify({
          address: "thread-1",
          replyContext: { ts: "1" },
          idempotencyKey: sent?.ctx.idempotencyKey,
        }),
      ]),
    );
    await harness.close(context);
  });

  it("moves run events to the newest input at each address", async () => {
    const held: { gate?: Gate } = { gate: gate() };
    const test = setup({
      extensions: [holdTool(held)],
      respond: toolThenAnswer(
        fauxAssistantMessage(fauxToolCall("work", {}), {
          stopReason: "toolUse",
        }),
        "done",
      ),
    });
    const { seen } = withEvents(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("start", "evt-1", { replyContext: { input: 1 } }));
    await eventually(() =>
      seen.some(({ event }) => event.type === "tool_started"),
    );
    await deliver(inbound("steered", "evt-2", { replyContext: { input: 2 } }), {
      whenBusy: "steer",
    });
    held.gate?.open();
    await eventually(() =>
      seen.some(
        ({ target, event }) =>
          event.type === "run_started" &&
          JSON.stringify(target.replyContext) === JSON.stringify({ input: 2 }),
      ),
    );
    await harness.waitForIdle(context);
    await eventually(ended(seen));

    const starts = seen.filter(({ event }) => event.type === "run_started");
    expect(starts.map(({ target }) => target.replyContext)).toEqual([
      { input: 1 },
      { input: 2 },
    ]);
    const secondStart = seen.findIndex(
      ({ target, event }) =>
        event.type === "run_started" &&
        JSON.stringify(target.replyContext) === JSON.stringify({ input: 2 }),
    );
    expect(
      seen
        .slice(secondStart)
        .every(
          ({ target }) =>
            JSON.stringify(target.replyContext) ===
            JSON.stringify({ input: 2 }),
        ),
    ).toBe(true);
    expect(test.adapter.sent.map(({ message }) => message.parts)).toEqual([
      [],
      [{ type: "text", text: "done" }],
    ]);
    await harness.close(context);
  });

  it("hides no_reply and the text next to it", async () => {
    const test = setup({
      respond: toolThenAnswer(
        fauxAssistantMessage(
          [fauxText("Not for me."), fauxToolCall("no_reply", {})],
          { stopReason: "toolUse" },
        ),
      ),
    });
    const { seen } = withEvents(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    await eventually(ended(seen));
    expect(eventsOf(seen)).toEqual([
      { type: "run_started" },
      { type: "run_ended", outcome: "completed" },
    ]);
    await harness.close(context);
  });

  it.each(["completed", "failed", "aborted"] as const)(
    "keeps the first run's %s outcome even when a short run is missed",
    async (outcome) => {
      const firstWork = gate();
      const thirdWork = gate();
      const held: { gate?: Gate } = { gate: firstWork };
      const firstStarted = gate();
      const releaseEvents = gate();
      const thirdStarted = gate();
      const seen: Seen[] = [];
      const work = fauxAssistantMessage(fauxToolCall("work", {}), {
        stopReason: "toolUse",
      });
      let firstAnswer = true;
      const test = setup({
        extensions: [holdTool(held)],
        respond: (text, last) => {
          if (last?.role === "user" && text !== "second") return work;
          if (firstAnswer) {
            firstAnswer = false;
            if (outcome === "failed")
              return fauxAssistantMessage("", {
                stopReason: "error",
                errorMessage: "model failed",
              });
          }
          return fauxAssistantMessage("done");
        },
      });
      test.adapter.events = async (target, event) => {
        seen.push({ target, event });
        if (event.type !== "run_started") return;
        if (target.replyContext === "first") {
          firstStarted.open();
          await releaseEvents.promise;
        }
        if (target.replyContext === "third") thirdStarted.open();
      };
      const { harness, hub, deliver } = await test.open(new MemoryStorage());
      try {
        await hub.start();
        const first = await deliver(
          inbound("first", "evt-1", { replyContext: "first" }),
        );
        await firstStarted.promise;
        const cancel =
          outcome === "aborted"
            ? hub.cancel({ channel: "web", address: "thread-1" })
            : undefined;
        firstWork.open();
        await cancel;
        await harness.waitForIdle(context);
        const second = await deliver(
          inbound("second", "evt-2", { replyContext: "second" }),
        );
        await harness.waitForIdle(context);
        expect(second.conversationId).toBe(first.conversationId);
        expect(test.adapter.sent.map(({ ctx }) => ctx.replyContext)).toEqual([
          ...(outcome === "completed" ? ["first"] : []),
          "second",
        ]);

        held.gate = thirdWork;
        await deliver(inbound("third", "evt-3", { replyContext: "third" }));
        releaseEvents.open();
        await thirdStarted.promise;

        const firstEvents = seen.filter(
          ({ target }) => target.replyContext === "first",
        );
        expect(eventsOf(firstEvents).at(-1)).toEqual({
          type: "run_ended",
          outcome,
        });
        expect(
          seen
            .filter(({ event }) => event.type === "run_started")
            .map(({ target }) => target.replyContext),
        ).toEqual(["first", "third"]);
      } finally {
        firstWork.open();
        thirdWork.open();
        releaseEvents.open();
        await hub.stop();
        await harness.close(context);
      }
    },
  );

  it("joins the text parts of a tool result and skips its images", async () => {
    const picture = defineExtension({
      name: "test-picture",
      tools: [
        defineTool({
          name: "picture",
          description: "Take a picture",
          parameters: obj({}),
          execute: async () => ({
            output: [
              { type: "text", text: "before " },
              { type: "image", data: "aGk=", mimeType: "image/png" },
              { type: "text", text: "after" },
            ],
          }),
        }),
      ],
    });
    const test = setup({
      extensions: [picture],
      respond: toolThenAnswer(
        fauxAssistantMessage(fauxToolCall("picture", {}), {
          stopReason: "toolUse",
        }),
      ),
    });
    const { seen } = withEvents(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    await eventually(ended(seen));
    expect(
      eventsOf(seen).find(({ type }) => type === "tool_finished"),
    ).toMatchObject({ name: "picture", output: "before after" });
    await harness.close(context);
  });

  it("ends a run the adapter cancels as aborted", async () => {
    const held: { gate?: ReturnType<typeof gate> } = { gate: gate() };
    const test = setup({
      extensions: [holdTool(held)],
      respond: () =>
        fauxAssistantMessage(fauxToolCall("work", {}), {
          stopReason: "toolUse",
        }),
    });
    const { seen, started } = withEvents(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("start", "evt-1"));
    await eventually(() =>
      seen.some(({ event }) => event.type === "tool_started"),
    );
    const cancelled = started.cancel?.("thread-1");
    held.gate?.open();
    await cancelled;
    await harness.waitForIdle(context);
    await eventually(ended(seen));
    const events = eventsOf(seen);
    expect(events.slice(0, 2)).toEqual([
      { type: "run_started" },
      { type: "tool_started", id: expect.any(String), name: "work", args: {} },
    ]);
    expect(events.at(-1)).toEqual({ type: "run_ended", outcome: "aborted" });
    expect(test.adapter.sent).toEqual([]);
    await harness.close(context);
  });

  it("ends a run the model fails as failed", async () => {
    const test = setup({
      respond: () =>
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "model down",
        }),
    });
    const { seen } = withEvents(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    await eventually(ended(seen));
    expect(eventsOf(seen)).toEqual([
      { type: "run_started" },
      { type: "run_ended", outcome: "failed" },
    ]);
    await harness.close(context);
  });

  it("reports a throwing events as an adapter error with its channel and address", async () => {
    const test = setup();
    test.adapter.events = () => {
      throw new Error("render failed");
    };
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    await eventually(
      () =>
        test.channelReports.filter(({ kind }) => kind === "adapter_error")
          .length === 2,
    );
    expect(
      test.channelReports.filter(({ kind }) => kind === "adapter_error"),
    ).toEqual(
      ["run_started", "run_ended"].map(() => ({
        kind: "adapter_error",
        channel: "web",
        address: "thread-1",
        error: new Error("render failed"),
      })),
    );
    expect(test.adapter.sent).toHaveLength(1);
    await harness.close(context);
  });

  it("sends no events to channels without events", async () => {
    const watching = testAdapter();
    const quiet = testAdapter();
    const seen: ChannelEvent[] = [];
    watching.events = (_target, event) => {
      seen.push(event);
    };
    const test = setup({
      channels: {
        web: { adapter: watching, conversation: createWeb },
        chat: { adapter: quiet, conversation: createWeb },
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    await hub.deliver("chat", inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(quiet.sent).toHaveLength(1);
    expect(seen).toEqual([]);
    await harness.close(context);
  });
});
