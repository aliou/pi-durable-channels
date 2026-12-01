---
"@aliou/pi-durable-channels": minor
---

Add adapter conversation commands, generic responses, per-channel busy defaults, and runtime channel registration.

- Allow adapters to cancel, clear, compact, end, bind, and respond within their own channel.
- Route structured responses through registered responders using reference prefixes.
- Allow channel registrations to override the global queue-or-steer policy.
- Register and unregister channels at runtime with ordered lifecycle transitions and preserved bindings.
