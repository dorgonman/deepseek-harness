---
description: "把 Session 的回合交给外部 ACP agent 运行，并把该 agent 绑定到 Session。"
kind: "package-reference"
---

# @deepseek-ai/dsh-acp-agent

[English](README.md) | 中文

## 概述

让 Session 的回合在外部 ACP agent 上运行，而不再走 harness 自带的模型循环。服务给出可选择的 agent 名单——harness 自己的 `native` agent，以及配置的那一个外部 agent——把 Session 绑定到其中之一，并注册一个回合属主，由它把这个 Session 的回合通过 ACP 交给该 agent。外部 agent 拥有自己的推理循环；harness 把它报告的内容记录为 Session 自己的事件，绝不代它执行工具。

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

挂载本插件时给出外部 ACP agent 的端点，以及它被选择时使用的标识。

```yaml
- name: '@deepseek-ai/dsh-acp-agent'
  config:
    endpoint: 'https://acp.example.com/agents/vela'
    headers:
      authorization: 'Bearer <token>'
    id: vela
    name: Vela
    provider: vela
    model: vela
    permission: reject
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `endpoint` | — | 外部 agent 的 ACP 端点 URL |
| `headers` | — | 发往该端点的每个请求所带的请求头 |
| `id` | `vela` | 选择外部 agent 时使用的标识 |
| `name` | `Vela` | 外部 agent 的显示名称 |
| `provider` | `vela` | 记录在外部 agent 消息上的提供方路由 |
| `model` | `vela` | 记录在外部 agent 消息上的模型 id |
| `permission` | `reject` | 如何回答外部 agent 发来的权限请求 |

服务在 `ctx.acpAgents` 下提供三个 Remote 调用：`list` 返回可选 agent 的名单，`binding` 返回某个 Session 绑定的 agent，`select` 把一个 Session 绑定到名单中的某一项。

名单里先是 harness 自己的 `native` agent，其次是配置的外部 agent。外部那一项带有配置的 `name`，并在配置了 `provider` 与 `model` 时带上它们。

选择某个 agent 就会把 Session 绑定到它。已经开始过回合的 Session 保持它开始时的 agent，此次选择以 `acp-agent/locked` 失败；名单之外的标识以 `acp-agent/not-found` 失败。把 Session 绑定到 `native`，就让它回到 harness 自己的模型循环。

绑定与外部会话引用都是 Session 日志里的插件记录：`plugin:acp-agent/binding` 记录所绑定的 agent，`plugin:acp-agent/external-session` 保存用来找回外部会话的不透明引用。最后一条绑定记录生效；一条没有指定 agent 的绑定记录会让 Session 回到原生模型循环。外部会话由外部 agent 拥有，harness 只保存能找回它的引用。

外部 agent 拥有自己的推理循环。harness 取走待处理的输入，把它作为一次 ACP 提示提交，并把外部 agent 报告的内容记录为 Session 自己的事件：助手消息、外部 agent 报告的工具调用，以及唯一的终止回合事件。harness 绝不代外部 agent 执行工具；它报告的工具调用只被记录，不会被执行。

提示只承载文本块。待处理的输入里只要有其他种类的块，这一回合就以错误结束，而不是发出不受支持的提示。

权限策略决定如何回答外部 agent 的权限请求，默认是 `reject`：每一个请求都被取消，因此外部 agent 不带工具运行。`allow` 则授予外部 agent 提供的第一个单次允许或始终允许选项。harness 绝不放宽外部 agent 自己的工具策略。

外部 agent 回答之前连接就断掉时，这一回合以 interrupted 结束。harness 取消的回合以 aborted 结束，原因记为用户操作，同时会请外部 agent 停止。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

把 Session 的回合交给原生模型循环之外的属主，这个接缝由 agent 注册表持有：`setTurnOwner` 为一个活动 agent 注册属主，并返回恢复原生属主的 disposer，`turnOwnerOf` 读取它。循环在开启回合之前查询这个属主；属主一旦注册，就接管此后开启的回合，而在绑定提交之前仍由原生执行。agent 离开注册表时属主随之注销，因此后来同名的 agent 又从原生循环开始。

当某个 Session 绑定到外部 agent 时，服务为它挂上回合属主；对其他 agent 则解除挂载。属主按端点、请求头、权限策略以及 Session 记录的工作目录创建。

回合属主每个回合创建一个翻译器，在其中开启回合与步骤，并把取到的输入作为一次 ACP 提示提交。外部 agent 报告的每次会话更新都会变成 Session 自己的事件，提示响应则以外部 agent 报告的原因结算该回合。取消会在外部 agent 回答之前结算该回合，被放弃的提示自行处理其拒绝。连接先断掉时，未结的回合结算为 interrupted，该失败通过 `agent/error` 事件到达 agent。

会话属主持有与外部 agent 的连接：协商协议版本，创建外部会话，并记录能找回它的不透明引用。已经到达过外部 agent 的 Session 会加载已记录的会话，而不再新建一个。关闭属主会关闭连接；外部 agent 保留自己的持久状态。

ACP 客户端持有连接与远端会话标识；会话标识尚未知时到达的更新会先留存，待标识确定后再按序送出。

| 源码 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 名单、绑定与选择的 Remote 调用；回合属主的挂载 |
| [`src/types.ts`](src/types.ts) | 配置、名单类型与插件记录名 |
| [`src/records.ts`](src/records.ts) | 从日志中读取所绑定的 agent 与外部会话引用 |
| [`src/acp-client.ts`](src/acp-client.ts) | 基于 Streamable HTTP 的 ACP 连接、提示提交与权限回答 |
| [`src/session-owner.ts`](src/session-owner.ts) | 外部会话的归属及其不透明引用的持久化 |
| [`src/turn-owner.ts`](src/turn-owner.ts) | 回合归属与所报告回合的翻译 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [ACP 服务与客户端回合翻译](../../acp/acp/README.zh.md)——ACP 协议面，以及本包复用的回合翻译器。
- [Agent 注册表](../../core/agent/README.zh.md)——回合属主接缝与 agent 生命周期。
- [Agent 循环](../../core/agent-loop/README.zh.md)——已注册的回合属主如何接管原生模型循环。
- [实验性包](../README.zh.md)——实验性状态对这个包意味着什么。

-----

<a id="model-experience"></a>
## 模型体验

### 外部 agent 的回合

#### 模型看到什么

绑定到外部 agent 的 Session 不会经由 harness 发出模型请求。外部 agent 的回复以翻译器提交的助手消息进入 Session，每条消息的来源都记着配置的 `provider` 与 `model`。harness 自己的系统提示、工具与模型选择都不会进入这段对话。

#### Token 影响

本包不会给 harness 的模型请求增加 token。外部 agent 的推理发生在 harness 之外，因此其 token 不计入 harness 的 token 计量。

#### KV Cache 影响

本包发出的是一次独立的模型请求，与 harness 自己的模型循环之间没有可复用的请求前缀。记录的助手消息与原生循环的消息一样增长 Session 的上下文。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **只支持文本提示**——harness 发出的提示只承载文本块；待处理输入里的图片块或文件块会让这一回合以错误结束。
- **每个部署只有一个外部 agent**——名单里只有 harness 自己的 agent 与配置的那一个外部 agent，因此一次部署只能在两者之间选择。
- **工具策略由部署自己掌握**——harness 按配置的策略回答权限请求，绝不放宽外部 agent 自己的工具策略；外部 agent 报告的工具调用只被记录，不由 harness 执行。
- **首个回合之后绑定不变**——已经开始过回合的 Session 保持它的 agent；换一个绑定需要新建 Session。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
