import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChannelReport,
  createChannels,
  type OutboundPart,
  type SendContext,
} from "@aliou/pi-durable-channels";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type AssistantMessage,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  type Extension,
  Harness,
  type HarnessOptions,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { startEmulator } from "../test/emulator";
import { message, SECRET, served, signed, until } from "../test/events";
import { type Call, slackWire, type WireOptions } from "../test/slack-wire";
import { type PeerOptions, socketPeer } from "../test/socket-peer";
import { SLACK_BLOCK_KIT, type SlackBlockKit } from "./block-kit";
import type { NameThread } from "./naming";
import { type SlackOptions, slackChannel } from "./slack";
import { httpEvents, type SlackTransport, socketMode } from "./transport";

const FILES = {
  "/files/cat.png": "png-bytes",
  "/files/report.pdf": "%PDF quarterly numbers",
};

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const held: { release?: () => void } = {};
const releaseHeld = () => held.release?.();

const holdTool = defineExtension({
  name: "test-hold",
  tools: [
    defineTool({
      name: "hold",
      description: "Wait",
      parameters: obj({}),
      execute: async () => {
        await new Promise<void>((resolve) => {
          held.release = resolve;
        });
        return { output: [{ type: "text", text: "held" }] };
      },
    }),
  ],
});

const lookTool = (beforeLook: (file: string) => Promise<void>) =>
  defineExtension({
    name: "test-look",
    tools: [
      defineTool({
        name: "look",
        description: "Look at a file",
        parameters: obj({ file: str() }),
        execute: async ({ file }) => {
          await beforeLook(file);
          return { output: [{ type: "text", text: "seen" }] };
        },
      }),
    ],
  });

type Seen = { texts: string[][]; images: string[] };

function record(seen: Seen, messages: readonly Message[]): string | undefined {
  const users = messages.flatMap((each) => {
    if (each.role !== "user") return [];
    if (typeof each.content === "string") return [each.content];
    seen.images.push(
      ...each.content.flatMap((part) =>
        part.type === "image" ? [part.mimeType] : [],
      ),
    );
    return each.content.flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
  });
  seen.texts.push(users);
  return users.at(-1);
}

type OpenOptions = {
  respond?: (
    ...args: Parameters<FauxResponseFactory>
  ) => AssistantMessage | undefined;
  faux?: Parameters<typeof fauxProvider>[0];
  env?: HarnessOptions["env"];
  extensions?: Extension[];
  config?: SlackOptions["config"];
  nameThread?: NameThread;
  transport?: SlackTransport;
  wire?: WireOptions;
  appId?: string;
  configToken?: string;
};

async function open(options: OpenOptions = {}) {
  const slackApi = slackWire(FILES, options.wire);
  const host = await openHost(options, {
    ...slackApi,
    bot: { token: "xoxb-test" },
  });
  return { ...host, ...slackApi };
}

async function openHost(
  options: OpenOptions,
  api: { apiUrl: string; bot: { token: string }; origin?: string },
  storage: Parameters<typeof Harness.open>[0] = new MemoryStorage(),
) {
  const slack = slackChannel({
    botToken: api.bot.token,
    transport: options.transport ?? httpEvents(SECRET),
    apiUrl: api.apiUrl,
    filesUrl: api.origin,
    appId: options.appId,
    configToken: options.configToken,
    config:
      options.config ??
      ((target) => ({
        scope: "thread",
        trigger: target.conversationType === "im" ? "every_message" : "mention",
        context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
        readTool: true,
      })),
    nameThread: options.nameThread,
  });
  const reports: ChannelReport[] = [];
  const channels = createChannels({
    channels: {
      slack: {
        adapter: slack,
        conversation: () => ({
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        }),
      },
    },
    onReport: (report) => {
      reports.push(report);
    },
  });
  const seen: Seen = { texts: [], images: [] };
  const answer: FauxResponseFactory = (transcript, ...rest) => {
    const last = record(seen, transcript.messages);
    return (
      options.respond?.(transcript, ...rest) ??
      fauxAssistantMessage(`re: ${last}`)
    );
  };
  const faux = fauxProvider(options.faux);
  faux.setResponses(Array.from({ length: 20 }, () => answer));
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(channels.extension);
  registry.install(channels.tools);
  for (const extension of options.extensions ?? []) registry.install(extension);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      env: options.env,
      settings: { progress: { partialIntervalMs: 0 } },
    },
    context,
  );
  const hub = channels.hub(harness, { env: options.env });
  const post = (request: Request) => served(slack)(request);
  const event = (body: Record<string, unknown>) =>
    post(signed({ type: "event_callback", team_id: "T1", event: body }));
  return { post, hub, harness, seen, event, reports, slack };
}

const posts = (calls: Call[]) =>
  calls
    .filter(({ method }) => method === "chat.postMessage")
    .map(({ body }) => body);

const methods = (calls: Call[]) =>
  calls
    .map(({ method }) => method)
    .filter((method, index, all) => all[index - 1] !== method);

const nativeBlock = {
  type: "section",
  text: { type: "mrkdwn", text: "*Deployment completed*" },
};

function represented(
  text: string,
  blocks: SlackBlockKit["blocks"] = [nativeBlock],
): OutboundPart {
  return {
    type: "text",
    text,
    representations: { [SLACK_BLOCK_KIT]: { blocks } },
  };
}

async function direct(
  options: { wire?: WireOptions; nameThread?: NameThread } = {},
) {
  const api = slackWire({}, options.wire);
  const slack = slackChannel({
    botToken: "xoxb-test",
    transport: httpEvents(SECRET),
    apiUrl: api.apiUrl,
    config: () => ({
      scope: "thread",
      trigger: "every_message",
      context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
      readTool: true,
    }),
    nameThread: options.nameThread,
  });
  const send = (
    parts: OutboundPart[],
    address = "D1:200.000100",
    replyContext?: SendContext["replyContext"],
  ) =>
    slack.send(
      { address, parts },
      {
        idempotencyKey: "reply:native",
        replyContext,
        signal: new AbortController().signal,
      },
    );
  return { ...api, slack, send };
}

describe("slack channel end to end", () => {
  it("answers 503 before start", async () => {
    const { post, harness } = await open();
    const response = await post(signed({ type: "url_verification" }));
    expect(response.status).toBe(503);
    await harness.close(context);
  });

  it("reports the events it skips", async () => {
    const { hub, harness, event, reports } = await open();
    await hub.start();
    await event(message({ bot_id: "B1", subtype: "bot_message" }));
    await event(message({ ts: "300.1", text: "no mention" }));
    expect(reports).toEqual([
      {
        kind: "skipped",
        channel: "slack",
        detail: "message/bot_message C1 200.000100 from a bot",
      },
      { kind: "skipped", channel: "slack", detail: "message C1 300.1" },
    ]);
    await harness.close(context);
  });

  it("serves no requests over Socket Mode", () => {
    const slack = slackChannel({
      botToken: "xoxb-test",
      transport: socketMode("xapp-test"),
      config: () => ({
        scope: "thread",
        trigger: "every_message",
        context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
        readTool: true,
      }),
    });
    expect(slack.fetch).toBeUndefined();
  });

  it("opens a case thread, then follows the thread: notes as context, mentions as questions", async () => {
    const { post, hub, harness, calls, seen } = await open();
    await hub.start();
    expect(calls[0]).toMatchObject({
      method: "auth.test",
      token: "Bearer xoxb-test",
    });

    const challenge = await post(
      signed({ type: "url_verification", challenge: "c-1" }),
    );
    await expect(challenge.json()).resolves.toEqual({ challenge: "c-1" });
    const forged = await post(
      signed({ type: "url_verification", challenge: "c-1" }, { secret: "x" }),
    );
    expect(forged.status).toBe(401);

    const signal = (id: string) =>
      hub.deliver("slack", {
        address: "C1:cus_acme",
        text: `payment failed ${id}`,
        requestId: `stripe:${id}`,
        author: "stripe",
      });
    const first = await signal("evt_1");
    if (first === undefined) throw new Error("case was ignored");
    await harness.waitForIdle(context);
    await signal("evt_2");
    await harness.waitForIdle(context);
    expect(posts(calls)).toEqual([
      { channel: "C1", markdown_text: "re: payment failed evt_1" },
      {
        channel: "C1",
        markdown_text: "re: payment failed evt_2",
        thread_ts: "100.000100",
      },
    ]);

    const event = (fields: Record<string, unknown>) =>
      post(
        signed({
          type: "event_callback",
          event_id: "Ev1",
          team_id: "T1",
          event: message({ thread_ts: "100.000100", ...fields }),
        }),
      );
    const note = await event({ ts: "300.1", text: "they emailed us" });
    const question = await event({ ts: "300.2", text: "<@UBOT> next step?" });
    const retried = await event({ ts: "300.2", text: "<@UBOT> next step?" });
    expect([note.status, question.status, retried.status]).toEqual([
      200, 200, 200,
    ]);
    await harness.waitForIdle(context);

    expect(posts(calls).slice(2)).toEqual([
      {
        channel: "C1",
        markdown_text: "re: <@UBOT> next step?",
        thread_ts: "100.000100",
      },
    ]);
    expect(seen.texts.at(-1)).toEqual([
      "payment failed evt_1",
      "payment failed evt_2",
      "<@UBOT> next step?",
    ]);
    await expect(hub.status(first.submissionId)).resolves.toEqual({
      state: "done",
    });
    await harness.close(context);
  });

  it("answers a direct message with files, showing its narration between its tool calls as steps before the answer", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "slack-env-"));
    directories.push(cwd);
    const env = new NodeExecutionEnv({ cwd });
    const reply = "Here is what I see in the picture and the report.";
    const looked: string[] = [];
    const gates = new Map<string, () => void>();
    const { hub, harness, calls, seen, event, origin } = await open({
      env: () => env,
      faux: { tokensPerSecond: 200, tokenSize: { min: 1, max: 1 } },
      extensions: [
        lookTool(async (file) => {
          looked.push(file);
          await new Promise<void>((resolve) => gates.set(file, resolve));
        }),
      ],
      respond: (transcript) => {
        const looked = transcript.messages.filter(
          ({ role }) => role === "toolResult",
        ).length;
        const turns = [
          ["Let me look.", "report.pdf"],
          ["Now the picture.", "cat.png"],
        ];
        const [text, file] = turns[looked] ?? [];
        if (text === undefined || file === undefined)
          return fauxAssistantMessage(reply);
        return fauxAssistantMessage(
          [fauxText(text), fauxToolCall("look", { file })],
          { stopReason: "toolUse" },
        );
      },
    });
    await hub.start();
    const file = (name: string, mimetype: string) => ({
      id: name,
      name,
      mimetype,
      url_private: `${origin}/files/${name}`,
    });
    const response = await event(
      message({
        channel: "D1",
        channel_type: "im",
        subtype: "file_share",
        text: "what is this?",
        files: [
          file("cat.png", "image/png"),
          file("report.pdf", "application/pdf"),
        ],
      }),
    );
    expect(response.status).toBe(200);
    for (const file of ["report.pdf", "cat.png"]) {
      await until(
        () =>
          looked.includes(file) &&
          calls.some(
            ({ body }) =>
              body.text === "Working…" &&
              JSON.stringify(body.blocks).includes(`look ${file}`),
          ),
      );
      gates.get(file)?.();
    }
    await harness.waitForIdle(context);
    await until(() => calls.some(({ body }) => body.text === "Done: 2 steps"));

    const [text = ""] = seen.texts.at(-1) ?? [];
    const lines = text.split("\n");
    expect(lines[0]).toBe("what is this?");
    const pdf = /^Attached file (\S+) \(application\/pdf\)$/.exec(
      lines[2] ?? "",
    )?.[1];
    await expect(readFile(pdf ?? "", "utf8")).resolves.toBe(
      FILES["/files/report.pdf"],
    );
    expect(seen.images).toContain("image/png");

    const used = methods(calls).filter((method) => !method.startsWith("GET"));
    expect(used.slice(0, 4)).toEqual([
      "auth.test",
      "conversations.info",
      "agents.sessions.setStatus",
      "chat.postMessage",
    ]);
    expect(used.slice(-3)).toEqual([
      "chat.postMessage",
      "agents.sessions.setStatus",
      "chat.update",
    ]);
    const body = (method: string) =>
      calls.find((call) => call.method === method)?.body;
    expect(body("agents.sessions.setStatus")).toEqual({
      channel_id: "D1",
      thread_ts: "200.000100",
      status: "processing",
      initiator_user_id: "U1",
      title: "what is this?",
    });
    const [plan, answer] = posts(calls);
    expect(plan).toMatchObject({
      channel: "D1",
      thread_ts: "200.000100",
      text: "Working…",
      blocks: [{ type: "plan" }],
    });
    const updates = calls.filter(({ method }) => method === "chat.update");
    const done = updates.at(-1)?.body;
    expect(done).toMatchObject({
      text: "Done: 2 steps",
      blocks: [{ title: "Done: 2 steps" }],
    });
    const narration = (text: string) => ({
      title: text,
      status: "complete",
      hide_title: true,
      details: {
        type: "rich_text",
        elements: [
          { type: "rich_text_section", elements: [{ type: "text", text }] },
        ],
      },
    });
    const tool = (title: string) => ({ title, status: "complete" });
    const [block] = (done?.blocks ?? []) as {
      tasks: Record<string, unknown>[];
    }[];
    expect(block?.tasks.map(({ task_id: _, ...task }) => task)).toEqual([
      narration("Let me look."),
      tool("look report.pdf"),
      narration("Now the picture."),
      tool("look cat.png"),
    ]);
    expect(answer).toEqual({
      channel: "D1",
      markdown_text: reply,
      thread_ts: "200.000100",
    });
    await harness.close(context);
  });

  it("names a session from the request, renames it once from the answer, and leaves a person's title alone", async () => {
    const asked: { request: string; answer: string }[] = [];
    const { hub, harness, calls, event } = await open({
      nameThread: async (input) => {
        asked.push(input);
        return "Picture: triage `cat.png`\n";
      },
    });
    await hub.start();
    const ask = (ts: string, text: string) =>
      event(
        message({
          channel: "D1",
          channel_type: "im",
          ts,
          text,
          thread_ts: "200.000100",
        }),
      );
    await event(
      message({
        channel: "D1",
        channel_type: "im",
        text: "<@UBOT>   what is   this?",
      }),
    );
    await harness.waitForIdle(context);
    await until(() =>
      calls.some(({ method }) => method === "agents.sessions.rename"),
    );
    await until(() =>
      calls.some(({ method }) => method === "agents.sessions.setStatus"),
    );
    await ask("300.1", "and that?");
    await harness.waitForIdle(context);
    await event({
      type: "agent_session_title_changed",
      channel: "D1",
      thread_ts: "200.000100",
      title: "Mine",
    });
    await ask("300.2", "one more");
    await harness.waitForIdle(context);

    const body = (method: string) =>
      calls.find((call) => call.method === method)?.body;
    expect(body("agents.sessions.setStatus")).toMatchObject({
      title: "what is this?",
    });
    expect(asked).toEqual([
      {
        request: "<@UBOT>   what is   this?",
        answer: "re: <@UBOT>   what is   this?",
      },
    ]);
    expect(
      calls
        .filter(({ method }) => method === "agents.sessions.rename")
        .map(({ body }) => body),
    ).toEqual([
      {
        channel_id: "D1",
        thread_ts: "200.000100",
        title: "Picture triage cat.png",
      },
    ]);
    await harness.close(context);
  });

  it("runs every message of a thread it belongs to, and stays quiet when the agent declines", async () => {
    const { hub, harness, calls, event } = await open({
      config: (target) => ({
        scope: "thread",
        trigger:
          target.conversationType === "im" || target.threadTs !== undefined
            ? "every_message"
            : "mention",
        context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
        readTool: true,
      }),
      respond: (transcript) => {
        const last = transcript.messages.at(-1);
        const quiet =
          last?.role === "user" &&
          JSON.stringify(last.content).includes("lunch");
        return quiet
          ? fauxAssistantMessage(fauxToolCall("no_reply", {}), {
              stopReason: "toolUse",
            })
          : undefined;
      },
    });
    await hub.start();
    await event(message({ text: "<@UBOT> what broke?" }));
    await harness.waitForIdle(context);
    await event(
      message({ thread_ts: "200.000100", ts: "300.1", text: "and the api?" }),
    );
    await harness.waitForIdle(context);
    await event(
      message({ thread_ts: "200.000100", ts: "300.2", text: "lunch anyone?" }),
    );
    await event(message({ thread_ts: "999.1", ts: "300.3", text: "hi" }));
    await harness.waitForIdle(context);
    await until(() =>
      calls.some(
        ({ method, body }) =>
          method === "agents.sessions.setStatus" && body.status === "active",
      ),
    );

    expect(posts(calls).map((post) => post.markdown_text)).toEqual([
      "re: <@UBOT> what broke?",
      "re: and the api?",
    ]);
    const statuses = calls
      .filter(({ method }) => method === "agents.sessions.setStatus")
      .map(({ body }) => body.status);
    expect(statuses.at(-1)).toBe("active");
    await harness.close(context);
  });

  it("stops the run when the user presses stop", async () => {
    const { hub, harness, calls, event } = await open({
      extensions: [holdTool],
      respond: (transcript) =>
        transcript.messages.at(-1)?.role === "user"
          ? fauxAssistantMessage(fauxToolCall("hold", {}), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("done"),
    });
    await hub.start();
    held.release = undefined;
    await event(message({ channel: "D1", channel_type: "im", text: "dig in" }));
    await until(
      () =>
        held.release !== undefined &&
        calls.some(({ body }) => body.text === "Working…"),
    );
    const stopped = event({
      type: "agent_session_stopped",
      channel: "D1",
      thread_ts: "200.000100",
    });
    releaseHeld();
    const response = await stopped;
    expect(response.status).toBe(200);
    await harness.waitForIdle(context);
    const statuses = () =>
      calls
        .filter(({ method }) => method === "agents.sessions.setStatus")
        .map(({ body }) => body.status);
    await until(() => statuses().length === 2);
    expect(statuses()).toEqual(["processing", "active"]);
    expect(posts(calls).map(({ markdown_text }) => markdown_text)).toEqual([
      undefined,
    ]);
    await until(() => calls.some(({ method }) => method === "chat.update"));
    const update = calls.find(({ method }) => method === "chat.update");
    expect(update?.body).toMatchObject({ text: "Stopped after 1 step" });
    await harness.close(context);
  });
  it("shares a conversation across Slack threads and keeps each reply in its triggering thread", async () => {
    let scope: "thread" | "conversation" = "conversation";
    const targets: Parameters<SlackOptions["config"]>[0][] = [];
    const { hub, harness, calls, event, seen } = await open({
      config: (target) => {
        targets.push(target);
        return {
          scope,
          trigger: "mention",
          context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
          readTool: true,
        };
      },
    });
    await hub.start();
    await event(message({ text: "<@UBOT> first" }));
    await harness.waitForIdle(context);
    await event(
      message({
        thread_ts: "200.000100",
        ts: "250.1",
        text: "<@UBOT> follow up",
      }),
    );
    await harness.waitForIdle(context);
    await event(message({ ts: "300.1", text: "<@UBOT> another root" }));
    await harness.waitForIdle(context);

    expect(posts(calls).map(({ thread_ts }) => thread_ts)).toEqual([
      "200.000100",
      "200.000100",
      "300.1",
    ]);
    expect(seen.texts.at(-1)).toEqual([
      "<@UBOT> first",
      "<@UBOT> follow up",
      "<@UBOT> another root",
    ]);
    const conversation = await hub.conversationOf({
      channel: "slack",
      address: "C1",
    });
    await expect(
      hub.conversationOf({ channel: "slack", address: "C1:200.000100" }),
    ).resolves.toBe(conversation);
    expect(targets[0]).toEqual({
      teamId: "T1",
      teamName: "Acme",
      conversationId: "C1",
      conversationName: "general",
      conversationType: "channel",
      threadTs: undefined,
      userId: "U1",
    });

    scope = "thread";
    await event(
      message({
        thread_ts: "200.000100",
        ts: "350.1",
        text: "<@UBOT> still bound",
      }),
    );
    await harness.waitForIdle(context);
    await expect(
      hub.conversationOf({ channel: "slack", address: "C1:200.000100" }),
    ).resolves.toBe(conversation);
    expect(
      calls.filter(({ method }) => method === "conversations.info"),
    ).toHaveLength(1);
    await harness.close(context);
  });

  it("cancels a shared conversation from a Slack thread without an exact alias", async () => {
    const { hub, harness, event, calls } = await open({
      extensions: [holdTool],
      config: () => ({
        scope: "conversation",
        trigger: "mention",
        context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
        readTool: true,
      }),
      respond: (transcript) =>
        transcript.messages.at(-1)?.role === "user"
          ? fauxAssistantMessage(fauxToolCall("hold", {}), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("done"),
    });
    await hub.start();
    held.release = undefined;
    await event(message({ text: "<@UBOT> hold this" }));
    await until(
      () =>
        held.release !== undefined &&
        calls.some(
          ({ method, body }) =>
            method === "agents.sessions.setStatus" &&
            body.status === "processing",
        ),
    );
    const stopped = event({
      type: "agent_session_stopped",
      channel: "C1",
      thread_ts: "200.000100",
    });
    releaseHeld();
    await stopped;
    await harness.waitForIdle(context);
    await until(() =>
      calls.some(
        ({ method, body }) =>
          method === "agents.sessions.setStatus" && body.status === "active",
      ),
    );
    expect(
      calls
        .filter(({ method }) => method === "agents.sessions.setStatus")
        .map(({ body }) => body.status),
    ).toEqual(["processing", "active"]);
    await harness.close(context);
  });

  it("retries failed metadata lookups without caching a missing name", async () => {
    let fail = true;
    const names: (string | undefined)[] = [];
    const { hub, harness, event, calls } = await open({
      wire: {
        respond: (method, _body, fallback) => {
          if (method !== "conversations.info") return fallback;
          if (fail) {
            fail = false;
            return { ok: false, error: "missing_scope" };
          }
          return fallback;
        },
      },
      config: (target) => {
        names.push(target.conversationName);
        return {
          scope: "thread",
          trigger: "mention",
          context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
          readTool: true,
        };
      },
    });
    await hub.start();
    await event(message({ channel_type: "channel", text: "<@UBOT> first" }));
    await event(message({ ts: "300.1", text: "<@UBOT> second" }));
    await harness.waitForIdle(context);
    expect(names).toEqual([undefined, "general"]);
    expect(
      calls.filter(({ method }) => method === "conversations.info"),
    ).toHaveLength(2);
    expect(
      posts(calls).filter(({ markdown_text }) =>
        String(markdown_text).includes("Slack adapter issue"),
      ),
    ).toHaveLength(1);
    await harness.close(context);
  });

  it("admits out-of-order messages without moving the cursor backward", async () => {
    let trigger: "every_message" | "mention" = "every_message";
    const { hub, harness, event, calls } = await open({
      config: () => ({
        scope: "thread",
        trigger,
        context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
        readTool: true,
      }),
    });
    await hub.start();
    await event(message({ channel: "D1", channel_type: "im", ts: "300.1" }));
    await event(
      message({
        channel: "D1",
        channel_type: "im",
        thread_ts: "300.1",
        ts: "250.1",
        text: "late",
      }),
    );
    await harness.waitForIdle(context);
    trigger = "mention";
    await event(
      message({
        channel: "D1",
        channel_type: "im",
        thread_ts: "300.1",
        ts: "400.1",
        text: "<@UBOT> next",
      }),
    );
    await harness.waitForIdle(context);
    expect(
      calls.find(({ method }) => method === "conversations.replies")?.body,
    ).toMatchObject({ oldest: "300.1", latest: "400.1" });
    await harness.close(context);
  });

  it("admits passive Slack messages only in a later bounded mention batch", async () => {
    const { hub, harness, event, seen } = await open({
      wire: {
        respond: (method, _body, fallback) =>
          method === "conversations.replies"
            ? {
                ok: true,
                messages: [
                  message({ ts: "250.1", text: "passive context" }),
                  message({ ts: "260.1", text: "bot notice", bot_id: "B1" }),
                ],
              }
            : fallback,
      },
    });
    await hub.start();
    await event(message({ text: "<@UBOT> start" }));
    await harness.waitForIdle(context);
    await event(
      message({
        thread_ts: "200.000100",
        ts: "250.1",
        text: "passive context",
      }),
    );
    await event(
      message({
        thread_ts: "200.000100",
        ts: "300.1",
        text: "<@UBOT> continue",
      }),
    );
    await harness.waitForIdle(context);
    expect(seen.texts).toHaveLength(2);
    expect(seen.texts[1]?.at(-1)).toContain("passive context");
    expect(seen.texts[1]?.at(-1)).toContain(
      "Triggering message:\n<@UBOT> continue",
    );
    expect(seen.texts[1]?.at(-1)).not.toContain("bot notice");

    await event(
      message({ thread_ts: "200.000100", ts: "290.1", text: "<@UBOT> old" }),
    );
    await harness.waitForIdle(context);
    expect(seen.texts).toHaveLength(2);
    await harness.close(context);
  });

  it("degrades to the trigger when history fails and keeps notices out of the model input", async () => {
    const { hub, harness, event, reports, calls, seen } = await open({
      wire: {
        respond: (method, _body, fallback) =>
          method === "conversations.replies"
            ? { ok: false, error: "missing_scope" }
            : fallback,
      },
    });
    await hub.start();
    await event(message({ text: "<@UBOT> help" }));
    await harness.waitForIdle(context);
    expect(seen.texts[0]?.at(-1)).toContain(
      "Earlier Slack history was unavailable.",
    );
    expect(seen.texts[0]?.at(-1)).not.toContain("Slack adapter issue");
    expect(reports.some(({ kind }) => kind === "adapter_error")).toBe(true);
    expect(posts(calls).map(({ markdown_text }) => markdown_text)).toEqual([
      expect.stringContaining("Slack adapter issue"),
      expect.stringContaining("Earlier Slack history was unavailable."),
    ]);
    await harness.close(context);
  });

  it("resolves live history authorization without advancing the admission cursor", async () => {
    let readTool = false;
    const users: (string | undefined)[] = [];
    const { hub, harness, event, slack, calls } = await open({
      config: (target) => {
        users.push(target.userId);
        return {
          scope: "thread",
          trigger: "mention",
          context: { maxMessages: 20, maxBytes: 20_000, maxFiles: 5 },
          readTool,
        };
      },
    });
    await hub.start();
    await event(message({ text: "<@UBOT> start" }));
    await harness.waitForIdle(context);
    const request = {
      address: "C1:200.000100",
      maxBytes: 1000,
    };
    await expect(
      slack.history?.(request, { signal: new AbortController().signal }),
    ).rejects.toThrow("disabled");
    readTool = true;
    await expect(
      slack.history?.(request, { signal: new AbortController().signal }),
    ).resolves.toMatchObject({ content: "", truncated: false });
    expect(users.at(-1)).toBeUndefined();
    await event(
      message({ thread_ts: "200.000100", ts: "300.1", text: "<@UBOT> next" }),
    );
    await harness.waitForIdle(context);
    expect(
      calls.find(
        ({ method, body }) =>
          method === "conversations.replies" && body.latest === "300.1",
      )?.body,
    ).toMatchObject({ oldest: "200.000100", latest: "300.1" });
    await harness.close(context);
  });

  it("rejects configuration failures before admission", async () => {
    const { hub, harness, event } = await open({
      config: () => Promise.reject(new Error("config store unavailable")),
    });
    await hub.start();
    await expect(event(message({ text: "<@UBOT> start" }))).rejects.toThrow(
      "config store unavailable",
    );
    await expect(
      hub.conversationOf({ channel: "slack", address: "C1:200.000100" }),
    ).resolves.toBeUndefined();
    await harness.close(context);
  });

  it("rejects a manifest without required message subscriptions", async () => {
    const { hub, harness } = await open({
      appId: "A1",
      configToken: "xoxe-test",
      wire: {
        respond: (method, _body, fallback) =>
          method === "apps.manifest.export"
            ? {
                ok: true,
                manifest: {
                  settings: { event_subscriptions: { bot_events: [] } },
                  oauth_config: { scopes: { bot: [] } },
                },
              }
            : fallback,
      },
    });
    await expect(hub.start()).rejects.toThrow("lacks events");
    await harness.close(context);
  });
});

describe("slack block kit", () => {
  it("declares the format and preserves text-only posts", async () => {
    const { slack, calls, send } = await direct();
    expect(slack.formats).toEqual(["slack.block-kit"]);
    await send([{ type: "text", text: "Deployment completed." }]);
    expect(posts(calls)).toEqual([
      {
        channel: "D1",
        thread_ts: "200.000100",
        markdown_text: "Deployment completed.",
      },
    ]);
  });

  it("posts native blocks, fallback text, and thread arguments", async () => {
    const { calls, send } = await direct();
    await send([represented("Deployment completed.")]);
    expect(posts(calls)).toEqual([
      {
        channel: "D1",
        thread_ts: "200.000100",
        text: "Deployment completed.",
        blocks: [nativeBlock],
      },
    ]);
  });

  it("retains plain and represented parts in order", async () => {
    const { calls, send } = await direct();
    await send([
      represented("First."),
      { type: "text", text: "Second." },
      represented("Third."),
    ]);
    expect(posts(calls)).toEqual([
      {
        channel: "D1",
        thread_ts: "200.000100",
        text: "First.Second.Third.",
        blocks: [
          nativeBlock,
          {
            type: "section",
            text: { type: "mrkdwn", text: "Second." },
          },
          nativeBlock,
        ],
      },
    ]);
  });

  it("uses Markdown for unknown formats", async () => {
    const { calls, send } = await direct();
    await send([
      {
        type: "text",
        text: "Readable fallback.",
        representations: { "test.other": { blocks: [nativeBlock] } },
      },
      represented("Native part."),
    ]);
    expect(posts(calls)).toEqual([
      {
        channel: "D1",
        thread_ts: "200.000100",
        markdown_text: "Readable fallback.Native part.",
      },
    ]);
  });

  it("uses Markdown for a malformed representation", async () => {
    const { calls, send } = await direct();
    await send([
      {
        type: "text",
        text: "Readable fallback.",
        representations: { "slack.block-kit": { blocks: "invalid" } },
      },
    ]);
    expect(posts(calls)).toEqual([
      {
        channel: "D1",
        thread_ts: "200.000100",
        markdown_text: "Readable fallback.",
      },
    ]);
  });

  it("posts nothing for empty text with a representation", async () => {
    const { calls, send } = await direct();
    await send([represented("")]);
    expect(posts(calls)).toEqual([]);
    expect(
      calls.some(({ method }) => method === "agents.sessions.setStatus"),
    ).toBe(false);
  });

  it.each(["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"])(
    "posts Markdown after Slack rejects content with %s",
    async (error) => {
      const { calls, send } = await direct({ wire: { postErrors: [error] } });
      await send([represented("Deployment completed.")]);
      expect(posts(calls)).toEqual([
        {
          channel: "D1",
          thread_ts: "200.000100",
          text: "Deployment completed.",
          blocks: [nativeBlock],
        },
        {
          channel: "D1",
          thread_ts: "200.000100",
          markdown_text: "Deployment completed.",
        },
      ]);
    },
  );

  it.each([
    ["Slack error", { postErrors: ["rate_limited"] }, "failed: rate_limited"],
    ["transport error", { postStatus: 503 }, "answered 503"],
  ])("does not fall back after a %s", async (_, wire, error) => {
    const { calls, send } = await direct({ wire });
    await expect(send([represented("Deployment completed.")])).rejects.toThrow(
      error,
    );
    expect(posts(calls)).toEqual([
      {
        channel: "D1",
        thread_ts: "200.000100",
        text: "Deployment completed.",
        blocks: [nativeBlock],
      },
    ]);
  });

  it("keeps bare proactive posts top-level and uses only the inbound reply thread", async () => {
    const { calls, send } = await direct();
    await expect(
      send([{ type: "text", text: "Channel notice" }], "C1"),
    ).resolves.toBeUndefined();
    await send([{ type: "text", text: "Thread answer" }], "C1", {
      threadTs: "200.000100",
    });
    expect(posts(calls)).toEqual([
      { channel: "C1", markdown_text: "Channel notice" },
      {
        channel: "C1",
        markdown_text: "Thread answer",
        thread_ts: "200.000100",
      },
    ]);
  });

  it("uses the bare address reply context for naming without writing status from send", async () => {
    const { calls, send } = await direct({
      nameThread: async () => "Shared conversation",
    });
    const replyContext = {
      user: "U1",
      request: "Check this",
      threadTs: "200.000100",
    };
    await send([], "C1", replyContext);
    await send([{ type: "text", text: "Answer" }], "C1", replyContext);
    await until(() =>
      calls.some(({ method }) => method === "agents.sessions.rename"),
    );
    expect(
      calls.some(({ method }) => method === "agents.sessions.setStatus"),
    ).toBe(false);
    expect(
      calls.find(({ method }) => method === "agents.sessions.rename")?.body,
    ).toMatchObject({ thread_ts: "200.000100", title: "Shared conversation" });
  });

  it("creates a thread alias for a represented thread root", async () => {
    const { send } = await direct();
    await expect(
      send([represented("Deployment completed.")], "C1:cus_acme"),
    ).resolves.toEqual({
      addressData: { threadTs: "100.000100" },
      alias: "C1:100.000100",
    });
  });

  it("names represented replies without writing presentation from send", async () => {
    const { calls, send } = await direct({
      nameThread: async () => "Deployment checked",
    });
    const target = {
      address: "D1:200.000100",
      replyContext: { user: "U1", request: "Check deployment" },
    };
    await send(
      [represented("Deployment completed.")],
      target.address,
      target.replyContext,
    );
    await until(() =>
      calls.some(({ method }) => method === "agents.sessions.rename"),
    );

    expect(
      calls.some(
        ({ method }) =>
          method === "agents.sessions.setStatus" || method === "chat.update",
      ),
    ).toBe(false);
    expect(
      calls.find(({ method }) => method === "agents.sessions.rename")?.body,
    ).toEqual({
      channel_id: "D1",
      thread_ts: "200.000100",
      title: "Deployment checked",
    });
  });
});

describe("Slack emulator delivery", () => {
  it("closes the original Slack card after SQLite reopens without another event", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "slack-recovery-"));
    directories.push(cwd);
    const api = await startEmulator();
    const openFromDisk = async (options: OpenOptions = {}) => {
      const storage = await openNodeSqliteStorage(join(cwd, "session.sqlite"));
      return openHost(
        {
          transport: socketMode(api.bot.appToken),
          config: () => ({
            scope: "thread",
            trigger: "every_message",
            context: { maxMessages: 10, maxBytes: 2000, maxFiles: 0 },
            readTool: true,
          }),
          ...options,
        },
        api,
        storage,
      );
    };
    const stop = async ({
      hub,
      harness,
    }: Awaited<ReturnType<typeof openHost>>) => {
      await hub.stop();
      await harness.close(context);
    };
    try {
      const before = await openFromDisk({
        extensions: [holdTool],
        respond: ({ messages }) =>
          messages.some(({ role }) => role === "toolResult")
            ? fauxAssistantMessage("Reply before restart")
            : fauxAssistantMessage(fauxToolCall("hold", {}), {
                stopReason: "toolUse",
              }),
      });
      let threadTs: string;
      let planTs: string;
      try {
        await before.hub.start();
        const root = await api.post("Hello before restart");
        threadTs = root.ts;
        await expect
          .poll(() => api.thread(threadTs))
          .toEqual(
            expect.arrayContaining([
              expect.objectContaining({ text: "Working…" }),
            ]),
          );
        const thread = await api.thread(threadTs);
        const card = thread.find(({ text }) => text === "Working…");
        if (!card) throw new Error("No persisted Slack card");
        planTs = card.ts;
        await api.fault("chat.update");
        releaseHeld();
        await expect
          .poll(() =>
            before.reports.some((report) => report.kind === "adapter_error"),
          )
          .toBe(true);
      } finally {
        releaseHeld();
        await stop(before);
      }

      const interrupted = await api.thread(threadTs);
      expect(interrupted.find(({ ts }) => ts === planTs)).toMatchObject({
        text: "Working…",
      });
      const reopened = await openFromDisk();
      try {
        await reopened.hub.start();
        reopened.harness.resume();
        await expect
          .poll(() => api.thread(threadTs), { timeout: 5000 })
          .toEqual(
            expect.arrayContaining([
              expect.objectContaining({ ts: planTs, text: "Done: 1 step" }),
              expect.objectContaining({ text: "Reply before restart" }),
            ]),
          );
        const recovered = await api.thread(threadTs);
        expect(recovered.filter(({ ts }) => ts !== threadTs)).toHaveLength(2);
        await expect
          .poll(async () => {
            const { tasks } = await reopened.harness.inspect(context);
            return tasks.filter(
              ({ record }) =>
                record.kind === "channels.presentation" &&
                record.state.status !== "terminal",
            );
          })
          .toEqual([]);
      } finally {
        await stop(reopened);
      }
    } finally {
      await api.stop();
    }
  }, 10_000);

  it.each(["Socket Mode", "signed HTTP"])(
    "admits and replies over %s",
    async (mode) => {
      let receive: (request: Request) => Promise<Response>;
      const server = createServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const headers = Object.entries(req.headers).flatMap<[string, string]>(
            ([key, value]) =>
              value === undefined
                ? []
                : [[key, Array.isArray(value) ? value.join(", ") : value]],
          );
          const response = await receive(
            new Request("http://localhost/slack/events", {
              method: "POST",
              headers,
              body: Buffer.concat(chunks),
            }),
          );
          res.writeHead(response.status, Object.fromEntries(response.headers));
          const body = await response.text();
          res.end(body);
        } catch {
          res.writeHead(500).end();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (typeof address !== "object" || !address)
        throw new Error("No receiver address");
      let emulator: Awaited<ReturnType<typeof startEmulator>> | undefined;
      try {
        const api = await startEmulator(
          mode === "signed HTTP"
            ? {
                eventsUrl: `http://127.0.0.1:${address.port}/slack/events`,
                signingSecret: SECRET,
              }
            : undefined,
        );
        emulator = api;
        const { post, hub, harness } = await openHost(
          {
            transport:
              mode === "Socket Mode"
                ? socketMode(api.bot.appToken)
                : httpEvents(SECRET),
            config: () => ({
              scope: "thread",
              trigger: "every_message",
              context: { maxMessages: 10, maxBytes: 2000, maxFiles: 0 },
              readTool: true,
            }),
            extensions: [holdTool],
            respond: ({ messages }) =>
              messages.some((entry) => entry.role === "toolResult")
                ? fauxAssistantMessage("Reply from Channels")
                : fauxAssistantMessage(fauxToolCall("hold", {}), {
                    stopReason: "toolUse",
                  }),
          },
          api,
        );
        receive = post;
        try {
          await hub.start();
          const root = await api.post("Hello from Slack");
          await expect
            .poll(() => api.statuses())
            .toEqual([
              expect.objectContaining({
                status: "processing",
                thread_ts: root.ts,
              }),
            ]);
          await expect
            .poll(async () => {
              const thread = await api.thread(root.ts);
              return thread.some(({ text }) => text === "Working…");
            })
            .toBe(true);
          const working = await api.thread(root.ts);
          const plan = working.find(({ text }) => text === "Working…");
          expect(plan).toBeDefined();
          releaseHeld();
          await expect
            .poll(() => api.thread(root.ts))
            .toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  text: "Reply from Channels",
                  thread_ts: root.ts,
                }),
              ]),
            );
          await expect
            .poll(() => api.statuses())
            .toEqual([
              expect.objectContaining({
                status: "processing",
                thread_ts: root.ts,
              }),
              expect.objectContaining({ status: "active", thread_ts: root.ts }),
            ]);
          const completed = await api.thread(root.ts);
          expect(completed.find(({ ts }) => ts === plan?.ts)).toMatchObject({
            text: "Done: 1 step",
          });
          if (mode === "Socket Mode") {
            const deliveries = await api.deliveries();
            expect(deliveries).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ acked: true, name: "message" }),
              ]),
            );
          }
        } finally {
          releaseHeld();
          await hub.stop();
          await harness.close(context);
        }
      } finally {
        await emulator?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    10_000,
  );
});

describe("slack socket mode", () => {
  const socket = async ({
    hello,
    dropAfterMs,
    ...wire
  }: WireOptions & PeerOptions = {}) => {
    const { peer, url } = await socketPeer({ hello, dropAfterMs });
    const host = await open({
      transport: socketMode("xapp-test"),
      wire: { ...wire, socketUrl: url },
    });
    return { ...host, socket: peer };
  };

  it("is ready once Slack says hello, and stop closes the socket", async () => {
    const {
      hub,
      harness,
      calls,
      socket: server,
    } = await socket({
      hello: false,
    });
    let ready = false;
    const starting = hub.start().then(() => {
      ready = true;
    });
    await until(() => server.log.includes("connected"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ready).toBe(false);
    server.send({ type: "hello" });
    await starting;
    expect(calls.map(({ method, token }) => [method, token])).toEqual([
      ["auth.test", "Bearer xoxb-test"],
      ["apps.connections.open", "Bearer xapp-test"],
    ]);
    await hub.stop();
    await until(() => server.log.includes("closed"));
    expect(server.log).toEqual(["connected", "closed"]);
    await harness.close(context);
  });

  it("fails to start on a bad bot token or a refused connection", async () => {
    for (const method of ["auth.test", "apps.connections.open"]) {
      const { hub, harness } = await socket({ refuse: [method] });
      await expect(hub.start()).rejects.toThrow(
        `Slack ${method} failed: invalid_auth`,
      );
      await hub.stop();
      await harness.close(context);
    }
  });

  it("acks a delivery in flight at stop before it closes the socket", async () => {
    let release: () => void = () => undefined;
    const holdFiles = new Promise<void>((resolve) => {
      release = resolve;
    });
    const {
      hub,
      harness,
      calls,
      origin,
      socket: server,
    } = await socket({
      holdFiles,
    });
    await hub.start();
    server.send({
      type: "events_api",
      envelope_id: "E1",
      payload: {
        type: "event_callback",
        team_id: "T1",
        event: message({
          channel: "D1",
          channel_type: "im",
          subtype: "file_share",
          text: "see attached",
          files: [
            {
              id: "F1",
              name: "report.pdf",
              mimetype: "application/pdf",
              url_private: `${origin}/files/report.pdf`,
            },
          ],
        }),
      },
    });
    await until(() =>
      calls.some(({ method }) => method === "GET /files/report.pdf"),
    );
    const stopping = hub.stop();
    release();
    await stopping;
    await until(() => server.log.includes("closed"));
    expect(server.log).toEqual(["connected", "ack E1", "closed"]);
    await expect(
      hub.conversationOf({ channel: "slack", address: "D1:200.000100" }),
    ).resolves.toBeDefined();
    await harness.waitForIdle(context);
    await harness.close(context);
  });
});
