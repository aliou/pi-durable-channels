import { createHmac } from "node:crypto";
import type { ChannelAdapter } from "@aliou/pi-durable-channels";

export const SECRET = "slack-signing-secret";

export function signed(
  body: unknown,
  options: { secret?: string; at?: number } = {},
): Request {
  const raw = JSON.stringify(body);
  const timestamp = Math.floor((options.at ?? Date.now()) / 1000);
  const digest = createHmac("sha256", options.secret ?? SECRET)
    .update(`v0:${timestamp}:${raw}`)
    .digest("hex");
  return new Request("http://host/slack/events", {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": `v0=${digest}`,
    },
    body: raw,
  });
}

export const message = (fields: Record<string, unknown>) => ({
  type: "message",
  channel: "C1",
  user: "U1",
  ts: "200.000100",
  text: "hello",
  ...fields,
});

export function served(
  adapter: ChannelAdapter,
): (request: Request) => Promise<Response> {
  if (adapter.fetch === undefined) throw new Error("The adapter has no fetch");
  return adapter.fetch;
}

export async function until(check: () => boolean): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 5000) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
