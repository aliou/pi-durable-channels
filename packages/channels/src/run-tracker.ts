import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Conversation,
  EntryId,
  Harness,
  LiveRun,
  LiveState,
  SubmissionId,
} from "@earendil-works/pi-durable";
import { ChannelMessage } from "./doc";
import { latestMessageIds, replyKey, runEntries } from "./hook";
import type { Reporter } from "./report";
import { eventsOf } from "./run-events";
import type { AdapterLookup } from "./send";
import type { ChannelAdapter, ChannelEvent, ReplyTarget } from "./types";

const context = BACKGROUND_CONTEXT;

export type ProgressObserver = (
  channel: string,
  key: string,
  event: ChannelEvent,
) => void;

type Recipient = {
  channel: string;
  adapter: ChannelAdapter;
  target: ReplyTarget;
};

type Run = {
  first: EntryId;
  submissionId?: SubmissionId;
  inputs: string;
  recipients: Recipient[];
  cursor?: EntryId;
};

async function notify(
  recipients: readonly Recipient[],
  event: ChannelEvent,
  report: Reporter,
  progress: ProgressObserver | undefined,
): Promise<void> {
  for (const { channel, adapter, target } of recipients) {
    if (adapter.presentation?.target({ channel, ...target }) !== undefined) {
      progress?.(channel, target.idempotencyKey, event);
      continue;
    }
    await Promise.resolve()
      .then(() => adapter.events?.(target, event))
      .catch((error: unknown) =>
        report({
          kind: "adapter_error",
          channel,
          address: target.address,
          error,
        }),
      );
  }
}

async function outcomeOf(
  harness: Harness,
  live: LiveState,
  run: Run,
): Promise<ChannelEvent> {
  const failure = live.runFailure;
  let reason: string | undefined =
    failure?.first === run.first ? failure.reason : undefined;
  const { submissionId } = run;
  if (reason === undefined && submissionId !== undefined) {
    const submission = await harness.commit(
      (tx) => tx.submission(submissionId),
      context,
    );
    if (submission?.status === "unanswered") reason = submission.reason;
  }
  if (reason === undefined) return { type: "run_ended", outcome: "completed" };
  const aborted = reason === "aborted" || reason === "reset";
  return { type: "run_ended", outcome: aborted ? "aborted" : "failed" };
}

async function recipientsOf(
  conversation: Conversation,
  first: EntryId,
  adapterFor: AdapterLookup,
): Promise<Recipient[]> {
  const entries = await runEntries(conversation, { first }, context);
  const messages = entries.filter(ChannelMessage.is);
  const latest = latestMessageIds(messages);
  return messages.flatMap(({ id, data }) => {
    if (!latest.has(id)) return [];
    const adapter = adapterFor(data.channel);
    if (
      adapter === undefined ||
      (adapter.events === undefined && adapter.presentation === undefined)
    )
      return [];
    const { channel, author: _author, ...target } = data;
    const idempotencyKey = replyKey(id);
    return [{ channel, adapter, target: { ...target, idempotencyKey } }];
  });
}

export function runTracker(
  harness: Harness,
  conversation: Conversation,
  adapterFor: AdapterLookup,
  report: Reporter,
  progress?: ProgressObserver,
) {
  let run: Run | undefined;

  async function admit(current: Run, live: LiveRun): Promise<void> {
    const inputs = live.inputs.join(",");
    if (inputs === "" || inputs === current.inputs) return;
    current.inputs = inputs;
    current.submissionId ??= live.inputs[0];
    const known = new Set(
      current.recipients.map(({ target }) => target.idempotencyKey),
    );
    current.recipients = await recipientsOf(
      conversation,
      current.first,
      adapterFor,
    );
    const added = current.recipients.filter(
      ({ target }) => !known.has(target.idempotencyKey),
    );
    await notify(added, { type: "run_started" }, report, progress);
  }

  async function freshEntries(current: Run) {
    const previous = current.cursor;
    const first = previous ?? current.first;
    const entries = await runEntries(conversation, { first }, context);
    current.cursor = entries.at(-1)?.id ?? previous;
    if (previous === undefined) return entries;
    return entries.filter(({ id }) => id > previous);
  }

  async function activity(current: Run): Promise<void> {
    const entries = await freshEntries(current);
    for (const event of eventsOf(entries))
      await notify(current.recipients, event, report, progress);
  }

  async function end(live: LiveState): Promise<void> {
    if (run === undefined) return;
    const ended = run;
    run = undefined;
    await activity(ended);
    if (ended.recipients.length === 0) return;
    const event = await outcomeOf(harness, live, ended);
    await notify(ended.recipients, event, report, progress);
  }

  return async (live: LiveState): Promise<void> => {
    const first = live.run?.first;
    if (run !== undefined && run.first !== first) await end(live);
    if (live.run === undefined || first === undefined) return;
    run ??= { first, inputs: "", recipients: [] };
    await admit(run, live.run);
    await activity(run);
  };
}
