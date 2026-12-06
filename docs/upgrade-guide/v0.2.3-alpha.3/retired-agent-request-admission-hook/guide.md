---
kind: upgrade-guide
description: "Plugins must remove the retired agent/request-admission hook and its payload types."
---

# Remove the retired `agent/request-admission` hook

English | [中文](guide.zh.md)

## Change

The fork's model-switch admission hook ceased to run when the 0.2.3 port removed its dispatch. The agent package now removes the obsolete event declaration and its `PendingAgentRequest` and `PendingRequestReplacement` types.

## Migration

1. Remove plugin listeners for `agent/request-admission` and imports of its two payload types.
2. Run the plugin's TypeScript build to confirm it has no references to the retired hook.
