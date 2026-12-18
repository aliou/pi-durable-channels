import { type ChannelReport, createChannels } from "@aliou/pi-durable-channels";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Message,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  type Call,
  fakeGitHub,
  payloads,
  type Route,
  served,
  webhook,
} from "../test/fake-github";
import { personalToken } from "./auth";
import { githubChannel } from "./github";

const MODEL = { provider: "faux", modelId: "faux-1" };

function userTexts(messages: readonly Message[]): string[] {
  return messages.flatMap((each) => {
    if (each.role !== "user") return [];
    if (typeof each.content === "string") return [each.content];
    return each.content.flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
  });
}

async function open(
  routes: Parameters<typeof fakeGitHub>[0] = {},
  beforeAnswer?: (index: number) => Promise<void>,
) {
  const api = await fakeGitHub(routes);
  const github = githubChannel({
    auth: personalToken("ghp-test", api.apiUrl),
    webhookSecret: "github-webhook-secret",
    apiUrl: api.apiUrl,
  });
  const reports: ChannelReport[] = [];
  const channels = createChannels({
    onReport: (report) => {
      reports.push(report);
    },
    channels: {
      github: {
        adapter: github,
        conversation: (message) =>
          message.event === "issues.opened"
            ? { agent: { model: MODEL, instructions: "triage" } }
            : undefined,
      },
    },
  });
  const seen: string[][] = [];
  const faux = fauxProvider();
  faux.setResponses(
    Array.from(
      { length: 10 },
      () => async (transcript: { messages: readonly Message[] }) => {
        const index = seen.length;
        const texts = userTexts(transcript.messages);
        seen.push(texts);
        if (beforeAnswer !== undefined) await beforeAnswer(index);
        return fauxAssistantMessage(`answer ${index + 1}`);
      },
    ),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(channels.extension);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry },
    context,
  );
  const hub = channels.hub(harness);
  return { github: served(github), hub, harness, seen, reports, ...api };
}

async function until(check: () => boolean): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 5000) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const comments = (calls: Call[]) =>
  calls
    .filter(
      ({ method, path }) => method === "POST" && path.endsWith("/comments"),
    )
    .map(({ path, body }) => ({ path, body }));

describe("github channel end to end", () => {
  it("answers 503 before start and 401 for a bad signature", async () => {
    const { github, hub, harness } = await open();
    const early = await github(webhook("ping", {}));
    expect(early.status).toBe(503);
    await hub.start();
    const forged = await github(webhook("ping", {}, { secret: "other" }));
    expect(forged.status).toBe(401);
    await harness.close(context);
  });

  it("reports the events it skips", async () => {
    const { github, hub, harness, reports } = await open();
    await hub.start();
    await github(webhook("ping", {}, { delivery: "d0" }));
    const bot = payloads.comment(3, "deployed");
    bot.comment.user.type = "Bot";
    await github(webhook("issue_comment", bot, { delivery: "d1" }));
    expect(reports).toEqual([
      { kind: "skipped", channel: "github", detail: "ping d0" },
      { kind: "skipped", channel: "github", detail: "issue_comment d1" },
    ]);
    await harness.close(context);
  });

  it("triages a new issue, follows its comments, and ignores unbound pull requests", async () => {
    const { github, hub, harness, calls, seen } = await open();
    await hub.start();
    expect(calls[0]).toMatchObject({
      method: "GET",
      path: "/user",
      token: "Bearer ghp-test",
    });

    const opened = webhook("issues", payloads.issueOpened(3), {
      delivery: "d1",
    });
    const redelivered = webhook("issues", payloads.issueOpened(3), {
      delivery: "d1",
    });
    const unbound = webhook("issue_comment", payloads.comment(9, "hi"));
    const statuses: number[] = [];
    for (const request of [opened, redelivered, unbound]) {
      const response = await github(request);
      statuses.push(response.status);
    }
    expect(statuses).toEqual([202, 202, 202]);
    await harness.waitForIdle(context);

    await github(webhook("issue_comment", payloads.comment(3, "still broken")));
    await harness.waitForIdle(context);

    expect(comments(calls)).toEqual([
      { path: "/repos/acme/app/issues/3/comments", body: { body: "answer 1" } },
      { path: "/repos/acme/app/issues/3/comments", body: { body: "answer 2" } },
    ]);
    expect(seen.at(-1)?.at(-1)).toBe(
      "@ana commented on pull request #3:\nstill broken\nhttps://github.com/acme/app/pull/3#c",
    );
    await harness.close(context);
  });

  it("runs a review once with its line comments, whatever order GitHub delivers them in", async () => {
    const { github, hub, harness, calls, seen } = await open({
      "GET /repos/acme/app/pulls/5/comments": () => ({
        status: 200,
        body: [
          {
            pull_request_review_id: 905,
            path: "README.md",
            line: null,
            original_line: 3,
            body: "typo",
          },
          {
            pull_request_review_id: 905,
            path: "src/save.ts",
            line: 12,
            body: "rename",
          },
          {
            pull_request_review_id: 1,
            path: "README.md",
            line: 9,
            body: "from an older review",
          },
        ],
      }),
    });
    await hub.start();
    await github(webhook("issues", payloads.issueOpened(5)));
    await harness.waitForIdle(context);
    await github(
      webhook(
        "pull_request_review",
        payloads.review(5, "CHANGES_REQUESTED", "see notes"),
      ),
    );
    await github(
      webhook(
        "pull_request_review_comment",
        payloads.reviewComment(5, "rename"),
      ),
    );
    await harness.waitForIdle(context);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.at(-1)).toBe(
      "@ana reviewed pull request #5: changes requested\nsee notes\nhttps://github.com/acme/app/pull/5#v\nsrc/save.ts:12: rename\nREADME.md:3: typo",
    );
    expect(comments(calls)).toHaveLength(2);
    await harness.close(context);
  });

  it("marks the issue or comment that started a run with eyes until the run ends", async () => {
    const issue = "/repos/acme/app/issues/3/reactions";
    const comment = "/repos/acme/app/issues/comments/503/reactions";
    const reaction =
      (path: string, id: number): Route =>
      (_body, seen) => ({
        status:
          seen.filter((call) => call.path === path).length > 1 ? 200 : 201,
        body: { id, content: "eyes" },
      });
    const requested = (method: string, path: string): boolean =>
      calls.some((call) => call.method === method && call.path === path);
    const { github, hub, harness, calls } = await open(
      {
        [`POST ${issue}`]: reaction(issue, 41),
        [`DELETE ${issue}/41`]: () => ({ status: 204 }),
        [`POST ${comment}`]: reaction(comment, 42),
        [`DELETE ${comment}/42`]: () => ({ status: 204 }),
      },
      (index) => until(() => requested("POST", index === 0 ? issue : comment)),
    );
    await hub.start();
    await github(webhook("issues", payloads.issueOpened(3)));
    await until(() => requested("DELETE", `${issue}/41`));
    await github(webhook("issue_comment", payloads.comment(3, "still broken")));
    await until(() => requested("DELETE", `${comment}/42`));

    const writes = calls
      .filter(({ method }) => method !== "GET")
      .map(({ method, path, body }) => [method, path, body]);
    const eyes = { content: "eyes" };
    const answer = (n: number) => [
      "POST",
      "/repos/acme/app/issues/3/comments",
      { body: `answer ${n}` },
    ];
    expect(writes).toEqual([
      ["POST", issue, eyes],
      answer(1),
      ["POST", issue, eyes],
      ["DELETE", `${issue}/41`, undefined],
      ["POST", comment, eyes],
      answer(2),
      ["POST", comment, eyes],
      ["DELETE", `${comment}/42`, undefined],
    ]);
    await harness.close(context);
  });
});
