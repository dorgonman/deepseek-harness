---
description: "Choose a Session agent in the composer and diagnose a missing ACP directory or a refused binding."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-agent-selection

English | [中文](README.zh.md)

## Summary

Use the composer to choose which agent handles a Session before its first turn. The picker displays the roster and the current binding supplied by the Host. If the Host refuses a selection, the picker keeps the current binding and shows the reason.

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

Include this plugin in a Web composition with the [ACP agent service](../acp-agent/README.md) and the composer. The package uses the locale, Remote, Session and slot services. Add this row to the composition's `cordis.yml`. The picker has no configuration fields.

```yaml
- name: '@deepseek-ai/dsh-client-ui-agent-selection'
```

Open the agent selector in a new Session and choose an entry. If the Host reports `acp-agent/locked`, start a new Session to use another agent. For `client-ui-agent-selection/unavailable`, verify that the Host provides the `acpAgents` namespace.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Session binding and error handling</summary>

The [client plugin](src/client/index.ts) mounts the Remote namespace and registers `agent-select` in `conversation.input.right`. The [resolver](src/client/service.ts) shares one [directory](src/client/directory.ts) per Session binding. If the Session has no scope or binding, the resolver throws `AgentDirectoryError` with code `AGENT_DIRECTORY_SESSION_UNAVAILABLE` before making a Remote call. Loading calls `list()` followed by `binding(sessionId)`. Choosing an agent calls `select(sessionId, agentId)` and displays the binding returned by the Host.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [ACP agent](../acp-agent/README.md) describes the roster, binding rules and turn owner.
- [ACP](../../acp/acp/README.md) describes how a turn crosses the protocol boundary.
- [Architecture](../../../docs/architecture.md) explains Host and Client composition.

-----

<a id="model-experience"></a>
## Model Experience

### Agent selection

#### What the model sees

The picker calls `acpAgents.select(sessionId, agentId)` to bind an agent. The call sends no prompt. The bound agent handles subsequent turns under its own request policy.

#### Token effect

Roster and binding operations use the Host service without generating model tokens.

#### KV Cache effect

The picker creates no inference request and carries no model cache across agents.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Roster availability** — a missing Host namespace produces an error. The picker cannot discover other agents on its own.
- **Binding lifetime** — once the first turn starts, the Host keeps the existing agent for that Session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Verification for maintainers</summary>

The [directory tests](tests/agent-directory.client.spec.ts) cover successful and refused selections. The [resolver tests](tests/agent-resolver.client.spec.ts) cover the Session id sent to the Host and unavailable namespace handling.

</details>
