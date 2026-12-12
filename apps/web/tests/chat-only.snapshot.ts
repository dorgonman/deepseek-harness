/** A text-only Session keeps the ordinary coding preset and resident summary command available. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { fixtureUserPrompts, launchWebScaffold, webSnapshotMode } from './scaffold.ts'

const directory = fileURLToPath(new URL('../../../snapshots/web/chat-only/', import.meta.url))
const fixture = join(directory, 'session.v4.jsonl')
const overlay = fileURLToPath(new URL('../../cli/config/examples/kinf-chat-only.overlay.yml', import.meta.url))

it.skipIf(webSnapshotMode() === 'record')('offers Chat only alongside coding presets and logs a request without tools', async () => {
  const scaffold = await launchWebScaffold({ extraOverlayPath: overlay, replayFixture: fixture })
  const { ctx } = scaffold
  onTestFinished(() => scaffold.close())
  const { presets: roster } = await ctx.agentPresets.remoteExportList()
  expect(roster.map(row => row.id).sort()).toEqual(['chat-only', 'cordis', 'minimal', 'ptc', 'standard'])
  expect(roster.filter(row => row.broken !== undefined)).toEqual([])
  expect(ctx.agentPresets.defaultId).toBe('standard')
  expect(roster.find(row => row.id === 'chat-only')).toMatchObject({ name: 'Chat only', isDefault: false })
  const selection = ctx.agentDefaultModel.currentSelection()
  const requests: GenerateOptions[] = []
  ctx.on('llm/stream', (options, next) => {
    requests.push(options)
    return next()
  })
  const chat = await ctx.agents.create({
    sessionId: brandString<SessionId>('chat-only-replay'),
    meta: { cwd: scaffold.workspaceCwd, agentPreset: 'chat-only' },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    setup: agentCtx => ctx.agentPresets.mount(agentCtx, 'chat-only').then(() => undefined),
  })
  onTestFinished(() => chat.dispose())
  const coding = await ctx.agents.create({
    sessionId: brandString<SessionId>('coding-beside-chat'),
    meta: { cwd: scaffold.workspaceCwd, agentPreset: 'standard' },
    setup: agentCtx => ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
  })
  onTestFinished(() => coding.dispose())
  expect(ctx.tools.get('read', coding.agent)).toBeDefined()
  expect(ctx.tools.getAll(chat.agent)).toEqual([])
  expect(ctx.commands.find(chat.agent, 'compact')).toBeDefined()
  const prompts = fixtureUserPrompts(await readFile(fixture, 'utf8'))
  expect(prompts).toHaveLength(1)
  chat.agent.followup(createUserMessage({
    content: [{ type: 'text', text: prompts[0]! }], source: { kind: 'user' },
  }))
  await chat.agent.whenIdle()
  expect(requests).toHaveLength(1)
  expect(requests[0]?.tools).toBeUndefined()
  expect(chat.agent.session.requestHeader()).toBeDefined()
  expect(chat.agent.session.requestHeader()?.tools).toBeUndefined()
  expect(ctx.tools.get('read', coding.agent)).toBeDefined()
  expect(ctx.agentDefaultModel.currentSelection()).toEqual(selection)
})
