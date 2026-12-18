import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

type Message = Record<string, unknown> & { ts: string };

export async function startEmulator(http?: {
  eventsUrl: string;
  signingSecret: string;
}) {
  const child = spawn(
    "bun",
    [
      fileURLToPath(new URL("./emulator-sidecar.mjs", import.meta.url)),
      JSON.stringify(http ?? {}),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  const readline = createInterface({ input: child.stdout });
  async function next() {
    const [line] = await Promise.race([
      once(readline, "line", { signal: AbortSignal.timeout(4_000) }),
      closed.then(() => {
        throw new Error("Slack emulator exited before responding");
      }),
    ]);
    return JSON.parse(line);
  }
  async function stop() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 1_000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }
  const starting = next();
  try {
    const ready: {
      apiUrl: string;
      bot: { token: string; appToken: string };
      channel: string;
    } = await Promise.race([
      starting,
      once(child, "error").then(([error]) => {
        throw error;
      }),
    ]);
    async function call<T>(action: string, arg?: string): Promise<T> {
      const response = next();
      child.stdin.write(`${JSON.stringify({ action, arg })}\n`);
      const { error, value } = await response;
      if (error) throw new Error(error);
      return value;
    }
    return {
      ...ready,
      stop,
      post: (text: string) => call<Message>("post", text),
      thread: (ts: string) => call<Message[]>("thread", ts),
      fault: (method: string) => call<void>("fault", method),
      deliveries: () => call<{ acked: boolean }[]>("deliveries"),
      statuses: () => call<{ status: string; thread_ts: string }[]>("statuses"),
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
