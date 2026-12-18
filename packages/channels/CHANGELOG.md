# @aliou/pi-durable-channels

## 0.7.2

### Patch Changes

- 1e5e5b7: Share the host's Pi dependencies through peer ranges covering 1.7.0 through the end of the 1.x series.

## 0.7.1

### Patch Changes

- 902b38c: Keep structured routing data available across presentation transactions and identify completed empty replies in presentation updates.

## 0.7.0

### Minor Changes

- 1b6cc78: Add durable presentation reconciliation for channel adapters. Adapters can apply live progress and recover pending presentation work through the same interface, independently of message delivery.

### Patch Changes

- 7f7dde6: Preserve failed and aborted run outcomes in channel events when a later run clears the live failure, so adapters such as Slack can clean up their presentation state.

## 0.6.0

### Minor Changes

- 6b324c5: Add an optional isWritable policy for channel delivery, binding, conversation commands, and responses. Denied operations reject with ConversationReadOnlyError without committing changes or dispatching commands.

## 0.5.0

### Minor Changes

- 164e53b: Add adapter conversation commands, generic responses, per-channel busy defaults, and runtime channel registration.
  
  - Allow adapters to cancel, clear, compact, end, bind, and respond within their own channel.
  - Route structured responses through registered responders using reference prefixes.
  - Allow channel registrations to override the global queue-or-steer policy.
  - Register and unregister channels at runtime with ordered lifecycle transitions and preserved bindings.

## 0.4.0

### Minor Changes

- 05b4e8f: Route aliases into shared conversations, persist admission cursors, coalesce replies and run events per address, and add authorized bounded source-history reads.

### Patch Changes

- bb20f1b: Update Earendil Pi libraries to 1.7.0 and migrate transactional admission to `conversation.admit`.

## 0.3.0

### Minor Changes

- 0d37f0e: Export the binding-read helpers channel packages need to build conversation-scoped tools: `ChannelsDoc`, `ChannelsState`, `Binding`, `findBinding`, and `conversationAddresses`.
- c3b4299: Add transactional host sends for durable channel notifications.
- 94aede0: Allow outbound text parts to carry JSON representations keyed by format, and let channel adapters declare the formats they can render.

### Patch Changes

- 03f2542: Update Earendil dependencies to 1.6.0.

## 0.2.0

### Minor Changes

- c87d00b: Support transactional conversation initialization during channel creation. `ConversationSetup.init` runs after agent configuration and before address binding in the creating commit.

## 0.1.0

### Minor Changes

- 030fc90: Initial release of durable messaging channels for pi-durable hosts. Includes the adapter contract, persistent address bindings, inbound deduplication, queue and steer policies, durable outbound retries, run events, attachments, and conversation-scoped messaging tools.
