---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-25-latest-reminder-source

[English](2026-11-25-latest-reminder-source.md) | 中文

## 概述

记录聊天模式在用户输入之后追加的日期、星期、平台和语言一行。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

latest-reminder 来源新增一个判别变体，不改变已有消息载荷。已发布的 V4 读取方保留未知生产方的来源元数据和消息内容；当前读取方继续接受已有来源。这一行是建议性的 user 角色上下文，使用 time-context 已在使用的快照形式，不是新的控制事件，因此 Session 格式版本保持不变。

<a id="verification"></a>
## 验证

latest-reminder 的单元测试和 headless Loader 测试覆盖所记录的来源与文本：14 个单元测试和 1 个组合测试通过。chat-preset Web 快照重放了一个含有该记录的 Session：3 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
