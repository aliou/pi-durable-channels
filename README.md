# pi-durable-channels

Durable messaging for [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) hosts. Connect platform messages to persistent conversations, queue or steer messages while an agent works, and deliver replies through durable tasks that resume after a crash.

This is a pi-durable Harness extension, not a Pi coding-agent extension. Adapters own platform transports; the core owns address bindings, inbound deduplication, retries, and conversation-scoped messaging tools.

## Start here

Read the [core package guide](packages/channels/README.md) for installation, a runnable quick start, host registration, and the adapter and hub APIs.

Use the published [Slack adapter](packages/slack/README.md) for Socket Mode or HTTP events, thread replies, session status, and tool-call timelines. To build another integration, follow the adapter contract in the core guide and use the example adapters as starting points.

## Examples

The [examples guide](examples/README.md) covers setup and commands. These examples are private workspace packages; copy and adapt them for your host.

Example adapters:

- [GitHub](examples/channels/github/README.md): repository webhooks, issue and pull request comments, and run reactions.
- [Webhook](examples/channels/webhook/README.md): authenticated JSON messages and replies to allowlisted origins.

Runnable agents:

- [Generic webhook agent](examples/use-cases/generic-webhook-agent/README.md): triage incoming alerts and page when they need attention.
- [Software factory](examples/use-cases/software-factory/README.md): turn Slack requests into pull requests, triage GitHub issues, and connect new GitHub work to Slack alert threads.
- [Stripe churn responder](examples/use-cases/stripe-churn-responder/README.md): handle churn signals in per-customer Slack threads.

## Development

Requires Node 24+. The Slack integration tests also need Bun 1.2+ to run a local Slack emulator in a separate process. The Nix dev shell includes both; Bun is not needed to run Channels or the Slack adapter. Run from the repository root:

```sh
nix develop -c pnpm install
nix develop -c pnpm build
nix develop -c pnpm typecheck
nix develop -c pnpm test
nix develop -c pnpm lint
```

Build before typechecking; examples consume the packages' generated declarations. Add a changeset with `pnpm changeset` for releasable changes.

## License

MIT. See `LICENSE`.
