---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-request-admission-and-decision

English | [中文](2026-12-28-request-admission-and-decision.zh.md)

## Summary

Records Decision relevance judgments and measured request admissions in V4 Sessions.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-request-admission-and-decision
baseline: false
changes:
  - root: "event:context/decision-relevance"
    previous: null
    after: "139b033b629515085d96a415d6b66224e2daffd9cd3aead52bd16332dedab104"
    decision: same-version
  - root: "event:request/admission"
    previous: null
    after: "6d4da4140b11e9452acc8d4231369c448c0bb83e988eb2703b0566985f2d0afa"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The current reader accepts histories without either event and keeps earlier estimate-only admissions. A priced admission has no surface operation and carries the ignorable marker, so older V4 readers can retain it without changing message history. Decision relevance records describe a request projection. A reader without that event in its vocabulary refuses the Session instead of guessing how to reconstruct it. Neither event replaces the original user or tool messages.

<a id="verification"></a>
## Verification

The Session store, JSONL admission and SQLite persistence suites passed 37 tests. The combined Hybrid and compaction suites passed 414 tests, including the checks for priced requests, cancellation and terminal failures.

<a id="dev-note"></a>
## Dev Note

None.
