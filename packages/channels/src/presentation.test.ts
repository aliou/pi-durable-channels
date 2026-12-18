import {
  context,
  eventually,
  type Gate,
  gate,
  holdTool,
  sqliteStorage,
} from "@aliou/pi-durable-testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type HarnessOptions, MemoryStorage } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { presentationAdapter } from "../../recording/test-adapter";
import { createWeb, inbound, setup } from "../test/support";

function clock() {
  let time = Date.now();
  const timers = new Map<() => void, number>();
  const setTimer: NonNullable<HarnessOptions["setTimer"]> = (
    callback,
    delay,
  ) => {
    timers.set(callback, time + delay);
    return () => {
      timers.delete(callback);
    };
  };
  return {
    now: () => time,
    setTimer,
    async until(check: () => boolean | Promise<boolean>) {
      await eventually(async () => {
        if (await check()) return true;
        time += 250;
        for (const [callback, deadline] of timers) {
          if (deadline > time) continue;
          timers.delete(callback);
          callback();
        }
        return false;
      });
    },
  };
}

it("cancels a presentation call before stopping its transport", async () => {
  const time = clock();
  const { adapter, controls } = presentationAdapter();
  const started = gate();
  const calls: string[] = [];
  adapter.stop = async () => {
    calls.push("stop");
  };
  controls.apply = async (_update, { signal }) => {
    started.open();
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    calls.push("aborted");
    signal.throwIfAborted();
  };
  const { harness, hub, deliver } = await setup({ adapter, ...time }).open(
    new MemoryStorage(),
  );
  await hub.start();
  await deliver(inbound("hello", "a"));
  await started.promise;
  try {
    await hub.stop();
    expect(calls).toEqual(["aborted", "stop"]);
  } finally {
    await harness.close(context);
  }
});

it("settles both reply keys when steering coalesces the first send to empty", async () => {
  const time = clock();
  const { adapter, applied } = presentationAdapter();
  const work = gate();
  const started = gate();
  const test = setup({
    adapter,
    ...time,
    extensions: [holdTool({ gate: work })],
    respond: (text) => {
      if (text !== "first") return fauxAssistantMessage("done");
      started.open();
      return fauxAssistantMessage(fauxToolCall("work", {}), {
        stopReason: "toolUse",
      });
    },
  });
  const { harness, hub, deliver } = await test.open(new MemoryStorage());
  try {
    const first = await deliver(inbound("first", "a"));
    await started.promise;
    const second = await deliver(inbound("second", "b"), { whenBusy: "steer" });
    work.open();
    await harness.waitForIdle(context);
    await hub.start();
    await time.until(() => applied.length > 0);
    expect(adapter.sent.map(({ message }) => message.parts)).toEqual([
      [],
      [{ type: "text", text: "done" }],
    ]);
    expect(applied[0]?.update).toMatchObject({
      busy: false,
      items: [first, second].map(({ submissionId }, index) => ({
        submissionId,
        outcome: "completed",
        hasReply: index === 1,
        reply: { idempotencyKey: adapter.sent[index]?.ctx.idempotencyKey },
      })),
    });
  } finally {
    work.open();
    await hub.stop();
    await harness.close(context);
  }
});

it.each(["completed", "failed"] as const)(
  "reconciles a %s reply that finishes before the watcher starts",
  async (outcome) => {
    const time = clock();
    const { adapter, applied } = presentationAdapter();
    adapter.failures = outcome === "failed" ? 1 : 0;
    const test = setup({
      adapter,
      retry: { attempts: 1, baseDelayMs: 1 },
      ...time,
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    try {
      const routing = {
        addressData: { alias: "remote" },
        replyContext: { owner: "user" },
      };
      const receipt = await deliver(inbound("hello", "a", routing));
      const duplicate = await deliver(inbound("hello", "a"));
      await deliver(inbound("note", "note"), { run: false });
      await harness.waitForIdle(context);
      const record = await harness.commit(
        (tx) => tx.submission(receipt.submissionId),
        context,
      );
      const status = await hub.status(receipt.submissionId);
      expect(record).toMatchObject({ status: "done" });
      expect(status).toMatchObject({
        state: outcome === "failed" ? "failed" : "done",
      });
      expect(duplicate).toEqual(receipt);
      expect(applied).toEqual([]);
      await hub.start();
      await time.until(() => applied.length > 0);
      expect(applied.map(({ update }) => update)).toMatchObject([
        {
          busy: false,
          items: [
            {
              submissionId: receipt.submissionId,
              outcome,
              progress: [],
              reply: routing,
            },
          ],
        },
      ]);
      expect(adapter.sent).toHaveLength(1);
    } finally {
      await hub.stop();
      await harness.close(context);
    }
  },
);

it("retries checkpointed cleanup after reopening and registering the adapter", async () => {
  const storage = await sqliteStorage();
  const time = clock();
  const first = presentationAdapter();
  first.controls.apply = async (_update, ctx) => {
    await ctx.saveState({ remoteId: "card-1" });
    throw new Error("offline");
  };
  const initial = setup({ adapter: first.adapter, ...time });
  const firstStorage = await storage();
  const opened = await initial.open(firstStorage);
  await opened.hub.start();
  const receipt = await opened.deliver(inbound("hello", "a"));
  await time.until(() =>
    initial.channelReports.some(({ kind }) => kind === "adapter_error"),
  );
  await opened.hub.stop();
  await opened.harness.close(context);

  const second = presentationAdapter();
  const secondStorage = await storage();
  const reopened = await setup({ channels: {}, ...time }).open(secondStorage);
  try {
    await reopened.hub.start();
    await reopened.harness.waitForIdle(context);
    await reopened.hub.register("web", {
      adapter: second.adapter,
      conversation: createWeb,
    });
    await time.until(() =>
      second.applied.some(({ update }) =>
        update.items.some(({ outcome }) => outcome === "completed"),
      ),
    );
    expect(second.applied[0]?.state).toEqual({ remoteId: "card-1" });
    expect(second.applied[0]?.update.items[0]?.submissionId).toBe(
      receipt.submissionId,
    );
    await time.until(async () => {
      const { tasks } = await reopened.harness.inspect(context);
      return tasks.every(
        ({ record }) =>
          record.kind !== "channels.presentation" ||
          record.state.status === "terminal",
      );
    });
  } finally {
    await reopened.hub.stop();
    await reopened.harness.close(context);
  }
});

it.each(["cancel", "clear"] as const)(
  "serializes presentation across %s without blocking other destinations",
  async (stop) => {
    const time = clock();
    const { adapter, applied, controls } = presentationAdapter();
    const held: { gate?: Gate } = { gate: gate() };
    const release = gate();
    const test = setup({
      adapter,
      ...time,
      extensions: [holdTool(held)],
      respond: (text) =>
        text === "hold"
          ? fauxAssistantMessage(fauxToolCall("work", {}), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("done"),
    });
    controls.apply = async (update) => {
      if (update.key === "thread-1" && !update.busy) await release.promise;
    };
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    try {
      await hub.start();
      await deliver(inbound("first", "a"));
      await time.until(() =>
        applied.some(({ update }) => update.key === "thread-1" && !update.busy),
      );
      const second = await deliver(inbound("hold", "b"));
      const other = await deliver(
        inbound("other", "c", { address: "thread-2" }),
      );
      await time.until(() =>
        applied.some(({ update }) =>
          update.items.some(
            ({ submissionId, outcome }) =>
              submissionId === other.submissionId && outcome === "completed",
          ),
        ),
      );
      expect(
        applied.some(({ update }) =>
          update.items.some(
            ({ submissionId }) => submissionId === second.submissionId,
          ),
        ),
      ).toBe(false);
      release.open();
      await time.until(() =>
        applied.some(
          ({ update }) =>
            update.busy &&
            update.items.some(
              ({ submissionId }) => submissionId === second.submissionId,
            ),
        ),
      );
      const cancel = hub[stop]({ channel: "web", address: "thread-1" });
      held.gate?.open();
      await cancel;
      await time.until(() =>
        applied.some(
          ({ update }) =>
            !update.busy &&
            update.items.some(
              ({ submissionId, outcome }) =>
                submissionId === second.submissionId && outcome === "aborted",
            ),
        ),
      );
    } finally {
      release.open();
      held.gate?.open();
      await hub.stop();
      await harness.close(context);
    }
  },
);

it("keeps shared status busy while retrying the previous run's cleanup", async () => {
  const time = clock();
  const { adapter, applied, controls } = presentationAdapter();
  const work = gate();
  const rejected = gate();
  const retry = gate();
  const test = setup({
    adapter,
    ...time,
    extensions: [holdTool({ gate: work })],
    respond: (text) =>
      text === "hold"
        ? fauxAssistantMessage(fauxToolCall("work", {}), {
            stopReason: "toolUse",
          })
        : fauxAssistantMessage("done"),
  });
  controls.apply = async ({ items, busy }) => {
    if (busy || !items.some(({ outcome }) => outcome === "completed")) return;
    rejected.open();
    await retry.promise;
    throw new Error("offline");
  };
  const { harness, hub, deliver } = await test.open(new MemoryStorage());
  try {
    await hub.start();
    const first = await deliver(inbound("first", "a"));
    await time.until(() => applied.some(({ update }) => !update.busy));
    await rejected.promise;
    const second = await deliver(inbound("hold", "b"));
    await time.until(async () => {
      const current = await hub.status(second.submissionId);
      return current?.state === "running";
    });
    retry.open();
    await time.until(() =>
      applied.some(({ update }) =>
        update.items.some(
          ({ submissionId }) => submissionId === second.submissionId,
        ),
      ),
    );
    expect(applied.at(-1)?.update).toMatchObject({
      busy: true,
      items: [
        { submissionId: first.submissionId, outcome: "completed" },
        { submissionId: second.submissionId, outcome: "pending" },
      ],
    });
  } finally {
    retry.open();
    work.open();
    await hub.stop();
    await harness.close(context);
  }
});
