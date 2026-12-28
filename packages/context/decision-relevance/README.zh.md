---
description: "面向组合 Decision 路由部署场景的模型判定工具输出相关性：判断是否应让无关工具结果离开请求，或排查工具结果为何被省略。"
kind: "package-reference"
---

# @deepseek-ai/dsh-context-decision-relevance

[English](README.md) | 中文

## 概述

`decisionRelevance` 服务默认关闭。调用方可请求它在单次出站请求中将无关工具结果替换为短标记。独立的 Decision 模型为结果评分。出现错误、不确定或取消时保留原始内容。会话日志保存原始消息。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载本插件会提供 `ctx.decisionRelevance.project()`。只有调用此方法并使用其返回消息的调用方才会改变出站请求。单独挂载不会自动过滤。

### 最小可用组合

服务需要 LLM 运行时和活动会话存储。在已有这些服务并注册了 Decision 提供方的组合中，为插件明确配置路由。

```yaml
- name: '@deepseek-ai/dsh-context-decision-relevance'
  config:
    mode: 'on'
    provider: 'my-decision-provider'
    model: 'my-decision-model'
```

同时配置 `provider` 与 `model`。仅设置其一时，配置校验失败。两者都没有时，服务保持非激活状态。`mode` 为 `on` 且调用方请求过滤时，配置的提供方在每次评估中接收有长度限制的最近用户文本与一条候选结果。配置的端点可能是远程端点。设置 `mode: off` 可停止这些调用，不影响普通对话流量和已有会话记录。

### 哪些内容会被考虑

服务按消息顺序检查工具结果。

- 失败结果与包含非文本块的结果保持原样。
- 文本必须达到 `minCandidateChars` 且长于替换标记。
- 每次请求最多进行 `maxCandidatesPerRequest` 次新评估。其余未评估结果保持原样。

服务在同一活动会话和持久目标内按结果消息 ID 复用成功的判定。目标变化会使缓存失效。仅供请求使用的目标没有持久身份，不复用判定。

### 设置阈值

所有设置都是可选的；生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-context-decision-relevance)是完整权威来源。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `mode` | `off` | `off` 禁用该功能；`on` 将经过校验的选择应用到出站投影。 |
| `provider` | 未设置 | Decision 路由的规范 provider。 |
| `model` | 未设置 | Decision 路由的规范 model。 |
| `retainThreshold` | `0.6` | 保留工具结果所需的相关性分数。 |
| `uncertaintyMargin` | `0.1` | `retainThreshold` 周围视为不确定的区间半宽。 |
| `maxCandidatesPerRequest` | `4` | 每次请求评估的最大候选数。 |
| `minCandidateChars` | `512` | 结果成为候选所需的最小文本大小（Unicode 码点）。 |
| `maxInputChars` | `4096` | 分别应用于目标和候选结果的 Unicode 码点上限。 |
| `timeoutMs` | `15000` | 单次评估的端到端截止时间。 |
| `elisionText` | 内置 | 被省略正文的替换文本。 |

省略需要有效的 `no` 标签，且相关性分数低于 `retainThreshold - uncertaintyMargin`。分数不低于 `retainThreshold + uncertaintyMargin` 时保留结果。不确定或格式错误的判定也会保留结果。未知设置会使校验失败。

### 判定何时运行

调用方在分派前将解析完成的消息列表、活动会话 ID、对话路由和取消信号传给 `project()`。服务每次评估都使用单独配置的路由，保持对话模型、采样与工具不变。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

本节解释过滤器背后的设计决策；可观察行为已在[使用本包](#use-this-package)中完整覆盖。

### 设计理念

过滤器建立在四项承诺之上：

- **原始消息保持可用。** 仅返回的投影发生变化，保留消息与工具调用 ID。
- **独立路由。** 每次评估使用 `prepareCall` 请求指定的提供方和模型。读数中的模型名称不一致时拒绝该读数。
- **失败处理。** 传输错误、不完整输出与格式错误的读数都会保留结果。调用方取消时丢弃投影。
- **会话记录。** 有候选结果和目标的评估完成后，在返回前记录 `context/decision-relevance`。其中包含对话路由、结果是否变化、各候选的 ID、大小、请求路由、处理方式与原因。有效评分附带服务元数据。删除会话时，这些记录随历史一起移除。

### 评估机制

每次请求使用 `decision-relevance` 用途、一个 token 的输出上限、零温度以及与调用方取消信号组合的截止时间。文本包含 `Goal:`、限制长度后的目标、`Tool result:`、限制长度后的候选以及 `Is this tool result relevant to the goal?`。适配器应返回完整的 `kinf.decision.v1` 读数，包括 `label_scores`、请求模型、服务身份及 `[0, 1]` 内的有限 yes/no 分数。见 [`src/index.ts`](src/index.ts)。

### 源码地图

npm 包包含 `./src/*` 导出的源代码，以及生成的声明映射和 JavaScript 源码映射。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`DecisionRelevanceFilter` 服务、`project`、读数解析 |
| [`src/config.ts`](src/config.ts) | 默认值、稀疏配置校验、码点边界处理 |
| [`src/types.ts`](src/types.ts) | `DecisionRelevanceConfig`、`ResolvedConfig`、`RelevanceJudgment`、`ProjectionResult` |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

运行时负责提供方分派。调用插件决定是否使用投影后的消息。

- [LLM 运行时](../../llm/llm/README.zh.md) — 预备调用与提供方分派。
- [会话](../../core/session/README.zh.md) — 消息身份与持久事件。
- [压缩](../../../docs/subsystems/compaction.zh.md) — 会话历史检查点。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-context-decision-relevance) — 每个可接受配置字段及其源声明。

-----

<a id="model-experience"></a>
## 模型体验

### 被省略的工具结果

#### 模型看到什么

对于某一次请求，无关工具结果的正文被替换为 `elisionText`。该消息保留其身份、`tool` 角色和工具调用关联，因此助手早先的调用仍可解析；只有文本消失了。相关的、不确定的和失败的结果原样发送。

#### Token 影响

每个被省略的结果花费 `elisionText` 而非其原始正文，每个被评估的候选在 Decision 路由上花费一次有界的单 token Decision 调用。没有合格候选的请求完全不发起 Decision 调用。

#### KV Cache 影响

省略会从第一个修改的结果起改变提示词。新的目标或不同的判定可能再次改变该前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了何时不适合使用过滤或需要特别留意；它们是当前包的约束。

- **按结果而非按片段判定相关性** — 一半仍然相关的结果会被整体省略或整体保留；部分选择尚未提供。
- **目标是最近的用户消息** — 提示将最近的用户文本作为目标陈述，因此服务于较早长期指令的结果可能被判定为无关。
- **字符边界不是 token 边界** — `minCandidateChars` 与 `maxInputChars` 是 Unicode 码点；各 provider 的 token 密度不同，因此请求压力仍以 token meter 为权威。
- **没有回退路由** — 当配置的 Decision 路由失败时内容被保留；过滤器绝不会改用其他 Decision 模型。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文 — 点击展开</summary>

本开发备注是面向维护者的工作上下文，明确不具有规范性；已交付行为以上文、包代码与所链接的 Agent Notes 为准。

- 对话路由由调用方提供，事件不包含轮次或步骤位置。
- 缓存归服务实例所有。重新加载插件会清空它。

</details>
