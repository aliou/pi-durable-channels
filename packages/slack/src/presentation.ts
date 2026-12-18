import type {
  ChannelPresentation,
  PresentationContext,
  PresentationItem,
} from "@aliou/pi-durable-channels";
import {
  arr,
  bool,
  compile,
  equal,
  lit,
  num,
  obj,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import { SlackApiError, type SlackCall } from "./api";
import type { Naming } from "./naming";
import { planContent, planSteps } from "./plan";
import { setSessionStatus } from "./session";
import { type Thread, threadOf } from "./target";

const Posted = compile(obj({ ts: str() }, { open: true }));
const Requester = compile(
  obj({ user: str(), request: opt(str()) }, { open: true }),
);
const Card = obj({
  key: str(),
  ts: opt(str()),
  steps: arr(
    obj({
      id: str(),
      title: str(),
      status: union([lit("in_progress"), lit("complete"), lit("error")]),
      details: opt(str()),
      narration: opt(bool()),
    }),
  ),
});
const State = obj({
  status: opt(union([lit("processing"), lit("active"), lit("suspended")])),
  settled: opt(obj({ id: num(), failed: bool() })),
  cards: arr(Card),
});
const ReadState = compile(State);
type State = Static<typeof State>;
type Card = Static<typeof Card>;

type Cards = {
  call: SlackCall;
  thread: Thread;
  state: State;
  save: PresentationContext["saveState"];
  reportError(error: unknown): void;
};

async function setCard(ctx: Cards, key: string, value?: Card) {
  ctx.state.cards = ctx.state.cards.filter((card) => card.key !== key);
  if (value !== undefined) ctx.state.cards.push(value);
  await ctx.save(ctx.state);
}

async function createCard(ctx: Cards, card: Card) {
  const { call, thread } = ctx;
  await setCard(ctx, card.key, card);
  let posted: Record<string, unknown>;
  try {
    posted = await call("chat.postMessage", {
      channel: thread.channel,
      thread_ts: thread.threadTs,
      ...planContent(card.steps),
    });
    if (!Posted.check(posted))
      throw new Error("Slack did not return a plan timestamp");
  } catch (error) {
    if (
      error instanceof SlackApiError &&
      !["internal_error", "fatal_error", "unknown"].includes(error.code)
    ) {
      await setCard(ctx, card.key);
      throw error;
    }
    ctx.reportError(error);
    return;
  }
  await setCard(ctx, card.key, { ...card, ts: posted.ts });
}

async function reconcileCard(ctx: Cards, item: PresentationItem) {
  const key = item.reply?.idempotencyKey;
  if (key === undefined) return;
  const { call, thread, state } = ctx;
  const card = state.cards.find((value) => value.key === key);
  const steps = planSteps(card?.steps ?? [], item.progress);
  if (card === undefined) {
    if (item.outcome === "pending" && steps.length > 0)
      await createCard(ctx, { key, steps });
    return;
  }
  if (card.ts === undefined) {
    if (item.outcome !== "pending") await setCard(ctx, key);
    return;
  }
  const address = { channel: thread.channel, ts: card.ts };
  try {
    switch (item.outcome) {
      case "pending":
        if (equal(steps, card.steps)) return;
        await call("chat.update", { ...address, ...planContent(steps) });
        await setCard(ctx, key, { ...card, steps });
        return;
      case "completed":
        if (!item.hasReply) await call("chat.delete", address);
        else
          await call("chat.update", {
            ...address,
            ...planContent(steps, "done"),
          });
        break;
      case "failed":
        await call("chat.update", {
          ...address,
          ...planContent(steps, "failed"),
        });
        break;
      case "aborted":
        await call("chat.update", {
          ...address,
          ...planContent(steps, "stopped"),
        });
        break;
    }
  } catch (error) {
    if (!(error instanceof SlackApiError) || error.code !== "message_not_found")
      throw error;
    await setCard(
      ctx,
      key,
      item.outcome === "pending" ? { key, steps } : undefined,
    );
    return;
  }
  await setCard(ctx, key);
}

export function slackPresentation(
  api: SlackCall,
  naming: Naming,
  onError: (thread: Thread) => (error: unknown) => void,
): ChannelPresentation {
  return {
    target(target) {
      const thread = threadOf(target);
      return thread === undefined
        ? undefined
        : `${thread.channel}:${thread.threadTs}`;
    },
    async apply(update, ctx) {
      const thread = threadOf(update.target);
      if (thread === undefined) return;
      const call: SlackCall = (method, body) => api(method, body, ctx.signal);
      const state: State = ReadState.check(ctx.state)
        ? ctx.state
        : { cards: [] };
      const newestTerminal = update.items
        .filter(({ outcome }) => outcome !== "pending")
        .at(-1);
      const settled =
        newestTerminal !== undefined &&
        newestTerminal.submissionId > (state.settled?.id ?? -1)
          ? {
              id: newestTerminal.submissionId,
              failed: newestTerminal.outcome === "failed",
            }
          : state.settled;
      const status = update.busy
        ? "processing"
        : settled?.failed === true
          ? "suspended"
          : "active";
      if (status !== state.status) {
        const request = update.target.replyContext;
        const requester =
          state.status === undefined && Requester.check(request)
            ? request
            : undefined;
        const title = naming.initial(requester?.request);
        await setSessionStatus(call, thread, status, {
          ...(requester === undefined ? {} : { initiator: requester.user }),
          ...(title === undefined ? {} : { title }),
        });
        state.status = status;
      }
      if (settled !== undefined) state.settled = settled;
      await ctx.saveState(state);
      const cards = {
        call,
        thread,
        state,
        save: ctx.saveState,
        reportError: onError(thread),
      };
      for (const item of update.items) await reconcileCard(cards, item);
    },
  };
}
