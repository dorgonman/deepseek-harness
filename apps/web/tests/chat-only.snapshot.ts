/** A text-only Session keeps the ordinary coding preset and resident summary command available. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { fixtureUserPrompts, launchWebScaffold, selectedSessionFixture, webSnapshotMode } from './scaffold.ts'

const directory = fileURLToPath(new URL('../../../snapshots/web/chat-only/', import.meta.url))
const fixture = join(directory, 'session.v4.jsonl')
const overlay = fileURLToPath(new URL('../../cli/config/examples/kinf-chat-only.overlay.yml', import.meta.url))

it.skipIf(webSnapshotMode() === 'record')('admits manual Chat and a Standard tool round trip only on fresh owner turns', async () => {
  const foreground = { provider: 'kinf-litellm', model: 'chat-foreground' }
  // Keep the 32K foreground switch under Standard's real pressure check. Its
  // default 16K summary minimum cannot fit above this model's 24,320-token trigger.
  const standard = fileURLToPath(new URL('../../../packages/bundle/web-app/presets/standard.patch.yml', import.meta.url))
  const row = composeEntries([loadOverlayPatches('Chat foreground fixture', standard)]).find(entry => entry.id === 'preset-standard')
  if (row === undefined) throw new Error('Missing Standard preset')
  const config = row.config as { plugins: { id?: string; config?: { id?: string; config?: unknown }[] }[] }
  const basic = config.plugins.find(plugin => plugin.id === 'compaction')?.config?.find(plugin => plugin.id === 'compaction-basic')
  if (basic === undefined || basic.config !== undefined) throw new Error('Expected Standard basic compaction with default settings')
  basic.config = { modelPolicies: [{ ...foreground, maxTokens: 2048 }] }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-chat-foreground-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const policy = join(dir, 'foreground.patch.yml')
  await writeFile(policy, stringifyEntryYaml([{ id: row.id, config }], { lineWidth: -1 }))
  const scaffold = await launchWebScaffold({ extraOverlayPath: [overlay, policy] })
  onTestFinished(() => scaffold.close())
  const { ctx } = scaffold
  interface WireRequest {
    model: string
    extra_headers?: Record<string, string>
    messages: { role: string; content?: unknown; tool_call_id?: string }[]
    tools?: { function: { name: string } }[]
  }
  const requests: WireRequest[] = []
  const file = 'foreground-note.txt'
  const marker = randomUUID()
  await writeFile(join(scaffold.workspaceCwd, file), marker, { flag: 'wx' })
  const readReady = Promise.withResolvers<() => void>()
  let issued = false
  const server = createServer((request, response) => {
    if (request.url === '/v1/observations') {
      response.writeHead(503).end()
      return
    }
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      const input = JSON.parse(body) as WireRequest
      requests.push(input)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (input.model === foreground.model && !issued) {
        issued = true
        const call = {
          index: 0, id: 'call_read_0', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ file_path: file }) },
        }
        const event = { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] }
        readReady.resolve(() => { response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`) })
        return
      }
      response.end('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing test listener')
  const apiKeyEnv = credentialRef('MANUAL_CHAT_FIXTURE_KEY')
  await ctx.credentials.set(apiKeyEnv, randomUUID())
  const selected = { provider: 'kinf-litellm', model: 'text-only' }
  await ctx.settings.update('llm-pi-ai', { providers: { [selected.provider]: {
    baseURL: `http://127.0.0.1:${String(address.port)}/v1`, api: 'openai-completions', apiKeyEnv,
    retryPolicy: { mode: 'normal', maxRetries: 0 },
    models: [
      { id: 'ordinary', input: ['text'], contextWindow: 98304, maxTokens: 512 },
      { id: selected.model, manualChatOnly: true, input: ['text'], contextWindow: 98304, maxTokens: 512 },
      {
        id: foreground.model, foregroundTools: true, manualChatTimeoutMs: 14_700_000,
        input: ['text'], contextWindow: 32768, maxTokens: 256, reasoningEfforts: false,
      },
    ],
  }, 'kinf-resident-summary': {
    baseURL: `http://127.0.0.1:${String(address.port)}/v1`, api: 'openai-completions', apiKeyEnv,
    kinfResidentInstance: 'fixture', models: [{ id: 'chat-fixture', input: ['text'], contextWindow: 32768, maxTokens: 256 }],
  } } })
  const prior = ctx.agentDefaultModel.currentSelection()
  async function rpc(method: string, request: Record<string, unknown>) {
    const response = await scaffold.hostFetch(`/api/session/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: `session/${method}`, payload: { args: { request } } }),
    })
    expect(response.ok).toBe(true)
    return (await response.json() as { result: { ok: boolean; value?: { sessionId?: string } } }).result
  }
  const prompt = (sessionId: SessionId) => rpc('prompt', {
    sessionId, mode: 'queue', content: [{ type: 'text', text: 'Greet me.' }], requestId: randomUUID(),
  })
  for (const agentPreset of ['standard', 'chat-only']) {
    const created = await rpc('create', { cwd: scaffold.workspaceCwd, agentPreset })
    if (created.value?.sessionId === undefined) throw new Error('Missing test Session')
    const sessionId = brandString<SessionId>(created.value.sessionId)
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) throw new Error('Missing test Agent')
    agent.model.select(selected)
    const before = agent.session.seq
    expect(await prompt(sessionId)).toMatchObject({ ok: false, error: { code: 'session/manual-chat-required' } })
    expect(agent.session.seq).toBe(before)
    expect(await rpc('selectModel', { sessionId, ...selected, persistDefault: true })).toMatchObject({ ok: true })
    if (agentPreset === 'standard') {
      expect(await prompt(sessionId)).toMatchObject({ ok: false, error: { code: 'session/manual-chat-required' } })
      expect(agent.session.seq).toBe(before)
      continue
    }
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Automated input' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(requests).toHaveLength(0)
    expect(await prompt(sessionId)).toMatchObject({ ok: true })
    await agent.whenIdle()
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ model: selected.model })
    expect(requests[0]).not.toHaveProperty('tools')
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant' })
  }
  const created = await rpc('create', { cwd: scaffold.workspaceCwd, agentPreset: 'standard' })
  if (created.value?.sessionId === undefined) throw new Error('Missing Standard Session')
  const sessionId = brandString<SessionId>(created.value.sessionId)
  const agent = ctx.agents.get(sessionId)
  if (agent === undefined) throw new Error('Missing Standard Agent')
  // Switch an existing Standard conversation without editing its history.
  expect(await rpc('selectModel', {
    sessionId, provider: foreground.provider, model: 'ordinary', persistDefault: false,
  })).toMatchObject({ ok: true })
  expect(await prompt(sessionId)).toMatchObject({ ok: true })
  await agent.whenIdle()
  expect(requests).toHaveLength(2)
  expect(requests[1]?.model).toBe('ordinary')
  const history = agent.session.deriveMessages()
  expect(history.at(-1)).toMatchObject({ role: 'assistant' })
  agent.model.select(foreground)
  expect(await prompt(sessionId)).toMatchObject({ ok: false, error: { code: 'session/foreground-selection-required' } })
  expect(await rpc('selectModel', { sessionId, ...foreground, persistDefault: true })).toMatchObject({ ok: true })
  expect(await prompt(sessionId)).toMatchObject({ ok: true })
  // Hold the first model response until every follow-up is in the real Inbox.
  const releaseRead = await Promise.race([readReady.promise, agent.whenIdle()])
  if (releaseRead === undefined) {
    const reason = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason
    const code = reason?.kind === 'error' ? reason.error.code : reason?.kind ?? 'missing turn/end'
    throw new Error('The foreground request never reached the model (' + code + ')')
  }
  const send = (text: string, mode: 'queue' | 'steer', requestId = randomUUID()) => rpc('prompt', {
    sessionId, mode, content: [{ type: 'text', text }], requestId,
  })
  const queued = () => agent.inbox.nextTurn.at(-1)?.id
  const update = (action: Record<string, unknown>) => rpc('updateQueue', { sessionId, itemId: queued(), action })
  const first = randomUUID()
  try {
    const results = await Promise.all([
      send('First steer', 'steer', first), send('First steer', 'steer', first),
      send('Second steer', 'steer'), send('Next turn', 'queue'),
    ])
    for (const result of results) expect(result).toMatchObject({ ok: true })
    expect(agent.inbox.nextStep).toHaveLength(2)
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(await send('Discard this', 'queue')).toMatchObject({ ok: true })
    expect(await update({ kind: 'remove' })).toMatchObject({ ok: true })
    expect(await send('Before edit', 'queue')).toMatchObject({ ok: true })
    expect(await update({ kind: 'edit', content: [{ type: 'text', text: 'Promoted steer' }] })).toMatchObject({ ok: true })
    expect(await update({ kind: 'steer' })).toMatchObject({ ok: true })
    expect(await send('Last turn', 'queue')).toMatchObject({ ok: true })
    expect(agent.inbox.nextStep).toHaveLength(3)
    expect(agent.inbox.nextTurn).toHaveLength(2)
    expect(requests).toHaveLength(3)
  } finally {
    releaseRead()
  }
  await agent.whenIdle()
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  expect(end?.data.reason).toEqual({ kind: 'completed' })
  expect(requests).toHaveLength(6)
  const steps = requests.slice(2)
  const scopes = steps.map(r => r.extra_headers?.['X-Kinf-Prompt-Scope'])
  expect(scopes[0]).toMatch(/^[0-9a-f]{64}$/)
  expect(new Set(scopes).size).toBe(1)
  expect(new Set(steps.map(r => r.extra_headers?.['X-Request-ID'])).size).toBe(4)
  for (const [i, input] of steps.slice(1).entries()) {
    const previous = steps[i]!
    expect(isDeepStrictEqual(input.tools, previous.tools)).toBe(true)
    expect(isDeepStrictEqual(input.messages.slice(0, previous.messages.length), previous.messages)).toBe(true)
    expect(input.messages[previous.messages.length]?.role).toBe('assistant')
  }
  const usersAt = (index: number) => requests[index]?.messages.filter(m => m.role === 'user').map(m => m.content)
  const steering = usersAt(3)?.slice(-3)
  expect(steering).toEqual(expect.arrayContaining(['First steer', 'Second steer', 'Promoted steer']))
  expect(usersAt(4)?.at(-1)).toBe('Next turn')
  expect(usersAt(5)?.slice(-2)).toEqual(['Next turn', 'Last turn'])
  expect(usersAt(5)).not.toContain('Discard this')
  expect(usersAt(5)).not.toContain('Before edit')
  expect(agent.inbox.nextTurn).toHaveLength(0)
  expect(agent.inbox.nextStep).toHaveLength(0)
  expect(await send('First steer', 'steer', first)).toMatchObject({ ok: true })
  await agent.whenIdle()
  expect(requests[2]?.tools?.map(tool => tool.function.name)).toContain('read')
  expect(JSON.stringify(requests[2])).not.toContain(marker)
  for (const input of requests.slice(2, 4)) {
    expect(input.model).toBe(foreground.model)
    const users = input.messages.filter(message => message.role === 'user')
    expect(users.length).toBeGreaterThan(0)
    expect(users.every(message => typeof message.content === 'string')).toBe(true)
  }
  const result = requests[3]?.messages.find(message => message.role === 'tool')
  expect(result?.tool_call_id).toBe('call_read_0')
  expect(typeof result?.content).toBe('string')
  expect(result?.content).toContain(marker)
  expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Automatic' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect(requests).toHaveLength(6)
  expect(await prompt(sessionId)).toMatchObject({ ok: true })
  await agent.whenIdle()
  expect(requests).toHaveLength(7)
  expect(agent.session.deriveMessages().slice(0, history.length)).toEqual(history)
  expect(ctx.agentDefaultModel.currentSelection()).toEqual(prior)
})

it.skipIf(webSnapshotMode() === 'record')('offers Chat only alongside coding presets and logs a request without tools', async () => {
  const scaffold = await launchWebScaffold({ extraOverlayPath: overlay, replayFixture: fixture })
  const { ctx } = scaffold
  onTestFinished(() => scaffold.close())
  const { presets: roster } = await ctx.agentPresets.remoteExportList()
  expect(roster.map(row => row.id).sort()).toEqual(['chat', 'chat-only', 'cordis', 'minimal', 'ptc', 'standard'])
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
  const prompts = fixtureUserPrompts(await readFile(await selectedSessionFixture(fixture), 'utf8'))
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
