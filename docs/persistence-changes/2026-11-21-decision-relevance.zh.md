---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-21-decision-relevance

[English](2026-11-21-decision-relevance.md) | 中文

## 概述

在上游 session auto-resume 历史之后记录 Decision Relevance 审计事件及消息来源，并在此重放检查点校准 V4 摘要和准入声明。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

合并后的消息来源联合类型同时保留 Decision Relevance 与 session auto-resume。不识别来源种类的读取器保留其序列化元数据。未声明必需 context/decision-relevance 事件的读取器会在还原 Session 前拒绝该日志。读取器保留历史 Hybrid 摘要与带标记的准入记录。此检查点在重放已验证的收据之前省略 request/admission 声明。写入器仍使用 V4。

<a id="verification"></a>
## 验证

此确认记录使用从重放源码提取的变更后架构，并保留已定案的 V4 历史。先前已发布分支的验证涵盖 Decision Relevance 来源的保留、历史 Hybrid 收据以及 JSONL 跨过可忽略准入收据的读取。alpha.4 的运行时重新验证与候选版本一起追踪。

<a id="dev-note"></a>
## 开发备注

无。
