import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  accepted,
  context,
  createWeb,
  eventually,
  gate,
  inbound,
  setup,
  testAdapter,
} from "./test-support";

describe("runtime registration", () => {
  it("starts a registered channel and delivers its replies", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    const adapter = testAdapter();
    let starts = 0;
    adapter.start = () => {
      starts++;
    };
    await hub.start();

    await hub.register("chat", { adapter, conversation: createWeb });
    const receipt = await accepted(
      hub.deliver("chat", inbound("hello", "evt-1")),
    );
    await harness.waitForIdle(context);

    expect(starts).toBe(1);
    expect(receipt.conversationId).toBeDefined();
    expect(adapter.sent.map(({ message }) => message.parts[0]?.text)).toEqual([
      "echo hello",
    ]);
    await harness.close(context);
  });

  it("waits for a registered adapter to start before sending", async () => {
    const test = setup({ retry: { attempts: 20, baseDelayMs: 5 } });
    const { harness, hub } = await test.open(new MemoryStorage());
    const adapter = testAdapter();
    const entered = gate();
    const ready = gate();
    const log: string[] = [];
    const send = adapter.send;
    adapter.send = async (message, ctx) => {
      log.push("send");
      return send(message, ctx);
    };
    adapter.start = async () => {
      log.push("start entered");
      entered.open();
      await ready.promise;
      log.push("start finished");
    };
    await hub.start();

    const registering = hub.register("chat", {
      adapter,
      conversation: createWeb,
    });
    await entered.promise;
    await accepted(hub.deliver("chat", inbound("hello", "evt-1")));
    ready.open();
    await registering;
    await harness.waitForIdle(context);

    expect(log).toEqual(["start entered", "start finished", "send"]);
    await harness.close(context);
  });

  it("cleans up an adapter that fails to start", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    const adapter = testAdapter();
    let stops = 0;
    adapter.start = async () => {
      throw new Error("bad token");
    };
    adapter.stop = async () => {
      stops++;
    };
    await hub.start();

    await expect(
      hub.register("chat", { adapter, conversation: createWeb }),
    ).rejects.toThrow("bad token");

    expect(stops).toBe(1);
    await harness.close(context);
  });

  it("allows registration again after an adapter fails to start", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    const broken = testAdapter();
    broken.start = async () => {
      throw new Error("bad token");
    };
    const adapter = testAdapter();
    await hub.start();
    await expect(
      hub.register("chat", { adapter: broken, conversation: createWeb }),
    ).rejects.toThrow("bad token");

    await hub.register("chat", { adapter, conversation: createWeb });
    await accepted(hub.deliver("chat", inbound("hello", "evt-1")));
    await harness.waitForIdle(context);

    expect(adapter.sent).toHaveLength(1);
    await harness.close(context);
  });

  it("restarts the same registration after adapter stop fails", async () => {
    const adapter = testAdapter();
    let starts = 0;
    let stops = 0;
    adapter.start = () => {
      starts++;
    };
    adapter.stop = async () => {
      stops++;
      if (stops === 1) throw new Error("disconnect failed");
    };
    const registration = { adapter, conversation: createWeb };
    const test = setup({ channels: { web: registration } });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    await expect(hub.unregister("web")).rejects.toThrow("disconnect failed");

    await hub.register("web", registration);
    await accepted(hub.deliver("web", inbound("hello", "evt-1")));
    await harness.waitForIdle(context);

    expect(starts).toBe(2);
    expect(adapter.sent).toHaveLength(1);
    await harness.close(context);
  });

  it("reads history through an adapter registered at runtime", async () => {
    const adapter = testAdapter();
    adapter.history = async () => ({
      content: "earlier messages",
      truncated: false,
    });
    const test = setup({
      respond: (text, last) =>
        last?.role === "user"
          ? fauxAssistantMessage(
              fauxToolCall("read_history", {
                channel: "chat",
                address: "thread-1",
              }),
              { stopReason: "toolUse" },
            )
          : fauxAssistantMessage(text),
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    await hub.register("chat", { adapter, conversation: createWeb });

    await accepted(hub.deliver("chat", inbound("hello", "evt-1")));
    await harness.waitForIdle(context);

    expect(adapter.sent[0]?.message.parts[0]?.text).toContain(
      "earlier messages",
    );
    await harness.close(context);
  });

  it("rejects a duplicate channel name", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());

    await expect(
      hub.register("web", { adapter: testAdapter() }),
    ).rejects.toThrow("Channel web exists");

    await harness.close(context);
  });

  it("unregisters one channel without stopping another", async () => {
    const web = testAdapter();
    const chat = testAdapter();
    const stopped: string[] = [];
    web.stop = async () => {
      stopped.push("web");
    };
    chat.stop = async () => {
      stopped.push("chat");
    };
    const test = setup({
      channels: {
        web: { adapter: web, conversation: createWeb },
        chat: { adapter: chat, conversation: createWeb },
      },
    });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();

    await hub.unregister("web");
    await accepted(hub.deliver("chat", inbound("two", "evt-2")));

    await expect(hub.deliver("web", inbound("three", "evt-3"))).rejects.toThrow(
      "No channel web",
    );
    expect(stopped).toEqual(["web"]);
    await harness.close(context);
  });

  it("preserves bindings for re-registration", async () => {
    const adapter = testAdapter();
    const test = setup({ adapter });
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    const first = await accepted(hub.deliver("web", inbound("one", "evt-1")));
    await hub.unregister("web");

    await hub.register("web", { adapter, conversation: createWeb });
    const next = await accepted(hub.deliver("web", inbound("four", "evt-4")));
    await harness.waitForIdle(context);

    expect(next.conversationId).toBe(first.conversationId);
    await harness.close(context);
  });

  it("finishes unregistering before re-registering the same adapter", async () => {
    const adapter = testAdapter();
    const test = setup({ adapter });
    const { harness, hub } = await test.open(new MemoryStorage());
    const log: string[] = [];
    const stopping = gate();
    adapter.start = () => {
      log.push("start");
    };
    adapter.stop = async () => {
      log.push("stopping");
      await stopping.promise;
      log.push("stopped");
    };
    await hub.start();

    const unregistering = hub.unregister("web");
    await eventually(() => log.includes("stopping"));
    const registering = hub.register("web", {
      adapter,
      conversation: createWeb,
    });
    stopping.open();
    await Promise.all([unregistering, registering]);

    expect(log).toEqual(["start", "stopping", "stopped", "start"]);
    await harness.close(context);
  });

  it("waits for an in-flight unregister during hub shutdown", async () => {
    const adapter = testAdapter();
    const test = setup({ adapter });
    const { harness, hub } = await test.open(new MemoryStorage());
    const entered = gate();
    const finish = gate();
    let stops = 0;
    adapter.stop = async () => {
      stops++;
      entered.open();
      await finish.promise;
    };
    await hub.start();

    const unregistering = hub.unregister("web");
    await entered.promise;
    const stopping = hub.stop();
    finish.open();
    await Promise.all([unregistering, stopping]);

    expect(stops).toBe(1);
    await harness.close(context);
  });

  it("retries a send while its channel is unregistered", async () => {
    const adapter = testAdapter();
    const test = setup({
      adapter,
      retry: { attempts: 10, baseDelayMs: 20 },
    });
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const receipt = await deliver(inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    await harness.commit(
      (tx) =>
        test.channels.send(tx, receipt.conversationId, {
          channel: "web",
          address: "thread-1",
          text: "later",
          idempotencyKey: "notify:later",
        }),
      context,
    );

    await hub.unregister("web");
    await eventually(() =>
      test.channelReports.some((report) => report.kind === "send_retry"),
    );

    expect(adapter.sent).toHaveLength(1);

    await hub.register("web", { adapter, conversation: createWeb });
    await eventually(() => adapter.sent.length === 2);

    expect(adapter.sent[1]?.message.parts[0]?.text).toBe("later");
    expect(adapter.sent[1]?.ctx.idempotencyKey).toBe("notify:later");
    await eventually(async () =>
      harness.commit(async (tx) => {
        const page = await tx.scanTasks(
          { conversationId: receipt.conversationId, kind: "channels.send" },
          100,
        );
        return (
          page.items.length === 2 &&
          page.items.every(
            (task) =>
              task.state.status === "terminal" &&
              task.state.outcome.status === "completed",
          )
        );
      }, context),
    );
    await harness.close(context);
  });
});
