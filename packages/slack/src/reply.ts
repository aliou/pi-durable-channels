import type {
  OutboundMessage,
  SendContext,
  SendResult,
} from "@aliou/pi-durable-channels";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import { SlackApiError, type SlackCall } from "./api";
import { blockKitBlocks } from "./block-kit";
import type { Naming } from "./naming";
import { slackTarget, type Thread, threadOf } from "./target";

const MAX_TEXT = 12_000;
const CONTENT_ERRORS = new Set([
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
]);

const Posted = compile(obj({ ts: str() }, { open: true }));
const Requester = compile(
  obj(
    { user: str(), request: opt(str()), threadTs: opt(str()) },
    { open: true },
  ),
);

function textOf(message: OutboundMessage): string {
  return message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}

function requesterOf(context: unknown) {
  return Requester.check(context) ? context : undefined;
}

export type ReportError = (thread?: Thread) => (error: unknown) => void;

export function slackReplies(call: SlackCall, naming: Naming) {
  async function post(
    message: OutboundMessage,
    text: string,
    ctx: SendContext,
  ): Promise<SendResult | undefined> {
    const { channel, threadTs } = slackTarget(
      message.address,
      ctx.addressData,
      ctx.replyContext,
    );
    const thread = threadTs === undefined ? {} : { thread_ts: threadTs };
    const blocks = blockKitBlocks(message);
    const content =
      blocks === undefined ? { markdown_text: text } : { text, blocks };
    let posted: Record<string, unknown>;
    try {
      posted = await call(
        "chat.postMessage",
        { channel, ...content, ...thread },
        ctx.signal,
      );
    } catch (error) {
      if (
        blocks === undefined ||
        !(error instanceof SlackApiError) ||
        !CONTENT_ERRORS.has(error.code)
      )
        throw error;
      posted = await call(
        "chat.postMessage",
        { channel, markdown_text: text, ...thread },
        ctx.signal,
      );
    }
    const root = Posted.check(posted) ? posted.ts : undefined;
    if (
      threadTs !== undefined ||
      root === undefined ||
      !message.address.includes(":")
    )
      return undefined;
    return { addressData: { threadTs: root }, alias: `${channel}:${root}` };
  }

  async function send(
    message: OutboundMessage,
    ctx: SendContext,
  ): Promise<SendResult | undefined> {
    const text = textOf(message).slice(0, MAX_TEXT);
    const thread = threadOf({
      ...message,
      addressData: ctx.addressData,
      replyContext: ctx.replyContext,
    });
    if (text.trim() === "") return undefined;
    const result = await post(message, text, ctx);
    const request = requesterOf(ctx.replyContext)?.request;
    if (thread !== undefined && request !== undefined)
      naming.answered(thread, request, text);
    return result;
  }

  return { send };
}
