/** Failures owned by the external ACP agent integration. */

import { HarnessError } from '@deepseek-ai/dsh-llm'

type AcpAgentErrorCode = 'ACP_AGENT_CONNECTION_CLOSED' | 'ACP_AGENT_UNSUPPORTED_PROMPT_BLOCK'

/** The external connection cannot carry the requested prompt. */
export class AcpAgentError extends HarnessError {
  override readonly code: AcpAgentErrorCode

  constructor(message: string, code: AcpAgentErrorCode) {
    super(message, code)
    this.name = 'AcpAgentError'
    this.code = code
  }
}
