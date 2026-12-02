---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-qualified-request-admission

English | [中文](2026-12-02-qualified-request-admission.zh.md)

## Summary

Records a qualified final request admission decision as a log-only request/admission event. It retains request and attempt linkage, route identity, input pricing and completion reservation, and the decision without storing the projected request body.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-qualified-request-admission
baseline: false
changes:
  - root: "event:request/admission"
    previous: "2026-11-21-decision-relevance"
    after: "6d4da4140b11e9452acc8d4231369c448c0bb83e988eb2703b0566985f2d0afa"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The existing estimate-only receipt shape remains readable. The new priced receipt has the ignorable marker and carries no surface operation. An older V4 reader retains an unknown ignorable record opaquely while deriving the same messages. A current reader resumes logs with either receipt shape or no receipt and reconstructs the original message history. The receipt does not control replay.

<a id="verification"></a>
## Verification

On Node 24.22.3, seven focused Vitest files passed 285 tests. The LLM, Session, V4 catalog and agent-loop tests check exact-fit acceptance, pre-dispatch overflow refusal, the source of the output reservation, the captured generation, late projection, cancellation and non-vetoing observers. The loop refusal is linked to the committed assistant attempt with zero adapter dispatches. After SQLite and JSONL reopen, the complete priced receipt and original model-visible history remain readable.

<a id="dev-note"></a>
## Dev Note

None.
