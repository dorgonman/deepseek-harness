---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-21-decision-relevance

[English](2026-11-21-decision-relevance.md) | 中文

## 概述

记录合并后的 Decision Relevance 事件及消息来源，并将 V4 压缩摘要及准入回执的声明与已发布的写入方对齐。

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
## 兼容性

当前 V4 读取器在用户消息、开发者消息和收件箱插入项中保留既有消息来源及 Decision Relevance 来源。旧版 V4 读取器保留无法识别的生产方来源类别及其 JSON 元数据。标题请求仍要求使用 `dsh-session-title-llm` 来源。缺少 `context/decision-relevance` 的读取器在恢复会话之前拒绝该必需审计事件。当前写入方生成带单次调用标记或无标记的两种摘要。当前读取器验证并保留历史 Hybrid 分块及驻留回执，并重建相同的检查点。旧版 V4 读取器仍接受不含这些回执的摘要。当前写入方省略 `request/admission`。当前读取器将历史上标记为可忽略的回执作为不透明记录保留，旧版读取器已支持不含回执的日志。头部版本仍为 V4。

<a id="verification"></a>
## 验证

九个针对性 Vitest 文件共通过 245 项测试。V4 关系测试重新打开含历史 Hybrid 分块和驻留回执的记录，保留重建后的检查点，并拒绝空分块回执。原生 JSONL 测试重新打开包含历史可忽略准入回执的日志并追加记录，原始字节保持不变。持久化历史测试继续拒绝相互竞争的后继记录。此前封存的 Basic 和 Hybrid 读取器验证涵盖混合的 Decision Relevance 记录、拒绝不支持的必需审计事件，以及标题来源校验。

<a id="dev-note"></a>
## 开发备注

无。
