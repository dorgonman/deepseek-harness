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

This optional plugin is off by default. Mount it with the endpoint of the external ACP agent and its display identity.

```yaml
- name: '@deepseek-ai/dsh-acp-agent'
  config:
    endpoint: 'https://acp.example.com/agents/vela'
    headers: {}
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

When you select the external agent and send a turn, the Host sends the working directory and any saved external session ID to the configured endpoint to create or resume the conversation. It uses the Session directory when recorded and the Host process directory otherwise. It sends the claimed text blocks as one prompt and includes the configured headers on requests. A non-text block interrupts the turn before dispatch. Choose `native` before the first turn or start a new native Session to keep subsequent prompts local to the native loop. Removing the plugin stops its connections. It does not erase the Session log or delete the external conversation.

The default `reject` cancels each ACP permission request. With `allow`, the Host selects the first offered one-shot or persistent grant for the active session. It cancels requests for other sessions or without either option. This policy controls permission replies. The external agent decides which actions require permission.

A transport that dies before the external agent answers ends the turn as interrupted. A turn the harness cancels ends as an aborted turn with a user cause, and the external agent is asked to stop.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The agent registry owns the seam that hands a Session's turns to an owner other than the native model loop: `setTurnOwner` registers the owner for one live agent and returns the disposer that restores the native owner, and `turnOwnerOf` reads it. The loop consults that owner before it opens a turn; a registered owner replaces the native loop for the turns that open afterwards, and the native execution continues until the binding is committed. The owner is dropped when the agent leaves the registry, so a later agent with the same identity starts on the native loop again.

The service attaches an owner to an agent whose Session is bound to the external agent and detaches it from every other agent. The owner is created with the endpoint, the headers, the permission policy, and the working directory the Session records.

Each attached agent reuses one translator so stream revisions increase across turns. The owner opens the turn, claims input before the step starts, and records the messages in order. It translates text, reasoning and tool updates, then settles the turn once. Cancellation during submission requests a stop and rejects with `AbortError` (`ABORTED`). A transport failure interrupts the turn and reports `agent/error`. A closed connection raises `ACP_AGENT_CONNECTION_CLOSED`, and a non-text prompt raises `ACP_AGENT_UNSUPPORTED_PROMPT_BLOCK`.

The session owner initializes the connection, creates or loads the external session, and records the new reference after successful creation. Closing the owner disconnects the transport.

The ACP client owns the transport and the remote session identity; the updates that arrive before the identity is known are held and delivered in order once it is.

| Source | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Roster, binding, and selection remotes; turn owner attachment |
| [`src/types.ts`](src/types.ts) | Configuration, roster and plugin record types |
| [`src/records.ts`](src/records.ts) | Plugin record names and the projection of the binding and session reference |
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

The Host sends ACP prompts to a separate agent. The native model loop cannot reuse the external agent's request cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Text-only prompts** — the prompt the harness sends carries text blocks only; an image or file block in the claimed input ends the turn with an error.
- **One external agent per deployment** — the roster holds the harness's own agent and the single configured external agent, so a deployment selects between those two.
- **External tools** — the Host records reported tool calls. Rejecting permission requests cannot prevent an external agent from using tools that need no permission.
- **The binding is fixed after the first turn** — a Session that already started a turn keeps its agent, and a different binding needs a new Session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
