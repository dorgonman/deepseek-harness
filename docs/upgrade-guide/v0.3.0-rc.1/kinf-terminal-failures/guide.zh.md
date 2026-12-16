---
kind: upgrade-guide
description: "KINF 聊天新增两个错误码，遇到工具参数被拒绝或输出中断时，默认策略会停止重试。"
---

# KINF 聊天区分工具参数被拒绝和输出中断

[English](guide.md) | 中文

## 变更

过去，使用 `kinf-litellm` 的会话可能收到 `SERVER` 或 `TRANSPORT`，并重试已经产生输出的请求。现在，如果匹配的原生回执确认工具参数被拒绝且错误已交付，会话会报告 `KINF_TOOL_ARGUMENTS_REJECTED`。如果收到部分输出后提供方报错，且回执未确认参数被拒绝，会话会报告 `KINF_RESPONSE_INTERRUPTED`。如果尚未收到输出，也没有匹配的回执，则保留原错误码。

## 迁移

1. 如果程序处理 `failure.code`，请识别这两个新值。将中断的输出视为不完整的结果。切勿执行参数被拒绝的工具调用。
2. 检查 `cordis.yml` 中提供方的 `retryPolicy`。默认策略遇到这两个错误码都会停止。显式设置 `always` 或自定义 `retryableCodes` 仍可能重复提交请求。
3. 确认受影响会话的请求尝试和最终错误包含相同的错误码。重新提交前，先检查之前的工具执行结果。
