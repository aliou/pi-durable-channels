import {
  context,
  eventually,
  type Gate,
  gate,
  killable,
  sqliteStorage,
} from "@aliou/pi-durable-testing";
import { createModels, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  MemoryStorage,
  type Storage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { testAdapter } from "../../recording/test-adapter";
import { inbound, setup, stateOf } from "../test/support";
import type { ChannelAdapter, OutboundPart } from "./index";
import { defineSendTask } from "./send";

const representedParts = [
  {
    type: "text",
    text: "Deployment completed.",
    representations: {
      "test.blocks": {
        blocks: [
          {
            type: "section",
            text: { type: "markdown", text: "*Deployment completed.*" },
          },
        ],
      },
      "test.metadata": { service: "api", attempts: [1, 2] },
    },
  },
] satisfies OutboundPart[];

async function openSendHarness(storage: Storage, adapter: ChannelAdapter) {
  const Send = defineSendTask(
    () => adapter,
    { attempts: 3, baseDelayMs: 1 },
    () => {},
  );
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-send", tasks: [Send] }));
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry },
    context,
  );
  const createSend = () =>
    harness.commit(async (tx) => {
      const conversation = await tx.createConversation({
        ownership: { kind: "ownerless" },
      });
      await tx.createTask(
        Send,
        {
          channel: "web",
          address: "thread-1",
          parts: representedParts,
          idempotencyKey: "reply:represented",
        },
        {
          ownership: { kind: "conversation" },
          conversationId: conversation.id,
        },
      );
    }, context);
  return { createSend, harness };
}

describe("send failures and recovery", () => {
  it("preserves representations and the idempotency key through a retry", async () => {
    const adapter = testAdapter();
    adapter.failures = 1;
    const { createSend, harness } = await openSendHarness(
      new MemoryStorage(),
      adapter,
    );
    await createSend();
    await harness.waitForIdle(context);

    expect(adapter.sent.map(({ message }) => message.parts)).toEqual([
      representedParts,
      representedParts,
    ]);
    expect(adapter.sent.map(({ ctx }) => ctx.idempotencyKey)).toEqual([
      "reply:represented",
      "reply:represented",
    ]);
    await harness.close(context);
  });

  it("recovers stored representations and the original key after a crash", async () => {
    const storage = await sqliteStorage();
    const adapter = testAdapter();
    adapter.hold = true;
    const opened = await storage();
    const crashing = killable(opened);
    const first = await openSendHarness(crashing.storage, adapter);
    await first.createSend();
    first.harness.resume();
    await eventually(() => adapter.sent.length === 1);
    crashing.kill();

    adapter.hold = false;
    const reopened = await storage();
    const second = await openSendHarness(reopened, adapter);
    second.harness.resume();
    await second.harness.waitForIdle(context);

    expect(adapter.sent.map(({ message }) => message.parts)).toEqual([
      representedParts,
      representedParts,
    ]);
    expect(adapter.sent.map(({ ctx }) => ctx.idempotencyKey)).toEqual([
      "reply:represented",
      "reply:represented",
    ]);
    await second.harness.close(context);
  });

  it("recovers a host send with its original idempotency key", async () => {
    const storage = await sqliteStorage();
    const test = setup();
    test.adapter.hold = true;
    const opened = await storage();
    const crashing = killable(opened);
    const first = await test.open(crashing.storage);
    await first.harness.commit(async (tx) => {
      const conversation = await tx.createConversation({
        ownership: { kind: "ownerless" },
      });
      await test.channels.send(tx, conversation.id, {
        channel: "web",
        address: "thread-1",
        text: "New work started.",
        idempotencyKey: "alert:github:d1",
      });
    }, context);
    first.harness.resume();
    await eventually(() => test.adapter.sent.length === 1);
    crashing.kill();

    test.adapter.hold = false;
    const reopened = await storage();
    const second = await test.open(reopened);
    second.harness.resume();
    await eventually(() => test.adapter.sent.length === 2);
    expect(test.adapter.sent.map(({ ctx }) => ctx.idempotencyKey)).toEqual([
      "alert:github:d1",
      "alert:github:d1",
    ]);
    await second.hub.stop();
    await second.harness.close(context);
  });

  it("retries a failed send with the same idempotency key", async () => {
    const test = setup();
    test.adapter.failures = 2;
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(test.adapter.sent).toHaveLength(3);
    expect(
      new Set(test.adapter.sent.map(({ ctx }) => ctx.idempotencyKey)).size,
    ).toBe(1);
    const failure = {
      channel: "web",
      address: "thread-1",
      error: expect.any(Error),
    };
    expect(
      test.channelReports.filter(({ kind }) => kind.startsWith("send_")),
    ).toEqual([
      { kind: "send_retry", ...failure, attempt: 1 },
      { kind: "send_retry", ...failure, attempt: 2 },
    ]);
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    await harness.close(context);
  });

  it("fails the delivery after the last attempt and reports it once, as send_failed", async () => {
    const test = setup();
    test.adapter.failures = 10;
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(test.adapter.sent).toHaveLength(3);
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "failed",
      error: "platform unavailable",
    });
    expect(
      test.channelReports.flatMap((report) =>
        report.kind.startsWith("send_") ? [report.kind] : [],
      ),
    ).toEqual(["send_retry", "send_retry", "send_failed"]);
    expect(test.channelReports.at(-1)).toEqual({
      kind: "send_failed",
      channel: "web",
      address: "thread-1",
      error: new Error("platform unavailable"),
    });
    expect(test.reports.map((report) => report.kind)).not.toContain(
      "task_error",
    );
    await harness.close(context);
  });

  it("delivers and sends when onReport throws", async () => {
    const test = setup({
      onReport: () => {
        throw new Error("sink down");
      },
    });
    test.adapter.failures = 1;
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    const receipt = await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(test.adapter.sent).toHaveLength(2);
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    expect(test.channelReports.map(({ kind }) => kind)).toEqual([
      "admitted",
      "send_retry",
    ]);
    expect(test.reports).toEqual([]);
    await harness.close(context);
  });

  it("sends again with the same key after a crash cut off an accepted send", async () => {
    const storage = await sqliteStorage();
    const test = setup();
    test.adapter.hold = true;
    const inner = await storage();
    const crashing = killable(inner);
    const first = await test.open(crashing.storage);
    const receipt = await first.deliver(inbound("hello", "evt-1"));
    await eventually(() => test.adapter.sent.length === 1);
    await expect(first.hub.status(receipt.submissionId)).resolves.toEqual({
      state: "sending",
    });
    crashing.kill();

    test.adapter.hold = false;
    const reopened = await storage();
    const second = await test.open(reopened);
    second.harness.resume();
    await second.harness.waitForIdle(context);
    const keys = test.adapter.sent.map(({ ctx }) => ctx.idempotencyKey);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys).size).toBe(1);
    await expect(second.hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    await second.harness.close(context);
  });

  it("answers and replies once after a crash in the middle of a run", async () => {
    const storage = await sqliteStorage();
    const model = gate();
    const started = gate();
    const test = setup({
      respond: async (text) => {
        started.open();
        await model.promise;
        return fauxAssistantMessage(`echo ${text}`);
      },
    });
    const inner = await storage();
    const crashing = killable(inner);
    const first = await test.open(crashing.storage);
    const receipt = await first.deliver(inbound("hello", "evt-1"));
    await started.promise;
    crashing.kill();
    expect(test.adapter.sent).toEqual([]);

    model.open();
    const reopened = await storage();
    const second = await test.open(reopened);
    second.harness.resume();
    await second.harness.waitForIdle(context);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["echo hello"]);
    await expect(second.hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    await second.harness.close(context);
  });

  it("replies once after a crash while the answer's hooks run, before the reply task exists", async () => {
    const storage = await sqliteStorage();
    const asked = { count: 0, gate: gate() as Gate | undefined };
    const slowHook = defineExtension({
      name: "test-slow-hook",
      hooks: [
        hook(GenerationTask, {
          afterRun: async () => {
            asked.count++;
            await asked.gate?.promise;
            return undefined;
          },
        }),
      ],
    });
    const test = setup({ extensions: [slowHook] });
    const inner = await storage();
    const crashing = killable(inner);
    const first = await test.open(crashing.storage);
    const receipt = await first.deliver(inbound("hello", "evt-1"));
    await eventually(() => asked.count === 1);
    await expect(first.hub.status(receipt.submissionId)).resolves.toEqual({
      state: "sending",
    });
    crashing.kill();
    expect(test.adapter.sent).toEqual([]);

    asked.gate = undefined;
    const reopened = await storage();
    const second = await test.open(reopened);
    second.harness.resume();
    await second.harness.waitForIdle(context);
    expect(asked.count).toBe(2);
    expect(
      test.adapter.sent.map(({ message }) => message.parts[0]?.text),
    ).toEqual(["echo hello"]);
    await expect(second.hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    await second.harness.close(context);
  });

  it("reports a reply as blocked when a restart lacks the send task's definition", async () => {
    const storage = await sqliteStorage();
    const test = setup({ retry: { attempts: 3, baseDelayMs: 50 } });
    test.adapter.failures = 1;
    const opened = await storage();
    const first = await test.open(opened);
    const receipt = await first.deliver(inbound("hello", "evt-1"));
    await eventually(() => test.adapter.sent.length === 1);
    await first.harness.close(context);

    const reopened = await storage();
    const harness = await Harness.open(
      reopened,
      { models: createModels(), registry: createRegistry() },
      context,
    );
    const hub = test.channels.hub(harness);
    harness.resume();
    await eventually(async () => {
      const state = await stateOf(hub, receipt.submissionId);
      return state === "blocked";
    });
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "blocked",
      reason: "missing_task",
    });
    await harness.close(context);
  });
});
