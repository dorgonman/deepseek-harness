---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-21-decision-relevance

English | [中文](2026-11-21-decision-relevance.zh.md)

## Summary

Records the merged Decision Relevance event and message source, and reconciles the V4 compaction summary and admission receipt declarations with the published writer.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-21-decision-relevance
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-todo-reminder-source"
    after: "29e11a17028257631c257ea36a8f7121fc76686a69ace5d95a71abadfc69eadf"
    decision: same-version
  - root: "event:compaction/summary"
    previous: "2026-11-26-resident-compaction-selection"
    after: "e2f9a41e0989f54ed8cee80f8db2bcf9d60a5c810dc9d45b83fa050b9dce7602"
    decision: same-version
  - root: "event:context/decision-relevance"
    previous: null
    after: "139b033b629515085d96a415d6b66224e2daffd9cd3aead52bd16332dedab104"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "95a5c2cd0982b679d8e27b398d8baafd6dd84003e1dfc58f8ecf9ad21fc9fbf6"
    decision: same-version
  - root: "event:request/admission"
    previous: "2026-11-26-request-admission"
    after: null
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-todo-reminder-source"
    after: "7e45057dd7ceb745afc302b58b2413e77d896f2b41977048fb04d35f58289551"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "07c56263393696fb0bd9d78bb5cad1f0a5256f84b1a2ffcb624848a188330c66"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Current V4 readers preserve earlier message sources and the Decision Relevance source in user and developer messages and inbox inserts. Older V4 readers preserve unfamiliar producer source kinds and their JSON metadata. Title request admission still requires the `dsh-session-title-llm` source. A reader without `context/decision-relevance` refuses that required audit event before restoring the Session. The current writer emits the two single-call and unmarked summary forms. Its reader validates and retains historical Hybrid chunk and resident receipts and reconstructs the same checkpoint. Older V4 readers continue to accept summaries without those receipts. The current writer omits `request/admission`. The current reader retains historical marked receipts as opaque records, and older readers already accept logs without receipts. The header remains V4.

<a id="verification"></a>
## Verification

Nine focused Vitest files passed 245 tests. The V4 relationship suite reopened the historical Hybrid chunk and resident receipts, preserved the reconstructed checkpoint, and rejected an empty chunk receipt. Native JSONL reopened and appended past the historical ignorable admission receipt with the original bytes intact. The persistence history suite continued to reject competing successors. The earlier sealed Basic and Hybrid reader evidence covered mixed Decision Relevance records, refusal of an unsupported required audit event, and title source validation.

<a id="dev-note"></a>
## Dev Note

None.
