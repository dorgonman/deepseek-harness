---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-02-qualified-request-admission

[English](2026-12-02-qualified-request-admission.md) | 中文

## 概述

将具备计数依据的最终请求准入判定记录为仅用于日志的 request/admission 事件。事件保留请求和尝试的关联、路由标识、输入计数、输出预留和判定，且不存储投影后的请求正文。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

原有仅记录估算值的收据格式仍可读取。新的计数收据带有可忽略标记，不包含 surface 操作。旧版 V4 读取方会原样保留未知的可忽略记录，并派生出相同的消息。当前读取方可以恢复带有任一格式收据或无收据的日志，并重建原有消息历史。收据不参与重放控制。

<a id="verification"></a>
## 验证

在 Node 24.22.3 上，七个聚焦的 Vitest 文件共通过 285 项测试。LLM、Session、V4 目录和 Agent 循环用例验证了正好达到窗口上限时的准入、发送前拒绝超限请求、输出预留量的来源、捕获的代次、最终投影、取消及不会否决请求的观察者。循环的拒绝收据与已提交的助手尝试关联，适配器没有发送请求。重新打开 SQLite 和 JSONL 后，均能读取完整的计数收据和原有模型可见历史。

<a id="dev-note"></a>
## 开发备注

无。
