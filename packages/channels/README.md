# @aliou/pi-durable-channels

Durable messaging for [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) hosts. Platform messages become persistent conversations; replies run as durable tasks that survive crashes.

This is a pi-durable Harness extension, not a Pi coding-agent extension. Adapters bring HTTP, socket, or polling transports. The package owns address bindings, inbound deduplication, queue and steer policies, replies, retries, and conversation-scoped messaging tools.

## Install

Requires Node 24+ and the Pi stack from `1.7.0` up to (but not including) `2.0.0`. Channels uses the host's copies of Durable, Pi AI, Pi Schema, and Chord. Keep them on the same release:

```sh
pnpm add @aliou/pi-durable-channels @earendil-works/pi-durable@1.10.0 @earendil-works/pi-ai@1.10.0 @earendil-works/pi-schema@1.10.0 @earendil-works/chord@1.10.0
```

## Quick start

This complete example uses an in-memory store, a scripted model, and an adapter that prints replies. Save it as `demo.mjs` and run `node demo.mjs`; it needs no platform credentials or model API key.

```js
import { createChannels } from "@aliou/pi-durable-channels";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";

const faux = fauxProvider();
faux.setResponses([fauxAssistantMessage("Hello from pi-durable.")]);
const models = createModels();
models.setProvider(faux.provider);

const channels = createChannels({
  channels: {
    inbox: {
      adapter: {
        async send(message) {
          for (const part of message.parts) console.log(part.text);
        },
      },
      conversation: () => ({
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      }),
    },
  },
});
const registry = createRegistry();
registry.install(channels.extension);
registry.install(channels.tools);
const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
const hub = channels.hub(harness);

try {
  await hub.start();
  await hub.deliver("inbox", {
    address: "thread-1",
    text: "Say hello.",
    requestId: "message-1",
    author: "reader",
  });
  await harness.waitForIdle(context);
} finally {
  await hub.stop();
  await harness.close(context);
}
```

It prints `Hello from pi-durable.`. For crash recovery, use a persistent pi-durable store and reinstall the same extensions when opening the Harness.

## Host registration

`createChannels(options)` returns `extension`, `tools`, transactional `bind` and `send`, and a `hub` factory. Install `channels.extension` in the Harness registry for durable sends and reply hooks. Install `channels.tools` when the agent needs messaging tools and the address prompt section.

`channels.send(tx, conversationId, { channel, address, text, idempotencyKey })` enqueues a background durable send in the caller's transaction. Use it for host-originated notifications, including conversation initialization. The task retains the idempotency key across retries and recovery. Bind the address in the same transaction when the conversation should later accept replies from it.

A channel is a host-assigned name, not an agent persona. Its optional `conversation(message, { channel })` factory creates a conversation for an unknown address. Returning `undefined` ignores the message. Without a factory, only bound addresses accept messages. `message.event` can select an agent, but is not stored in the channel entry.

The factory returns `agent` creation defaults and an optional `init(tx, conversationId)` callback. Creation, configuration, initialization, and address binding share one commit. `init` runs after the agent is configured and before the address is bound; it can read and write conversation documents, and asynchronous work finishes before message admission continues. Table reads are unavailable after creation, so use `tx.doc()` for document access. A failure rolls back the conversation and binding. An existing binding skips the factory and initialization.

If an agent selects extensions through an explicit list, binding adds `channels` to that list. Select `channels-tools` separately if the agent needs its tools. Without an explicit list, pi-durable selects installed extensions according to its defaults.

Set `isWritable({ channel, address, conversationId, reader })` on `createChannels` to control writes to a resolved conversation. Without it, conversations are writable. The callback receives the requested address, even when resolution uses a fallback. Return `true` or `false`, synchronously or asynchronously. A `false` result rejects with `ConversationReadOnlyError` (`code: "conversation_read_only"`, with `channel`, `address`, and `conversationId`); exceptions from the callback propagate unchanged.

Use `reader.doc()` only to read documents during the callback. It reads through the active transaction and can see provisional data written by `init`. Do not retain or mutate drafts, perform network I/O, or open another transaction. The hub can call the predicate more than once for the same operation.

Start the hub after opening the Harness. On shutdown, stop the hub before closing the Harness.

## Admission and bindings

- `whenBusy: "queue"` is the default: a message gets its own run after the current one. `"steer"` joins the current run. Set a default on `createChannels` or a channel registration, or override per delivery. Delivery options take precedence over the channel and global defaults.
- `run: false` stores a message as context without starting a run or creating a conversation.
- `create: false` permits a run only for an already-bound address or an alias whose `conversationAddress` is bound.
- `conversationAddress` provides a same-channel fallback route when `address` is unbound. The exact binding always wins. An alias records its conversation address in `via` but keeps its own address data and reply destination. Creating through an alias binds both addresses; it never copies alias data or cursors to the canonical address.
- `cursor` stores an opaque per-address admission cursor. Successful, non-duplicate admission commits it with the submission. A duplicate, failed admission, or delivery without a cursor leaves the stored value unchanged. The core does not interpret cursors.
- A repeated `requestId` within the same conversation returns the original receipt without starting another run. IDs must distinguish messages from all addresses sharing that conversation.
- `deliver` resolves after admission, not after the reply. Attachments are fetched before admission and can delay acknowledgement.

An address identifies a destination within a channel, such as a Slack thread. Several addresses can bind to the same conversation, but an address belongs to only one conversation at a time. Bind from host code with `hub.bind(target, conversationId)`, or from a tool's commit with `channels.bind(tx, target, api.conversationId)`. Binding an address owned by another conversation throws. Explicit binds and send-result updates preserve alias metadata and admission cursors.

With `isWritable` configured, both bind APIs check the target in the binding transaction. Delivery checks before attachment I/O and checks again inside the admission transaction, including for duplicate requests. If the binding no longer resolves to the same conversation, delivery rejects rather than redirects. The admission transaction stores any missing alias and, for a fresh submission, its metadata and cursor together with the message. A final check after provisional admission can roll back all these changes; it cannot undo an attachment fetch. For a newly created conversation, a denial after `init` rolls back creation. Once creation and the canonical binding commit, a later message refusal leaves them intact.

A run coalesces final replies by channel and address: only the newest input at each address carries the final answer. Earlier inputs complete with empty sends and retain their own `reply:<entry>` idempotency keys. Distinct addresses sharing a conversation each receive one answer.

## Adapter contract

Implement the exported `ChannelAdapter` type:

| Member | Contract |
| --- | --- |
| `start(ctx)` | Optional. Keep the operations the transport needs; resolve once it is ready. A rejection fails `hub.start()` |
| `stop()` | Optional. Resolve once the transport is closed |
| `fetch(request)` | Optional HTTP entry point, mounted by the host. Socket and polling adapters omit it |
| `formats` | Optional list of outbound representation keys the adapter can consume |
| `send(message, ctx)` | Required. Post the outbound parts; throwing retries the send |
| `events(target, event)` | Optional best-effort run presentation |
| `presentation` | Optional reconciliation for external status and progress |
| `fetchFile(url)` | Optional authenticated attachment download |
| `history(request, ctx)` | Optional bounded, formatted source-history read around opaque cursors |

The start context's `binding(address)` reads the calling channel's binding, including `via` and `cursor`. Its `signal` aborts during hub shutdown. The send context has its own task signal; wire it into outbound I/O. `cancel(address)` stops the run, sends, and notifications for the bound conversation. `clear`, `compact`, and `end` match the corresponding hub operations. `bind(address, conversationId)` attaches one of the adapter's addresses to an existing conversation. Adapter operations reject after their channel is unregistered; operations admitted before unregistration finish before the adapter stops.

`send` receives `addressData`, `replyContext`, and a stable `idempotencyKey`. It can return `{ addressData?, alias? }`: the data updates the binding, and an unbound alias is attached to the same conversation. Use this when an initial platform post creates the actual thread.

Address data persists until replaced. Reply context belongs to one message, and is also passed to its run events. Adapters can use it to select a per-message reply thread when several source addresses share a conversation. A reply with no parts means `no_reply` or an earlier input coalesced into a newer answer at the same address; post nothing and clear the adapter's presentation state.

Implement `history` when the source supports authorized reads around opaque `after` or `before` cursors and the model may need records omitted from admitted input. The request includes the target address and a 32 KiB `maxBytes` bound. Return formatted `content`, an optional continuation `cursor`, and whether the source truncated the result. Use the provided signal for cancellation, enforce target-level authorization and network origin and timeout rules, and keep output bounded. History reads are read-only: never admit messages or advance the binding's admission cursor.

Use the published [Slack adapter](https://github.com/aliou/pi-durable-channels/tree/main/packages/slack) for Slack. [GitHub and webhook adapters](https://github.com/aliou/pi-durable-channels/tree/main/examples/channels) are copyable examples, not published adapter packages. The [examples guide](https://github.com/aliou/pi-durable-channels/tree/main/examples) covers complete platform integrations.

## Outbound parts

Every outbound part contains readable fallback text and can carry platform-specific JSON representations:

```ts
{
  type: "text",
  text: "Deployment completed for api.",
  representations: {
    "slack.block-kit": {
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "*Deployment completed* for api." },
        },
      ],
    },
  },
}
```

Representation keys identify formats, not host-assigned channel names. An adapter's `formats` property lists the keys it can consume. The adapter selects, validates, and renders those representations; the core contains no native format schemas or rendering rules. An adapter without a suitable representation delivers the part's required `text`.

Durable sends persist the source parts. Retries and recovery pass the same representations and idempotency key to the configured adapter. Final replies and `send_message` create text-only parts; channel-specific producer tools can supply representations without changing the core delivery contract.

## Delivery and retries

Inbound acknowledgement must follow successful `deliver`. A crash before acknowledgement lets the platform redeliver with the same request ID. A receipt confirms that the message was stored, not that the agent answered or the platform accepted a reply.

Outbound sends are at least once. A crash after the platform accepts a post but before the task records success can repeat it with the same key. Replies use `reply:<entry>`; tool notifications use `notify:<task>`. Treat those keys as opaque and pass them to platforms that support deduplication.

The default retry policy is five attempts with a one-second initial delay and exponential backoff. Override it with `retry: { attempts, baseDelayMs }`. Every thrown send error consumes an attempt; there is no adapter-supplied permanent-error category.

## Run events

Adapters receive `run_started`, narration `text`, `tool_started`, `tool_finished`, and `run_ended` with `completed`, `failed`, or `aborted`. Events follow committed state; the final answer arrives through `send`, not a run event. A lone `no_reply` call and its accompanying text produce no activity events.

Run events use the same newest-input-per-address selection as final replies. When steering adds a newer input, later events go only to that recipient.

Run events are best effort. A short run can be missed if it starts and finishes between watcher observations. Events can also be lost while the host is down or repeat after restart. When the watcher has seen a run start, it uses the stored submission outcome if a later run has cleared the live failure. Activity events have an `id`; use it for deduplication. `run_started` and `run_ended` have no event ID: use the event type and `target.idempotencyKey`. That target key matches the corresponding reply's send key. Anything requiring durable delivery belongs in `send`.

## Durable presentation

Use `presentation` for external state that needs cleanup even after a missed event or host restart. `presentation.target` is a pure function from reply routing data to a stable platform destination key, scoped to the adapter registration. Return `undefined` if the destination does not need reconciliation. Targets using this capability receive presentation through `apply`, not `events`.

Fresh input admission records the presentation work in the same commit. A durable worker calls `apply(update, ctx)` serially per destination, outside the admission transaction. `update.busy` covers placed inputs and replies still being sent, not queued inputs. Each item reports `pending`, `completed`, `failed`, or `aborted` and includes its reply key once placed. Answered inputs finish presentation after the reply send settles; `hasReply` distinguishes a posted answer from an empty send. Progress is an in-memory, best-effort snapshot; do not rely on seeing every step.

Use `ctx.saveState` to checkpoint remote IDs needed by retries or restart. Scope run-specific artifacts by reply key; derive shared platform state from the destination snapshot. Calls can repeat after failure or restart, even if a remote write succeeded. Throw to keep work pending; successful return retires terminal items. Keep message delivery in `send`, and avoid writing the same presentation state from both methods. Call `harness.resume()` on host startup to resume persisted tasks, even if no messages arrive. Presentation runs in the background: `waitForIdle()` is not a presentation barrier.

## Attachments

Pass the host's environment builder to `channels.hub(harness, { env })`. The core downloads files through `fetchFile` and saves them under `.channels/attachments/<hash>/` in the conversation's environment. It appends paths after the inbound text, and includes supported images inline within pi-durable's image limit. Without an environment, files are named to the model but not saved. Download or save failures are included with the file description.

The adapter must validate a file URL's origin before sending credentials. Verify signatures over raw inbound bodies, enforce timestamp windows when supported, cap body size, and use fixed or allowlisted outbound origins with no redirects and a timeout. Treat inbound text as untrusted model input.

## Hub operations

| Method | Effect |
| --- | --- |
| `start()` | Start adapters, then the run-events watcher; a hub starts once |
| `stop()` | Reject further changes, drain deliveries and events, then abort and stop transports |
| `register(channel, registration)` | Add a channel, starting its adapter immediately when the hub has started; duplicate names throw |
| `unregister(channel)` | Drain and stop one adapter without changing its durable bindings or other channels |
| `deliver(channel, message, options?)` | Admit an inbound message, returning a receipt or `undefined` when ignored |
| `bind(target, conversationId)` | Attach an address to a conversation |
| `addresses(conversationId)` | Return all bound addresses, including aliases |
| `conversationOf(key)` | Return the bound conversation ID or `undefined` |
| `status(submissionId)` | Return `queued`, `running`, `sending`, `done`, `aborted`, `failed`, or `blocked`; unknown submissions return `undefined` |
| `cancel(key)` | Abort the run and sends, and withdraw queued messages |
| `clear(key)` | Cancel, then reset context in the same conversation |
| `compact(key)` | Compact the conversation |
| `end(key)` | Cancel and unbind all addresses of the conversation |
| `respond(key, response)` | Route a response to the responder named by its `ref` prefix |

After `end`, another message creates a conversation only if the channel's factory accepts it. Sends to an unregistered channel remain durable tasks and retry until the channel is registered again or the retry policy exhausts them. Re-registering a channel restores access to its earlier bindings.

`cancel`, `clear`, `compact`, `end`, and `respond` check writability immediately before dispatch, for both hub and adapter calls. One decision admits the entire command; a later policy change does not interrupt it. Unbound addresses and missing responders keep their usual behavior. The policy does not affect reads, subscriptions, outbound sends or retries, or work already admitted.

## Responses

A response answers something a conversation is waiting on. `ChannelResponse` contains `ref`, a JSON `value`, `author`, and `requestId`. The hub routes `ref` on the prefix before its first `:` and does not interpret the remainder. Configure handlers with `responders` on `createChannels`:

```ts
const channels = createChannels({
  channels,
  responders: {
    "ask-user": async (harness, conversationId, response, context) => {
      return "accepted";
    },
  },
});
```

Call `hub.respond({ channel, address }, response)` from host code or `respond(address, response)` from the adapter start context. An unknown prefix or unbound address returns `not_found`. A responder returns `accepted`, `duplicate`, `not_found`, or `invalid`; it owns validation, deduplication, and resuming the waiting conversation.

## Model tools

`channels.tools` adds `send_message({ channel, address, text })`, `list_addresses()`, `read_history({ channel, address, after?, before? })`, `no_reply()`, and an address prompt section. Sending and listing are restricted to addresses bound to the calling conversation, including aliases. The prompt lists only canonical addresses, without `via` metadata. `send_message` queues a background notification; the final answer already goes to the inbound address.

`read_history` returns formatted content, an optional continuation cursor, and a truncation flag. It rejects unsupported channels and addresses outside the calling conversation, enforces the 32 KiB output bound without splitting UTF-8 text, and performs no durable writes or admission-cursor changes. Adapters control source-specific authorization and formatting; adapter failures return tool errors.

Channel packages that add their own tools reuse the same restriction: the package exports `ChannelsDoc`, `findBinding(state, { channel, address })`, and `conversationAddresses(state, conversationId)`, the helpers `channels.tools` itself uses. A tool reads the doc with `api.snapshot(ChannelsDoc, context)` and rejects addresses whose binding names another conversation.

## Reports

`onReport` receives `admitted` with a duplicate flag, `ignored`, `send_retry`, `send_failed`, and adapter-supplied `skipped` or `adapter_error`, each with its channel. Send reports may repeat after restart; use them for logs, not accounting. A throwing report callback is ignored. The core writes nothing to the console.

## License

MIT. See `LICENSE`.
