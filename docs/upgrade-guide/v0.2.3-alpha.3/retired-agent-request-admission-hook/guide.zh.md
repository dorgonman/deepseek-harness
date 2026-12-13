---
kind: upgrade-guide
description: "插件必须移除已停用的 agent/request-admission 钩子及其负载类型。"
---

# 移除已停用的 `agent/request-admission` 钩子

[English](guide.md) | 中文

## 变更

0.2.3 移植移除了分支中模型切换准入钩子的派发，该钩子随之停止运行。agent 包现在移除过时的事件声明及其 `PendingAgentRequest` 和 `PendingRequestReplacement` 类型。

## 迁移

1. 移除插件的 `agent/request-admission` 监听器和两个负载类型的导入。
2. 运行插件的 TypeScript 构建，确认不再引用已停用的钩子。
