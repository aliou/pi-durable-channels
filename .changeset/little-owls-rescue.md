---
"@aliou/pi-durable-channels": minor
---

Add an optional isWritable policy for channel delivery, binding, conversation commands, and responses. Denied operations reject with ConversationReadOnlyError without committing changes or dispatching commands.
