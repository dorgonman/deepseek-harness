---
description: "在输入区为 Session 选择 agent，并排查 ACP 目录不可用或绑定遭拒的问题。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-agent-selection

[English](README.md) | 中文

## 概述

在首个回合开始前，可以在输入区选择处理该 Session 的 agent。选择器显示 Host 提供的列表和当前绑定。若 Host 拒绝切换，选择器保留原来的绑定并显示原因。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [深入探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在包含 [ACP agent 服务](../acp-agent/README.zh.md)和输入区的 Web 组合中挂载此插件。本包使用语言、Remote、Session 和插槽服务。将以下配置加入组合的 `cordis.yml`。选择器没有配置字段。

```yaml
- name: '@deepseek-ai/dsh-client-ui-agent-selection'
```

在新 Session 中打开 agent 选择器并选择一项。如果 Host 返回 `acp-agent/locked`，请新建 Session 再选择其他 agent。如果收到 `client-ui-agent-selection/unavailable`，请确认 Host 提供了 `acpAgents` 命名空间。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>Session 绑定与错误处理</summary>

[客户端插件](src/client/index.ts)挂载 Remote 命名空间，并在 `conversation.input.right` 注册 `agent-select`。[解析器](src/client/service.ts)为每个 Session 绑定提供一个共享的[目录](src/client/directory.ts)。若 Session 缺少作用域或绑定，解析器会在调用 Remote 前抛出 `AgentDirectoryError`，错误码为 `AGENT_DIRECTORY_SESSION_UNAVAILABLE`。加载时先调用 `list()`，再调用 `binding(sessionId)`。选择时调用 `select(sessionId, agentId)`，随后显示 Host 返回的绑定。

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [ACP agent](../acp-agent/README.zh.md)介绍可选列表、绑定规则和回合属主。
- [ACP](../../acp/acp/README.zh.md)介绍如何通过协议传递回合。
- [架构](../../../docs/architecture.zh.md)介绍 Host 与 Client 的组合方式。

-----

<a id="model-experience"></a>
## 模型体验

### 选择 agent

#### 模型看到什么

选择器调用 `acpAgents.select(sessionId, agentId)` 绑定 agent，此调用不会发送提示词。后续回合由绑定的 agent 按其请求策略处理。

#### Token 影响

列表与绑定操作只调用 Host 服务，不产生模型 token。

#### KV Cache 影响

选择器不发起推理请求，也不会在 agent 之间传递模型缓存。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **列表可用性** — 如果缺少 Host 命名空间，选择器会报错。选择器无法自行发现其他 agent。
- **绑定期限** — 首个回合开始后，Host 会为该 Session 保留当前 agent。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者验证方法</summary>

[目录测试](tests/agent-directory.client.spec.ts)覆盖选择成功和遭拒的情况。[解析器测试](tests/agent-resolver.client.spec.ts)检查发给 Host 的 Session ID，以及命名空间不可用时的处理。

</details>
