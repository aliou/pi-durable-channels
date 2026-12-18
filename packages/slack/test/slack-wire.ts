import { afterEach, vi } from "vitest";

export type Call = {
  method: string;
  token: string;
  body: Record<string, unknown>;
};

export type WireOptions = {
  refuse?: string[];
  postErrors?: string[];
  postStatus?: number;
  holdFiles?: Promise<void>;
  socketUrl?: string;
  respond?(
    method: string,
    body: Record<string, unknown>,
    defaultResponse: Record<string, unknown>,
  ): Record<string, unknown>;
};

const origin = "http://slack.test";

afterEach(() => vi.unstubAllGlobals());

export function slackWire(
  files: Record<string, string> = {},
  options: WireOptions = {},
) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  let next = 100;
  const responses: Record<
    string,
    (body: Record<string, unknown>) => Record<string, unknown>
  > = {
    "auth.test": () => ({
      ok: true,
      user_id: "UBOT",
      team_id: "T1",
      team: "Acme",
    }),
    "conversations.info": ({ channel }) => {
      const im = String(channel).startsWith("D");
      return {
        ok: true,
        channel: {
          id: channel,
          ...(im ? {} : { name: "general" }),
          is_channel: !im,
          is_im: im,
        },
      };
    },
    "conversations.history": () => ({
      ok: true,
      messages: [],
      has_more: false,
    }),
    "conversations.replies": () => ({
      ok: true,
      messages: [],
      has_more: false,
    }),
    "chat.postMessage": () => ({ ok: true, ts: `${next++}.000100` }),
    "chat.update": ({ ts }) => ({ ok: true, ts }),
    "agents.sessions.setStatus": ({ status }) => ({
      ok: true,
      agent_status: status,
    }),
    "agents.sessions.rename": () => ({ ok: true }),
    ...(options.socketUrl
      ? {
          "apps.connections.open": () => ({ ok: true, url: options.socketUrl }),
        }
      : {}),
  };
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== origin) return original(input, init);
      const token = request.headers.get("authorization") ?? "";
      if (request.method === "GET" && Object.hasOwn(files, url.pathname)) {
        calls.push({ method: `GET ${url.pathname}`, token, body: {} });
        await options.holdFiles;
        return new Response(files[url.pathname]);
      }
      if (request.method !== "POST" || !url.pathname.startsWith("/api/")) {
        throw new Error(
          `Unexpected Slack test request: ${request.method} ${url.pathname}`,
        );
      }
      const method = url.pathname.slice("/api/".length);
      const payload = await request.json();
      const body = payload as Record<string, unknown>;
      calls.push({ method, token, body });
      if (method === "chat.postMessage" && options.postStatus !== undefined) {
        return new Response(null, { status: options.postStatus });
      }
      const postError =
        method === "chat.postMessage" ? options.postErrors?.shift() : undefined;
      const failure =
        postError ??
        (options.refuse?.includes(method) ? "invalid_auth" : undefined);
      const defaultResponse = failure
        ? { ok: false, error: failure }
        : (responses[method]?.(body) ?? {
            ok: false,
            error: "unhandled_test_method",
          });
      const response = failure
        ? defaultResponse
        : (options.respond?.(method, body, defaultResponse) ?? defaultResponse);
      return Response.json(response, {
        headers: { "x-oauth-scopes": "chat:write,channels:history" },
      });
    },
  );
  return { origin, apiUrl: `${origin}/api`, calls };
}
