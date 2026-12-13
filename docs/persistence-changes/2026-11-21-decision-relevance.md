---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-21-decision-relevance

English | [中文](2026-11-21-decision-relevance.zh.md)

## Summary

Records the Decision Relevance audit event and message source on the upstream session-auto-resume history, and reconciles the V4 summary and admission declarations at this replay checkpoint.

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
    previous: "2026-11-24-session-auto-resume-source"
    after: "c149e100fc089e21841cc5a23ca5d6adfc570401eac0f78c66a11bed45e335bb"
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
    previous: "2026-11-24-session-auto-resume-source"
    after: "2c43b1f98f634e1c1ed5b63e5b824d1937a339b2534bff30322209a993399be8"
    decision: same-version
  - root: "event:request/admission"
    previous: "2026-11-26-request-admission"
    after: null
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-session-auto-resume-source"
    after: "8768c3a811861ea8d61f175cc8781265011c28691b4dc56e57e5ca38c2bcab10"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "1430782b23f6cb9cead4c69961e668811bb8ccf8da259810b44086e157ce31b8"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The combined message source union retains Decision Relevance and session auto-resume. Readers that do not recognize a source kind preserve its serialized metadata. A reader whose vocabulary lacks the required context/decision-relevance event refuses the log before restoring the Session. Readers retain historical Hybrid summary and marked admission records. This checkpoint omits the request/admission declaration before the qualified receipt is replayed. The writer remains V4.

<a id="verification"></a>
## Verification

The acknowledgement uses after schemas extracted from the replayed source and preserves the finalized V4 history. Prior published fork qualification covered Decision Relevance source preservation, historical Hybrid receipts, and JSONL reads past ignorable admission receipts. Runtime requalification on alpha.4 is tracked with the release candidate.

<a id="dev-note"></a>
## Dev Note

None.
