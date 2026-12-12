/** Opt-in tool-free composition for a Chat preset. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

/** Cordis plugin name. */
export const name = 'chat-only-tool-registry'
/** Scoped tool registrations and root selection. */
export const inject = ['tools']

/**
 * Mask inherited tool guidance and select a root with no per-Agent grants.
 * Even a tool registered directly on a later Agent stays unavailable to calls.
 * @param ctx - preset scope. An unscoped installation fails before selecting a root.
 */
export function apply(ctx: Context): void {
  ctx.tools.restrict({ allow: [] })
  ctx.tools.setRoot(new AgentToolRegistry())
}
