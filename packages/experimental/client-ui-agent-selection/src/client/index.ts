/**
 * Agent selection plugin, browser half — the composer's agent picker, beside
 * the model seat.
 *
 * The plugin registers the `agent` dictionaries, mounts the `acpAgents` Remote
 * namespace the Host serves, and registers the picker into the composer's
 * `conversation.input.right` slot. The picker reads the per-session agent
 * directory the resolver owns: the roster of selectable agents, the agent the
 * Session is bound to, and the selection that commits a new binding.
 */
// Type-only: the locale plugin's Context merge (`ctx.locale`).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the slot registry merge (`ctx.slots`) and the locale namespace table.
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: the `conversation.input.right` slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import agentRemote from '@deepseek-ai/dsh-acp-agent/remote'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'
import { AgentDirectoryResolver } from './service.ts'
import type { AgentSelectInjected } from './slots.ts'
import { AgentSelect } from './AgentSelect.tsx'

export type { AgentDirectoryState } from './directory.ts'
export type { AgentSelectInjected } from './slots.ts'
export type { AgentKey } from './locales.ts'

/** Dictionary namespace owned by this plugin. */
const NS = 'agent'

/**
 * Required services: the locale registry, the Remote carrier, the Session
 * registry, and the slot registry.
 */
export const inject = ['locale', 'remote', 'sessions', 'slots']

/**
 * Client plugin body: register the `agent` dictionaries, mount the
 * `acpAgents` Remote namespace, provide the per-session agent directories, and
 * register the composer picker.
 * @param ctx - client root context.
 * @returns the disposer of the mounted Remote namespace.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'client-ui-agent-selection: dictionaries')
  const unmount = await ctx.remote.$mount(agentRemote)
  const resolver = ctx.plugin(AgentDirectoryResolver)
  const ui = ctx.inject(['slots', 'agentDirectories'], (scope: ClientContext) => {
    scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right',
      id: 'agent-select',
      locale: NS,
      inject: (sessionId): AgentSelectInjected => {
        const directory = scope.agentDirectories.directoryFor(sessionId)
        return {
          directory: directory.store,
          load: () => { directory.load().catch(() => { /* surfaced on the store */ }) },
          select: agentId => directory.choose(agentId),
        }
      },
    }, AgentSelect))
  })
  const dispose = async (): Promise<void> => {
    await ui.dispose()
    await resolver.dispose()
    await unmount()
  }
  try {
    await resolver
    await ui
  } catch (error: unknown) {
    await dispose()
    throw error
  }
  return dispose
}
