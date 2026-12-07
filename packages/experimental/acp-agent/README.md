---
description: "Run a Session's turns on an external ACP agent and bind that agent to the Session."
kind: "package-reference"
---

# @deepseek-ai/dsh-acp-agent

English | [中文](README.zh.md)

## Summary

Run a Session's turns on an external ACP agent instead of the harness's own model loop. The service publishes the roster of selectable agents — the harness's own `native` agent and the configured external agent — binds a Session to one of them, and registers a turn owner that hands the Session's turns to that agent over ACP. The external agent owns its own reasoning loop; the harness records what it reports as the Session's own events and never runs a tool on its behalf.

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

Mount the plugin with the endpoint of the external ACP agent and the identity it is selected by.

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

| Field | Default | Meaning |
|---|---|---|
| `endpoint` | — | The ACP endpoint URL of the external agent |
| `headers` | — | Headers sent with every request to the endpoint |
| `id` | `vela` | The identity the external agent is selected by |
| `name` | `Vela` | The display name of the external agent |
| `provider` | `vela` | The provider route recorded on the external agent's messages |
| `model` | `vela` | The model id recorded on the external agent's messages |
| `permission` | `reject` | How permission requests from the external agent are answered |

The service exposes three Remote calls under `ctx.acpAgents`: `list` returns the roster of selectable agents, `binding` returns the agent one Session is bound to, and `select` binds a Session to one entry of the roster.

The roster holds the harness's own `native` agent first and the configured external agent second. The external entry carries the configured `name`, and the configured `provider` and `model` when they are set.

Selecting an agent binds the Session to it. A Session that already started a turn keeps the agent it started with, and the selection fails with `acp-agent/locked`; an identity outside the roster fails with `acp-agent/not-found`. Binding a Session to `native` returns it to the harness's own model loop.

The binding and the external session reference are plugin records in the Session log: `plugin:acp-agent/binding` names the bound agent, and `plugin:acp-agent/external-session` holds the opaque reference that recovers the external session. The latest binding record wins, and a record that names no agent returns the Session to the native model loop. The external agent owns its own session; the harness stores only the reference that recovers it.

The external agent owns its own reasoning loop. The harness claims the pending input, submits it as one ACP prompt, and records what the external agent reports as the Session's own events: the assistant messages, the tool calls it reported, and the single terminal turn event. The harness never runs a tool on the external agent's behalf; a reported tool call is recorded, not executed.

The prompt carries text blocks only. A claimed message that holds any other kind of block ends the turn with an error instead of sending an unsupported prompt.

The permission policy answers the external agent's permission requests, and it defaults to `reject`: every request is cancelled, so the external agent runs without tools. `allow` grants the first one-shot or always-allow option the external agent offers. The harness never widens the external agent's own tool policy.

A transport that dies before the external agent answers ends the turn as interrupted. A turn the harness cancels ends as an aborted turn with a user cause, and the external agent is asked to stop.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The agent registry owns the seam that hands a Session's turns to an owner other than the native model loop: `setTurnOwner` registers the owner for one live agent and returns the disposer that restores the native owner, and `turnOwnerOf` reads it. The loop consults that owner before it opens a turn; a registered owner replaces the native loop for the turns that open afterwards, and the native execution continues until the binding is committed. The owner is dropped when the agent leaves the registry, so a later agent with the same identity starts on the native loop again.

The service attaches an owner to an agent whose Session is bound to the external agent and detaches it from every other agent. The owner is created with the endpoint, the headers, the permission policy, and the working directory the Session records.

The turn owner opens one translator per turn, starts the turn and its step in it, and submits the claimed input as one ACP prompt. Every session update the external agent reports becomes the Session's own events, and the prompt response settles the turn with the reason the external agent reported. A cancellation settles the turn before the external agent answers, and the abandoned prompt keeps its own rejection handled. A transport that dies first settles the open turn as interrupted, and the failure reaches the agent through the `agent/error` event.

The session owner owns the connection to the external agent: it negotiates the protocol version, creates the external session, and records the opaque reference that recovers it. A Session that already reached the external agent loads the recorded session instead of creating a second one. Closing the owner closes the transport, and the external agent keeps its own persistent state.

The ACP client owns the transport and the remote session identity; the updates that arrive before the identity is known are held and delivered in order once it is.

| Source | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Roster, binding, and selection remotes; turn owner attachment |
| [`src/types.ts`](src/types.ts) | Configuration, roster types, and plugin record names |
| [`src/records.ts`](src/records.ts) | Reading the bound agent and the external session reference from the log |
| [`src/acp-client.ts`](src/acp-client.ts) | ACP connection over Streamable HTTP, prompt submission, and permission answers |
| [`src/session-owner.ts`](src/session-owner.ts) | External session ownership and the persistence of its opaque reference |
| [`src/turn-owner.ts`](src/turn-owner.ts) | Turn ownership and the translation of the reported turn |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [ACP server and client-side translator](../../acp/acp/README.md) — the ACP surface and the turn translator this package reuses.
- [Agent registry](../../core/agent/README.md) — the turn owner seam and the agent lifecycle.
- [Agent loop](../../core/agent-loop/README.md) — how a registered turn owner replaces the native model loop.
- [Experimental packages](../README.md) — what experimental status means for this package.

-----

<a id="model-experience"></a>
## Model Experience

### External agent turns

#### What the model sees

A Session bound to the external agent sends no model request through the harness. The external agent's replies reach the Session as the assistant messages the translator commits, and each of them records the configured `provider` and `model` as its source. The harness's own system prompt, tools, and model selection never enter that conversation.

#### Token effect

The package adds no tokens to a harness model request. The external agent's own inference happens outside the harness, so its tokens are not measured by the harness's token meter.

#### KV Cache effect

The package makes an independent model request, so no request prefix is shared with the harness's own model loop. The recorded assistant messages grow the Session's context exactly as the native loop's messages do.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Text-only prompts** — the prompt the harness sends carries text blocks only; an image or file block in the claimed input ends the turn with an error.
- **One external agent per deployment** — the roster holds the harness's own agent and the single configured external agent, so a deployment selects between those two.
- **The external agent's own tool policy** — the harness answers permission requests with the configured policy and never widens what the external agent may do; a tool call the external agent reports is recorded, not executed by the harness.
- **The binding is fixed after the first turn** — a Session that already started a turn keeps its agent, and a different binding needs a new Session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
