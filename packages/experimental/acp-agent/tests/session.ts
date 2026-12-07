/**
 * Detached Session fixture for the external ACP agent tests.
 *
 * alpha.4 builds a Session from a data provider, so a fixture awaits one
 * Memory-backed log instead of the removed `Session.create`.
 */
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { onTestFinished } from 'vitest'

/**
 * Build one detached session whose log the test commits records into.
 * @param id - the session identity.
 * @returns the writable session, with seq 0 and no events.
 */
export async function makeSession(id: string): Promise<Session> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id: brandString<SessionId>(id) })
}
