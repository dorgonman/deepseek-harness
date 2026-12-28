---
kind: upgrade-guide
description: "KINF 聊天现在对两种此前可能再次发送请求的错误停止默认重试。"
---

# 处理 KINF 聊天的终止错误

[English](guide.md) | 中文

## 变更

通过 `kinf-litellm` 发送的聊天补全请求现在可能返回两个更具体的错误码。若匹配的失败回执确认已交付工具参数拒绝结果，错误码为 `KINF_TOOL_ARGUMENTS_REJECTED`。在没有此确认的情况下，若已收到非空文本、推理或工具参数增量，随后发生的提供方或传输错误可能产生 `KINF_RESPONSE_INTERRUPTED`。部分输出后的空闲超时也会中断响应。默认重试策略遇到这两种错误都会停止。

## 迁移

1. 更新处理 `failure.code` 的逻辑以识别这两个值。将中断的输出视为不完整，并丢弃被拒绝的工具调用。
2. 检查 `cordis.yml` 中提供方的 `retryPolicy`。显式的 `always` 策略或自定义 `retryableCodes` 列表仍可能重复请求。
3. 在失败的会话中，对照请求尝试和最终错误。决定是否重新提交前，先检查已完成的工具结果。
