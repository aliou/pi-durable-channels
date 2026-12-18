---
name: writing-channel-adapters
description: Write a channel adapter for @aliou/pi-durable-channels, which connects a messaging platform (Slack, email, Discord, webhooks, files) to durable pi-durable conversations. Use when creating or reviewing an adapter, wiring a channel into a host, or binding platform addresses to conversations from application code.
---

# Writing channel adapters

Implement the exported `ChannelAdapter` interface. The adapter owns platform authentication, transport, event mapping, and addresses. Read `packages/channels/src/types.ts` for exact types and `packages/slack/src/` for a workspace adapter when useful.

## 1. Implement the transport lifecycle

```ts
import type { ChannelAdapter, Deliver } from "@aliou/pi-durable-channels";

let deliver: Deliver | undefined;

const adapter: ChannelAdapter = {
  async start(ctx) {
    deliver = ctx.deliver;
    await client.connect({
      onMessage: receive,
    });
  },
  async stop() {
    await client.close();
    deliver = undefined;
  },
  async send(message, ctx) {
    if (message.parts.length === 0) return;
    await client.post(message.address, message.parts, {
      idempotencyKey: ctx.idempotencyKey,
      signal: ctx.signal,
    });
  },
};
```

- Open sockets, watchers, or pollers in `start(ctx)`. Keep only the context operations the transport uses.
- Resolve `start` after the transport is ready. Reject invalid credentials or failed connections.
- Close the transport in `stop()` and discard callbacks. Do not use the start context after unregistration or shutdown.
- HTTP adapters expose `fetch(request)` and return 503 until started. Socket and polling adapters omit `fetch`.
- Use `ctx.signal` for transport lifetime and the send context's `signal` for outbound requests.

## 2. Map platform events to inbound messages

For each event that should reach a conversation, call:

```ts
const receipt = await deliver({
  address: threadId,
  text: message.text,
  requestId: message.id,
  author: message.authorId,
  event: "message.received",
});
```

Choose fields as follows:

| Field | Implementation rule |
| --- | --- |
| `address` | Stable destination the adapter can parse in `send`, such as a channel and thread ID |
| `conversationAddress` | Optional same-channel parent address when an alias should join an existing conversation |
| `requestId` | Stable platform event or message ID; redeliveries must reuse it |
| `author` | Identity from the verified payload |
| `event` | Platform event type used by the host's conversation factory |
| `cursor` | Opaque source position to commit with successful admission |
| `addressData` | Per-address data needed by later sends, such as a callback URL; send only when changed |
| `replyContext` | Per-message reply routing or streaming data |
| `files` | Attachments as `{ name, mimeType, url }`; implement `fetchFile` to download them |

Use delivery options only when the platform event requires them:

- Omit `whenBusy` to use the configured channel or host default.
- Use `run: false` to store context without starting a run. This does not create a conversation.
- Use `create: false` for messages that may join a bound conversation but must not create one.

`deliver` resolves after durable admission and returns `undefined` when the host ignores the message. Acknowledge the platform only after it resolves. Otherwise let the platform retry with the same `requestId`.

Report unmapped events with `ctx.report({ kind: "skipped", detail })` and callback failures with `ctx.report({ kind: "adapter_error", address?, error })`. Do not write to the console.

## 3. Make outbound sends idempotent

`send(message, ctx)` must post every outbound part or throw for a retryable failure.

- Pass `ctx.idempotencyKey` to platform deduplication when available. Retries and crash recovery preserve it.
- Use `ctx.addressData` for destination state and `ctx.replyContext` for message-specific routing.
- Return `{ addressData?, alias? }` when posting creates updated destination data or another address for the same conversation.
- Return without posting when `message.parts` is empty. If the adapter uses `presentation`, clear remote presentation there, not in `send`.
- Render `part.representations` only for formats listed in the adapter's `formats`; otherwise render `part.text`.
- Do not report send errors through `ctx.report`; throwing triggers the configured retry policy.

Sends are at least once. If the platform cannot deduplicate, look for an earlier post carrying the key or accept that a crash can repeat a post.

## 4. Add optional capabilities

| Capability | Implementation |
| --- | --- |
| Live presentation | `events(target, event)` renders `run_started`, narration, tool activity, and `run_ended`; deduplicate activity by `event.id` and run boundaries by `target.idempotencyKey` |
| Durable presentation | `presentation.target` identifies a stable platform destination; `presentation.apply` reconciles its shared status and per-reply artifacts |
| Attachments | `fetchFile(url)` returns authenticated bytes after validating the URL origin |
| Source history | `history(request, ctx)` returns bounded `{ content, cursor?, truncated }` around opaque `after` or `before` cursors |
| Stop button | `ctx.cancel(address)` |
| Reset or compact | `ctx.clear(address)` or `ctx.compact(address)` |
| End conversation | `ctx.end(address)` |
| Cross-channel continuation | `ctx.bind(address, conversationId)`, then deliver at that address |
| Interactive answer | `ctx.respond(address, response)` with `ref: "<owner>:<id>"`, a JSON value, verified author, and stable request ID |

Treat events as best-effort presentation. They can be lost or repeated; the final answer arrives through `send`. Never put required delivery in `events`.

Use durable presentation when something on the platform must be cleaned up after a missed event or restart. Keep `target` pure and give aliases the same key if they write the same platform status. In `apply`, use the destination's busy flag for shared status and each item's reply key for its artifacts. Use `saveState` to retain remote IDs, and make retries safe even if a previous write succeeded before a crash. Keep live progress best effort and don't write the same state from `send`. Test recovery on reopened storage and wait for recorded `apply` calls separately from `waitForIdle()`.

Implement `history` only for authorized, read-only source access. Respect `request.maxBytes`, use `ctx.signal`, and do not admit messages or advance admission cursors.

## 5. Wire the channel into a host

```ts
const channels = createChannels({
  channels: {
    slack: {
      adapter,
      whenBusy: "queue",
      conversation: (message) => ({
        agent: { model, instructions: instructionsFor(message) },
      }),
    },
  },
});

registry.install(channels.extension);
registry.install(channels.tools);
const hub = channels.hub(harness, { env });
await hub.start();
```

The conversation factory can return `undefined` to ignore an address. Without a factory, bind addresses through `channels.bind(tx, target, conversationId)` or `hub.bind(target, conversationId)`.

Hosts can add and remove channels with `hub.register(channel, registration)` and `hub.unregister(channel)`. Unregistering preserves bindings and retries existing durable sends; registering again restores the channel.

## 6. Enforce transport security

- Verify inbound signatures over the raw body before parsing. Use constant-time comparison and timestamp validation where supported.
- Cap request bodies before reading them fully.
- Take author and address identity from verified fields, never message text.
- Use fixed or allowlisted API origins. Validate payload URLs before sending credentials.
- Use `redirect: "error"`, explicit timeouts, and cancellation on network requests.
- Keep URLs and tokens out of thrown errors and reports.
- Drop the platform's echoes of the adapter's own posts.

## 7. Test the adapter

Test transport behavior through a real `Harness` with `MemoryStorage` and `@earendil-works/pi-ai`'s faux provider:

1. Point the platform client at a local `node:http` server that records requests.
2. Start the hub and feed signed platform events through `fetch` or the transport callback.
3. Await `harness.waitForIdle(context)`.
4. Assert recorded platform posts, idempotency keys, duplicate-event handling, and disconnect cleanup.
5. Test signature verification, event mapping, address parsing, and representation rendering separately when they are pure functions.

Run the package build before workspace typechecking, then its tests and the repository checks.
