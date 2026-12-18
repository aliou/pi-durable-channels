---
"@aliou/pi-durable-channels": patch
---

Preserve failed and aborted run outcomes in channel events when a later run clears the live failure, so adapters such as Slack can clean up their presentation state.
