/**
 * Detached Session fixture for the external ACP agent tests.
 *
 * alpha.4 builds a Session from a data provider, so a fixture awaits one
 * Memory-backed log instead of the removed `Session.create`.
 */
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { onTestFinished } from 'vitest'
import { acpRecords } from '../src/records.ts'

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

/**
 * Mount the same host-only projection for appended and replayed ACP records.
 * @param id - fixture identity.
 * @param seed - original log for a cold replay.
 * @returns the detached Session and a reader bound to that exact instance.
 */
export async function recordedSession(id: string, seed: readonly SessionEvent[] = []) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  const handle = await ctx.sessionProjections.register(acpRecords)
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>(id), seed })
  return { session, read: handle.readerFor(session) }
}
