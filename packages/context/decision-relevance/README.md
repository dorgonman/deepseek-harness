---
description: "Model-judged tool-output relevance for deployments composing a Decision route: choosing whether irrelevant tool results should leave the request, or debugging why a tool result was elided."
kind: "package-reference"
---

# @deepseek-ai/dsh-context-decision-relevance

English | [中文](README.zh.md)

## Summary

The `decisionRelevance` service is off by default. A caller can ask it to replace irrelevant tool results with a short marker for one outbound request. A separate Decision model scores the results. Errors, uncertainty and cancellation preserve the original content. The session log keeps the original messages.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mounting this plugin exposes `ctx.decisionRelevance.project()`. Only a caller that invokes it and uses the returned messages changes its outbound request. Mounting it alone does not enable automatic filtering.

### Smallest working composition

The service requires the LLM runtime and a live session store. In a composition with those services and a registered Decision provider, configure the plugin with an explicit route.

```yaml
- name: '@deepseek-ai/dsh-context-decision-relevance'
  config:
    mode: 'on'
    provider: 'my-decision-provider'
    model: 'my-decision-model'
```

Set `provider` and `model` together. A partial pair fails configuration validation. With both absent, the service stays inactive. When `mode` is `on` and a caller requests filtering, the configured provider receives a bounded copy of the latest user text and one candidate result per evaluation. Its configured endpoint may be remote. Set `mode: off` to stop these calls. This leaves ordinary conversation traffic and existing session records unchanged.

### What gets considered

The service considers tool results in message order.

- Failed results and results containing non-text blocks stay intact.
- Text must reach `minCandidateChars` and exceed the length of the replacement marker.
- At most `maxCandidatesPerRequest` new evaluations run per request. Further unevaluated results stay intact.

The service reuses successful judgments by result message ID within the same live session and durable goal. A change of goal invalidates that cache. Request-only goals have no persistent identity and bypass reuse.

### Setting the thresholds

All settings are optional; the generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-context-decision-relevance) is the exhaustive source.

| Field | Default | Meaning |
|---|---|---|
| `mode` | `off` | `off` disables the feature; `on` applies validated selections to the outbound projection. |
| `provider` | unset | Canonical provider of the Decision route. |
| `model` | unset | Canonical model of the Decision route. |
| `retainThreshold` | `0.6` | Relevance score required to retain a tool result. |
| `uncertaintyMargin` | `0.1` | Half-width of the band around `retainThreshold` that counts as uncertain. |
| `maxCandidatesPerRequest` | `4` | Maximum candidates evaluated per request. |
| `minCandidateChars` | `512` | Minimum text size, in Unicode code points, before a result is eligible. |
| `maxInputChars` | `4096` | Unicode code-point limit applied separately to the goal and candidate. |
| `timeoutMs` | `15000` | End-to-end deadline for one evaluation. |
| `elisionText` | built-in | Replacement text for an elided body. |

Elision requires a valid `no` label and a relevance score below `retainThreshold - uncertaintyMargin`. A score at or above `retainThreshold + uncertaintyMargin` retains the result. Uncertain or malformed verdicts also retain it. Unknown settings fail validation.

### When judgments run

A caller passes the resolved message list, live session ID, conversation route and cancellation signal to `project()` before dispatch. The service uses its own configured route for each evaluation and leaves the conversation model, sampling and tools unchanged.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the filter; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The filter is built on four commitments:

- **Original messages remain available.** Only the returned projection changes, preserving message and tool-call IDs.
- **Independent route.** Each evaluation uses `prepareCall` for the configured provider and model. A readout naming a different model is rejected.
- **Failure handling.** Transport errors, incomplete output and malformed readouts keep the result. Caller cancellation discards the projection.
- **Session records.** A completed pass with candidates and a goal records `context/decision-relevance` before returning. It includes the conversation route, whether any result changed and per-candidate IDs, size, requested route, disposition and reason. Valid scores include served metadata. Deleting the session removes these records with its history.

### Evaluation mechanics

Each request uses purpose `decision-relevance`, an output cap of one token, zero temperature and a deadline combined with caller cancellation. The text contains `Goal:`, the bounded goal, `Tool result:`, the bounded candidate and `Is this tool result relevant to the goal?`. The adapter must return a complete `kinf.decision.v1` readout with `label_scores`, the requested model, served identity and finite yes/no scores in `[0, 1]`. See [`src/index.ts`](src/index.ts).

### Source map

The npm package includes the source exported under `./src/*` and the generated declaration and JavaScript source maps.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `DecisionRelevanceFilter` service, `project`, readout parsing |
| [`src/config.ts`](src/config.ts) | Defaults, sparse-config validation, code-point bounding |
| [`src/types.ts`](src/types.ts) | `DecisionRelevanceConfig`, `ResolvedConfig`, `RelevanceJudgment`, `ProjectionResult` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The runtime owns provider dispatch. The calling plugin decides whether to use the projected messages.

- [LLM runtime](../../llm/llm/README.md) — prepared calls and provider dispatch.
- [Session](../../core/session/README.md) — message identity and durable events.
- [Compaction](../../../docs/subsystems/compaction.md) — checkpointing conversation history.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-context-decision-relevance) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Elided tool result

#### What the model sees

For one request, an irrelevant tool result's body is replaced by `elisionText`. The message keeps its identity, its `tool` role, and its tool-call correlation, so the assistant's earlier call still resolves; only the text is gone. Relevant, uncertain, and failed results are sent unchanged.

#### Token effect

Each elided result costs `elisionText` instead of its original body, and each evaluated candidate costs one bounded one-token Decision call on the Decision route. A request with no eligible candidate makes no Decision call at all.

#### KV Cache effect

Elision changes the prompt at the first modified result. A new goal or a different judgment can change that prefix again.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when filtering is a poor fit or needs special care; they are the current package constraints.

- **Relevance is judged per result, not per span** — a result that is half still-relevant is elided or retained whole; partial selection does not ship.
- **The goal is the latest user message** — the prompt states the most recent user text as the goal, so a result that serves an older standing instruction may be judged irrelevant.
- **Character bounds are not token bounds** — `minCandidateChars` and `maxInputChars` are Unicode code points; provider token density varies, so the token meter remains the authority on request pressure.
- **No fallback route** — when the configured Decision route fails, content is retained; the filter never substitutes another Decision model.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative; shipped behavior lives in the sections above, the package code, and the linked Agent Notes.

- The caller supplies the conversation route. The event has no turn or step position.
- The cache belongs to the service instance. Reloading the plugin clears it.

</details>
