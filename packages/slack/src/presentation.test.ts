import type {
  PresentationContext,
  PresentationItem,
} from "@aliou/pi-durable-channels";
import { expect, it } from "vitest";
import { SlackApiError, type SlackCall } from "./api";
import { createNaming } from "./naming";
import { slackPresentation } from "./presentation";

const target = { channel: "slack", address: "C1:100.1" };

function item(
  id: number,
  outcome: PresentationItem["outcome"],
  hasReply = false,
): PresentationItem {
  return {
    submissionId: id as PresentationItem["submissionId"],
    reply: { address: target.address, idempotencyKey: `reply:${id}` },
    outcome,
    hasReply,
    progress:
      outcome === "pending"
        ? [{ type: "tool_started", id: "step", name: "work", args: {} }]
        : [],
  };
}

function recording() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const errors: unknown[] = [];
  const control: { respond?: SlackCall } = {};
  const api: SlackCall = async (method, body) => {
    calls.push({ method, body });
    return control.respond?.(method, body) ?? { ts: `200.${calls.length}` };
  };
  let state: PresentationContext["state"] = null;
  const ctx = () => ({
    state: structuredClone(state),
    signal: new AbortController().signal,
    saveState: async (value: PresentationContext["state"]) => {
      state = structuredClone(value);
    },
  });
  const open = () => {
    const report = () => (error: unknown) => {
      errors.push(error);
    };
    const adapter = slackPresentation(
      api,
      createNaming(api, undefined, report),
      report,
    );
    return {
      target: adapter.target,
      apply: (busy: boolean, ...items: PresentationItem[]) =>
        adapter.apply({ key: target.address, target, items, busy }, ctx()),
    };
  };
  return { calls, control, errors, open };
}

it("uses the Slack thread rather than the Channels address as its key", () => {
  const { open } = recording();
  const key = open().target;
  expect(key(target)).toBe(
    key({ ...target, address: "C1", replyContext: { threadTs: "100.1" } }),
  );
  expect(key(target)).not.toBe(key({ ...target, address: "C1:100.2" }));
  expect(key({ ...target, address: "C1" })).toBeUndefined();
});

it("closes a recovered plan by timestamp without clearing a newer run's status", async () => {
  const { calls, open, control } = recording();
  const first = open();
  await first.apply(true, item(1, "pending"));
  control.respond = async (method) => {
    if (method === "chat.update")
      throw new SlackApiError(method, "ratelimited");
    return { ts: "200.9" };
  };
  const second = open();
  await expect(
    second.apply(true, item(1, "failed"), item(2, "pending")),
  ).rejects.toThrow("ratelimited");
  control.respond = undefined;
  await second.apply(true, item(1, "failed"), item(2, "pending"));
  expect(
    calls.filter(({ method }) => method === "chat.update").at(-1)?.body,
  ).toMatchObject({ ts: "200.2", text: "Failed after 1 step" });
  expect(
    calls
      .filter(({ method }) => method === "agents.sessions.setStatus")
      .map(({ body }) => body.status),
  ).toEqual(["processing"]);
  await second.apply(false, item(2, "completed", true));
  expect(
    calls
      .filter(({ method }) => method === "agents.sessions.setStatus")
      .map(({ body }) => body.status),
  ).toEqual(["processing", "active"]);
  expect(calls.at(-1)?.body).toMatchObject({ text: "Done: 1 step" });
});

it("deletes an empty reply's card and accepts a deletion already applied", async () => {
  const { calls, open, control } = recording();
  await open().apply(true, item(1, "pending"));
  control.respond = async (method) => {
    if (method === "chat.delete")
      throw new SlackApiError(method, "message_not_found");
    return {};
  };
  const reopened = open();
  await reopened.apply(false, item(1, "completed"));
  await reopened.apply(false, item(1, "completed"));
  expect(calls.filter(({ method }) => method === "chat.delete")).toMatchObject([
    { body: { ts: "200.2" } },
  ]);
  expect(
    calls
      .filter(({ method }) => method === "agents.sessions.setStatus")
      .map(({ body }) => body.status),
  ).toEqual(["processing", "active"]);
});

it("does not repeat an ambiguous card creation after reopening", async () => {
  const { calls, control, errors, open } = recording();
  control.respond = async (method) => {
    if (method === "chat.postMessage")
      throw new Error("disconnected after write");
    return {};
  };
  await open().apply(true, item(1, "pending"));
  const reopened = open();
  await reopened.apply(true, item(1, "pending"));
  await reopened.apply(false, item(1, "failed"));
  expect(errors).toHaveLength(1);
  expect(calls.map(({ method, body }) => [method, body.status])).toEqual([
    ["agents.sessions.setStatus", "processing"],
    ["chat.postMessage", undefined],
    ["agents.sessions.setStatus", "suspended"],
  ]);
});
