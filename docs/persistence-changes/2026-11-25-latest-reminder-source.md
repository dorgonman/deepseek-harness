---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-25-latest-reminder-source

English | [中文](2026-11-25-latest-reminder-source.zh.md)

## Summary

Records the date, weekday, platform, and language line that the chat preset appends behind user input.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-25-latest-reminder-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-21-decision-relevance"
    after: "979b8c90b2ad7f5311eb135d6ecd3e2c4552b5d8cfada3186c12f1659c5e4691"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-21-decision-relevance"
    after: "78a622264a368544bed3e0bc0470ccd26faba94ee3e8fab8f7e6004fa349889b"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-21-decision-relevance"
    after: "18692df452040262197b4f18c6fb3021abe5edfbfc54c6d70049e40e8e577425"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-21-decision-relevance"
    after: "aad05511cade70091cfb4c0b67b52a85ba4f921a2ab48b0ab305c8219f132c7d"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The latest-reminder source adds a discriminator variant without changing existing message payloads. Released V4 readers preserve unknown producer source metadata and message content; current readers continue to accept existing sources. The line is advisory user-role context in the snapshot form that time-context already uses, not a new control event, so the Session format version remains unchanged.

<a id="verification"></a>
## Verification

The latest-reminder unit and headless Loader tests cover the recorded source and text: 14 unit tests and 1 composition test passed. The chat-preset Web snapshot replays a Session that holds one such record: 3 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
