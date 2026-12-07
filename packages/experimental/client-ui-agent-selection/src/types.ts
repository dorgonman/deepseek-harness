/**
 * Wire contract of the `acpAgents` Remote namespace.
 *
 * `@deepseek-ai/dsh-acp-agent` owns the contract: its Host service declares the
 * endpoints and the Typert generator emits its `./remote` contribution. This
 * package names the owner's shapes, so the picker, the generated contribution
 * and the package's consumers read one contract.
 *
 * @module @deepseek-ai/dsh-client-ui-agent-selection/types
 */

export type {
  AcpAgentBinding,
  AcpAgentDescriptor,
  AcpAgentRoster,
} from '@deepseek-ai/dsh-acp-agent/types'
