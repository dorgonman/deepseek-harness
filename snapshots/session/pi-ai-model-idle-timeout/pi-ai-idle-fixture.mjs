/** Keep one real pi-ai response pending until its model-specific idle deadline. */
import assert from 'node:assert/strict'
import { applyLoopbackServerEffect } from '../loopback-fixture-server.mjs'

const RECORDED_ENDPOINT = 'https://idle-snapshot.invalid/v1/chat/completions'
const RECORDED_AUTHORITY = new URL(RECORDED_ENDPOINT).host

/** Cordis plugin name. */
export const name = 'pi-ai-idle-fixture'
/** Services owning the single foreground request. */
export const inject = ['agents', 'llm', 'tools']

function requestUrl(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input instanceof Request) return input.url
  return undefined
}

function transportInput(input, endpoint) {
  const url = requestUrl(input)
  if (url === RECORDED_ENDPOINT) {
    return input instanceof Request ? new Request(endpoint, input) : endpoint
  }
  if (url === undefined) return input
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return input
  }
  if (parsed.host === RECORDED_AUTHORITY) {
    throw new Error('pi-ai-idle-fixture: unexpected path for the owned authority')
  }
  return input
}

/**
 * Redirect only the fixture endpoint and verify client-owned cancellation.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owner of the listener and fetch override.
 */
export async function apply(ctx) {
  // The headless fixture owns one explicit selection for a single tool-free user step.
  let owner
  ctx.on('agent/pre-step', ({ agent, turn, step, messages, modelSelection, signal }, next) => {
    assert.equal(turn, 1)
    assert.equal(step, 1)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source.kind, 'user')
    assert.equal(modelSelection.provider, 'idle-snapshot')
    assert.equal(modelSelection.model, 'idle-selector')
    assert.equal(ctx.tools.getAll(agent).length, 0)
    owner = { id: agent.session.id, signal }
    return next()
  })
  ctx.on('llm/manual-chat', ({ sessionId, provider, model, signal }) => {
    if (!owner || owner.id !== sessionId || owner.signal !== signal || signal.aborted
      || provider !== 'idle-snapshot' || model !== 'idle-selector') return false
    owner = undefined
    return true
  })

  let requests = 0
  let closedResponses = 0
  let restoreFetch = () => {}
  let resolveClosed
  const responseClosed = new Promise(resolve => { resolveClosed = resolve })

  await applyLoopbackServerEffect(ctx, {
    label: 'pi-ai-idle-fixture',
    requestListener: (request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('not found')
        return
      }
      const chunks = []
      request.on('data', chunk => { chunks.push(chunk) })
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        assert.equal(body.model, 'idle-selector')
        assert.equal(body.stream, true)
        assert.equal(body.tools, undefined)
        requests++
        response.on('close', () => {
          closedResponses++
          resolveClosed()
        })
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.flushHeaders()
      })
    },
    onListening: (address) => {
      const endpoint = `http://127.0.0.1:${String(address.port)}/v1/chat/completions`
      const originalFetch = globalThis.fetch
      const fixtureFetch = (input, init) => originalFetch(transportInput(input, endpoint), init)
      globalThis.fetch = fixtureFetch
      restoreFetch = () => {
        if (globalThis.fetch !== fixtureFetch) {
          throw new Error('pi-ai-idle-fixture: global fetch owner changed before cleanup')
        }
        globalThis.fetch = originalFetch
      }
    },
    onCleanup: () => {
      restoreFetch()
      assert.equal(requests, 1)
      assert.equal(closedResponses, 1)
    },
  })

  ctx.on('agent/request-finish', async ({ reason }, next) => {
    assert.equal(reason.kind, 'error')
    assert.equal(reason.failure.code, 'TIMEOUT')
    assert.equal(requests, 1)
    let deadline
    try {
      await Promise.race([
        responseClosed,
        new Promise((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('pi-ai-idle-fixture: client did not close the response')), 5000)
        }),
      ])
    } finally {
      clearTimeout(deadline)
    }
    assert.equal(closedResponses, 1)
    return next()
  })
}
