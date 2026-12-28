/** Detached Sessions backed by the in-memory data service. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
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
  return createUnpublishedSession(ctx, { id: SessionId(id) })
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
  const session = await createUnpublishedSession(ctx, { id: SessionId(id), seed })
  return { session, read: handle.readerFor(session) }
}

/**
 * Create a test agent on the same Memory provider as its registered projections.
 * @param ctx - test context with the Memory provider.
 * @param id - Session id.
 * @returns an unpublished agent with empty queues.
 */
export async function stubAgent(ctx: Context, id: string): Promise<Agent> {
  const session = await createUnpublishedSession(ctx, { id: SessionId(id) })
  return {
    id: session.id,
    session,
    options: {},
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {},
    wake: () => {},
    steer: () => {},
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}
