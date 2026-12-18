import { context, eventually, gate } from "@aliou/pi-durable-testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { assert, describe, expect, it } from "vitest";
import { testAdapter } from "../../recording/test-adapter";
import { accepted, createWeb, inbound, setup } from "../test/support";
import type { AdapterStart } from "./types";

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

describe("stop", () => {
  function stoppable(test: ReturnType<typeof setup>) {
    const log: string[] = [];
    const started: Partial<AdapterStart> = {};
    test.adapter.start = (ctx) => {
      Object.assign(started, ctx);
    };
    test.adapter.stop = async () => {
      log.push("adapter stopped");
    };
    return { log, started };
  }

  it("stores a delivery in flight before closing adapters, and resolves after it", async () => {
    const test = setup();
    const { log, started } = stoppable(test);
    const download = gate();
    test.adapter.fetchFile = async () => {
      log.push("downloading");
      await download.promise;
      return new TextEncoder().encode("notes");
    };
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    const file = { name: "a.txt", mimeType: "text/plain", url: "u" };
    assert(started.deliver);
    assert(started.signal);
    const delivery = started.deliver({
      ...inbound("hi", "evt-1"),
      files: [file],
    });
    void delivery.then(() =>
      log.push(`stored, open=${!started.signal?.aborted}`),
    );
    await eventually(() => log.includes("downloading"));
    const stopping = hub.stop().then(() => log.push("hub stopped"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log).toEqual(["downloading"]);
    download.open();
    await stopping;
    expect(log).toEqual([
      "downloading",
      "stored, open=true",
      "adapter stopped",
      "hub stopped",
    ]);
    const receipt = await accepted(delivery);
    await expect(hub.status(receipt.submissionId)).resolves.toBeDefined();
    await harness.close(context);
  });

  it("rejects every change after stop and keeps the reads", async () => {
    const test = setup();
    const { started } = stoppable(test);
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    const receipt = await deliver(inbound("hi", "evt-1"));
    await harness.waitForIdle(context);
    await hub.stop();
    const key = { channel: "web", address: "thread-1" };
    assert(started.deliver);
    assert(started.cancel);
    const changes = [
      hub.deliver("web", inbound("again", "evt-2")),
      started.deliver(inbound("again", "evt-3")),
      hub.bind({ channel: "web", address: "other" }, receipt.conversationId),
      hub.cancel(key),
      hub.clear(key),
      hub.compact(key),
      hub.end(key),
      started.cancel("thread-1"),
    ];
    for (const change of changes)
      await expect(change).rejects.toThrow("Channels hub is stopped");
    await expect(hub.conversationOf(key)).resolves.toBe(receipt.conversationId);
    await expect(hub.addresses(receipt.conversationId)).resolves.toEqual([key]);
    await expect(hub.status(receipt.submissionId)).resolves.toEqual({
      state: "done",
    });
    await harness.close(context);
  });

  it("starts once: a second start or a start after stop rejects", async () => {
    const test = setup();
    const { harness, hub } = await test.open(new MemoryStorage());
    await hub.start();
    await expect(hub.start()).rejects.toThrow("can only start once");
    await hub.stop();
    const unstarted = test.channels.hub(harness);
    await unstarted.stop();
    await expect(unstarted.start()).rejects.toThrow("can only start once");
    await harness.close(context);
  });

  it("waits for a start in progress before stopping, and stops what it started", async () => {
    const test = setup();
    const { log, started } = stoppable(test);
    const ready = gate();
    test.adapter.start = async (ctx) => {
      Object.assign(started, ctx);
      await ready.promise;
      log.push(`started, open=${!ctx.signal.aborted}`);
    };
    test.adapter.events = (_target, event) => {
      log.push(event.type);
    };
    const { harness, hub } = await test.open(new MemoryStorage());
    const starting = hub.start();
    await eventually(() => started.signal !== undefined);
    const stopping = hub.stop();
    ready.open();
    await starting;
    await stopping;
    expect(log).toEqual(["started, open=true", "adapter stopped"]);
    const other = test.channels.hub(harness);
    await other.deliver("web", inbound("hello", "evt-1"));
    await harness.waitForIdle(context);
    expect(test.adapter.sent).toHaveLength(1);
    expect(log).toEqual(["started, open=true", "adapter stopped"]);
    await harness.close(context);
  });

  it("rejects start when an adapter fails to start", async () => {
    const test = setup();
    test.adapter.start = async () => {
      throw new Error("bad token");
    };
    const { harness, hub } = await test.open(new MemoryStorage());
    await expect(hub.start()).rejects.toThrow("bad token");
    await hub.stop();
    await harness.close(context);
  });

  it("stops adapters after the events calls in flight finish", async () => {
    const test = setup();
    const { log } = stoppable(test);
    const rendering = gate();
    test.adapter.events = async (_target, event) => {
      if (event.type !== "run_started") return;
      log.push("rendering");
      await rendering.promise;
      log.push("rendered");
    };
    const { harness, hub, deliver } = await test.open(new MemoryStorage());
    await hub.start();
    await deliver(inbound("hi", "evt-1"));
    await eventually(() => log.includes("rendering"));
    const stopping = hub.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log).toEqual(["rendering"]);
    rendering.open();
    await stopping;
    expect(log).toEqual(["rendering", "rendered", "adapter stopped"]);
    await harness.waitForIdle(context);
    await harness.close(context);
  });
});
