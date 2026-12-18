import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  defineDoc,
  defineTask,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { replyKey } from "./hook";
import type { Reporter } from "./report";
import { findSend, sendOutcome } from "./status";
import type {
  ChannelEvent,
  ChannelPresentation,
  PresentationItem,
  PresentationTarget,
} from "./types";

type Destination = {
  worker: TaskId<null>;
  submissions: Record<string, PresentationTarget>;
  state: JsonValue;
};

const PresentationDoc = defineDoc<{
  owner: ConversationId | null;
  destinations: Record<string, Destination>;
}>({
  kind: "channels.presentation",
  version: 1,
  scope: "session",
  initial: () => ({ owner: null, destinations: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

type Input = { channel: string; key: string };
type Checkpoint = { phase: "reconcile"; delay: number; failures: number };
type Delivery = { item: PresentationItem; target: PresentationTarget };

function keyOf(input: Input): string {
  return JSON.stringify([input.channel, input.key]);
}

async function readItem(
  tx: Tx,
  submissionId: SubmissionId,
  target: PresentationTarget,
): Promise<PresentationItem | "queued" | undefined> {
  const record = await tx.submission(submissionId);
  if (record === undefined) return undefined;
  if (record.status === "queued") return "queued";
  if (record.entry === undefined) return undefined;
  const { address, addressData, replyContext } = target;
  const reply = {
    address,
    ...(addressData === undefined ? {} : { addressData }),
    ...(replyContext === undefined ? {} : { replyContext }),
    idempotencyKey: replyKey(record.entry),
  };
  const item: PresentationItem = {
    submissionId,
    reply,
    progress: [],
    hasReply: false,
    outcome: "pending",
  };
  if (record.status === "unanswered") {
    item.outcome =
      record.reason === "aborted" || record.reason === "reset"
        ? "aborted"
        : "failed";
  }
  if (record.status === "done") {
    const send = await findSend(
      tx,
      record.conversationId,
      reply.idempotencyKey,
    );
    if (send !== undefined) {
      const { state } = sendOutcome(send);
      if (state === "done") {
        item.outcome = "completed";
        item.hasReply = send.input.parts.some(
          (part) => part.text.trim() !== "",
        );
      }
      if (state === "failed") item.outcome = "failed";
      if (state === "aborted") item.outcome = "aborted";
    }
  }
  return item;
}

export function createPresentation(report: Reporter) {
  const adapters = new Map<
    string,
    { adapter: ChannelPresentation; controller: AbortController }
  >();
  const inFlight = new Map<Promise<void>, string>();
  const progress = new Map<string, Map<string, ChannelEvent>>();
  const last = new Map<string, { signature: string; signal: AbortSignal }>();
  const initial: Checkpoint = { phase: "reconcile", delay: 250, failures: 0 };

  const worker = defineTask<Input, Checkpoint, null>({
    name: "channels.presentation",
    version: 1,
    initial: () => initial,
    phases: {
      reconcile: async (task, runtime, context) => {
        const { channel, key } = task.input;
        const id = keyOf(task.input);
        const checkpoint = task.state.checkpoint;
        const deliveries: Delivery[] = [];
        const retired = new Set<string>();
        let state: JsonValue = null;

        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PresentationDoc);
          const destination = doc.destinations[id];
          if (destination?.worker !== runtime.taskId) return;
          state = copyJson(destination.state);
          for (const [submissionId, target] of Object.entries(
            destination.submissions,
          )) {
            const routing = copyJson(target) as PresentationTarget;
            const item = await readItem(
              tx,
              Number(submissionId) as SubmissionId,
              routing,
            );
            if (item === undefined) retired.add(submissionId);
            else if (item !== "queued")
              deliveries.push({
                item,
                target: routing,
              });
          }
          return undefined;
        }, context);

        const items = deliveries.map(({ item }) => ({
          ...item,
          progress: [
            ...(progress
              .get(keyOf({ channel, key: item.reply?.idempotencyKey ?? "" }))
              ?.values() ?? []),
          ],
        }));
        const target = deliveries.at(-1)?.target;
        const update =
          target === undefined
            ? undefined
            : {
                key,
                target,
                items,
                busy: items.some(({ outcome }) => outcome === "pending"),
              };
        const signature = JSON.stringify(update);
        let failures = 0;
        const previous = last.get(id);
        const changed =
          update !== undefined &&
          (previous?.signature !== signature || previous.signal.aborted);
        if (changed) {
          const registered = adapters.get(channel);
          if (registered === undefined) failures = checkpoint.failures + 1;
          else {
            const { adapter, controller } = registered;
            const signal = AbortSignal.any([runtime.signal, controller.signal]);
            const pending = Promise.resolve().then(() =>
              adapter.apply(update, {
                state,
                signal,
                saveState: async (value) => {
                  await runtime.commit(async (tx) => {
                    const doc = await tx.doc(PresentationDoc);
                    const destination = doc.destinations[id];
                    if (destination?.worker === runtime.taskId)
                      destination.state = copyJson(value);
                    return undefined;
                  }, context);
                },
              }),
            );
            inFlight.set(pending, channel);
            try {
              await pending;
              last.set(id, { signature, signal: controller.signal });
            } catch (error) {
              report({
                kind: "adapter_error",
                channel,
                address: update.target.address,
                error,
              });
              failures = checkpoint.failures + 1;
            } finally {
              inFlight.delete(pending);
            }
          }
        }

        if (failures === 0) {
          for (const item of items) {
            if (item.outcome === "pending") continue;
            retired.add(String(item.submissionId));
            if (item.reply !== undefined)
              progress.delete(
                keyOf({ channel, key: item.reply.idempotencyKey }),
              );
          }
        }
        const delay = changed ? 250 : Math.min(checkpoint.delay * 2, 2000);
        const wait =
          failures === 0 ? delay : Math.min(60_000, 1000 * 2 ** (failures - 1));
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PresentationDoc);
          const destination = doc.destinations[id];
          if (destination?.worker === runtime.taskId) {
            for (const submissionId of retired)
              delete destination.submissions[submissionId];
            if (Object.keys(destination.submissions).length > 0)
              return {
                status: "sleeping",
                until: runtime.now() + wait,
                checkpoint: { phase: "reconcile", delay, failures },
              };
            delete doc.destinations[id];
          }
          last.delete(id);
          return {
            status: "terminal",
            outcome: { status: "completed", result: null },
          };
        }, context);
      },
    },
    abort: (task, runtime, context) =>
      runtime.commit(async (tx) => {
        const doc = await tx.doc(PresentationDoc);
        const id = keyOf(task.input);
        if (doc.destinations[id]?.worker === runtime.taskId)
          delete doc.destinations[id];
        last.delete(id);
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context),
  });

  return {
    worker,
    async enroll(
      tx: Tx,
      submissionId: SubmissionId,
      target: PresentationTarget,
      key: string,
    ) {
      const input = { channel: target.channel, key };
      const id = keyOf(input);
      const doc = await tx.doc(PresentationDoc);
      if (doc.destinations[id] === undefined) {
        if (doc.owner === null) {
          const owner = await tx.createConversation({
            ownership: { kind: "ownerless" },
          });
          doc.owner = owner.id;
        }
        const taskId = await tx.createTask(worker, input, {
          conversationId: doc.owner,
          ownership: { kind: "conversation" },
          background: true,
        });
        doc.destinations[id] = { worker: taskId, submissions: {}, state: null };
      }
      doc.destinations[id].submissions[submissionId] = target;
    },
    observe(channel: string, key: string, event: ChannelEvent) {
      if (!adapters.has(channel)) return;
      if (event.type === "run_started" || event.type === "run_ended") return;
      const id = keyOf({ channel, key });
      const events = progress.get(id) ?? new Map<string, ChannelEvent>();
      events.set(JSON.stringify([event.type, event.id]), event);
      progress.delete(id);
      progress.set(id, events);
      if (progress.size > 256) {
        const oldest = progress.keys().next().value;
        if (oldest !== undefined) progress.delete(oldest);
      }
    },
    add(channel: string, adapter: ChannelPresentation | undefined) {
      if (adapter !== undefined)
        adapters.set(channel, { adapter, controller: new AbortController() });
    },
    async stop(channel?: string) {
      for (const [name, { controller }] of adapters) {
        if (channel !== undefined && channel !== name) continue;
        adapters.delete(name);
        controller.abort();
      }
      await Promise.allSettled(
        [...inFlight]
          .filter(([, name]) => channel === undefined || name === channel)
          .map(([call]) => call),
      );
      if (channel === undefined) {
        last.clear();
        progress.clear();
      }
    },
  };
}

export type Presentation = ReturnType<typeof createPresentation>;
