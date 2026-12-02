import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AssistantMessage,
  fauxAssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  defineExtension,
  defineTool,
  type EntryRecord,
  type Harness,
  type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { afterEach } from "vitest";

export const context = BACKGROUND_CONTEXT;
export const MODEL = { provider: "faux", modelId: "faux-1" };

export type Gate = { promise: Promise<void>; open(): void };

export function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

export function messageText(message: Message | undefined): string {
  if (message === undefined || message.role === "system") return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}

export type Responder = (
  lastText: string,
  last: Message | undefined,
) => AssistantMessage | Promise<AssistantMessage>;

export const echo: Responder = (text, last) =>
  fauxAssistantMessage(
    last?.role === "toolResult" ? `tool said ${text}` : `echo ${text}`,
  );

export function textOf(
  entry: { model?: readonly Message[] } | undefined,
): string {
  return messageText(entry?.model?.[0]);
}

export const holdTool = (held: { gate?: Gate }) =>
  defineExtension({
    name: "test-work",
    tools: [
      defineTool({
        name: "work",
        description: "Work for a while",
        parameters: obj({}),
        execute: async () => {
          await held.gate?.promise;
          return { output: [{ type: "text", text: "worked" }] };
        },
      }),
    ],
  });

const directories = new Set<string>();

afterEach(async () => {
  for (const directory of directories)
    await rm(directory, { recursive: true, force: true });
  directories.clear();
});

export async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-durable-channels-"));
  directories.add(directory);
  return directory;
}

export async function sqliteStorage(): Promise<() => Promise<Storage>> {
  const directory = await mkdtemp(join(tmpdir(), "pi-durable-channels-"));
  directories.add(directory);
  return () => openNodeSqliteStorage(join(directory, "session.sqlite"));
}

export function killable(inner: Storage): { storage: Storage; kill(): void } {
  let dead = false;
  const storage = new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        dead ? new Promise(() => {}) : value.apply(target, args);
    },
  });
  return {
    storage,
    kill: () => {
      dead = true;
    },
  };
}

export async function eventually(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    const done = await check();
    if (done) return;
    if (Date.now() - start > timeoutMs)
      throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function conversationOf(
  harness: Harness,
  id: ConversationId,
): Promise<Conversation> {
  const conversation = await harness.conversation(id, context);
  if (conversation === undefined) throw new Error(`no conversation ${id}`);
  return conversation;
}

export async function entriesOf(
  conversation: Conversation,
): Promise<readonly EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    100,
    undefined,
    context,
  );
  return page.items;
}

export async function userTexts(conversation: Conversation): Promise<string[]> {
  const view = await conversation.context(context);
  return view.messages
    .filter((message) => message.role === "user")
    .map((message) => textOf({ model: [message] }));
}
