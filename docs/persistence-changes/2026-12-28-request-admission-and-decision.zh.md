---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-28-request-admission-and-decision

[English](2026-12-28-request-admission-and-decision.md) | 中文

## 概述

在 V4 会话中记录相关性判断和经过计量的请求准入结果。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

当前读取器接受缺少这两类事件的历史记录，并保留旧版仅含估算值的准入记录。带有计量数据的准入记录没有界面操作，且带有可忽略标记，因此旧版 V4 读取器可以保留它而不改变消息历史。相关性判断记录描述请求投影。无法识别此事件的读取器会拒绝加载会话，以免错误重建请求。这两类事件都不会替换原始用户消息或工具消息。

<a id="verification"></a>
## 验证

会话存储、JSONL 准入和 SQLite 持久化测试共通过 37 项。混合压缩与基础压缩测试共通过 414 项，涵盖请求计量、取消和终止失败。

<a id="dev-note"></a>
## 开发备注

无。
