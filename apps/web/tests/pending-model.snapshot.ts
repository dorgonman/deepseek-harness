/** A catalog-only choice survives a refused send and reload over an existing recorded conversation. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, readPersistedEvents,
  seedSession, webSnapshotMode,
} from './scaffold.ts'
import { newEnglishPage, WEB_FIXTURE_TIME } from './support.ts'

const MODE = webSnapshotMode()
const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/pending-model', import.meta.url))
const SEED = join(SNAPSHOT_DIR, '../seeded-history/session.v3.jsonl')

describe.skipIf(MODE === 'record')('web e2e: pending model on a recorded Session', () => {
  it('keeps the exact choice without admitting the prompt or changing history and defaults', async () => {
    const scaffold = await launchWebScaffold()
    const { ctx } = scaffold
    const provider = 'future'
    const model = 'flash-standard-q8-metal-dflash2'
    const name = 'Flash Standard Q8 Metal DFlash2'
    const reason = 'Await hardware qualification'
    const title = [name, model, reason].join('\n')
    try {
      const defaultSelection = ctx.agentDefaultModel.currentSelection()
      const admissions: string[] = []
      ctx.on('llm/request-admission', (receipt) => { admissions.push(receipt.model) })
      await ctx.settings.update('llm-pi-ai', {
        providers: {
          [provider]: {
            displayName: 'Future models',
            apiKeyEnv: 'PENDING_MODEL_MISSING',
            models: [{ id: model, name, pendingReason: reason }],
          },
        },
      })
      const sessionId = await seedSession(scaffold, await readFile(SEED, 'utf8'), 'pending-model-web-e2e',
        undefined, { createdAt: WEB_FIXTURE_TIME })
      const history = await readPersistedEvents(scaffold, sessionId)
      const browser = await chromium.launch()
      try {
        const page = await newEnglishPage(browser)
        await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
        const rows = page.getByRole('treeitem')
        await rows.first().click()
        await rows.nth(1).click()
        const reply = page.getByText('DONE', { exact: true })
        await reply.waitFor()
        const trigger = page.getByRole('button', { name: /^Select model/ })
        await trigger.click()
        await page.getByRole('menuitem', { name: /^Model\b/ }).click()
        const choice = page.getByRole('menuitemradio', { name: /Flash Standard Q8 Metal DFlash2/ })
        expect(await choice.getAttribute('title')).toBe(title)
        expect(await choice.getAttribute('aria-description')).toBe(reason)
        expect(await choice.textContent()).toContain('Pending')
        const picker = await choice.ariaSnapshot()
        await choice.click()
        await expect.poll(() => trigger.getAttribute('title')).toBe(title)
        await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false')
        // Resuming a cold session also records the effective permission and sandbox policies.
        const session = ctx.sessions.get(sessionId)
        if (session === undefined) throw new Error('The selected Session did not resume')
        await ctx.sessions.flush(session)
        const selected = await readPersistedEvents(scaffold, sessionId)
        expect(selected.slice(0, history.length)).toEqual(history)
        expect(selected.at(-1)).toMatchObject({ type: 'model/selection', data: { provider, model } })
        const input = page.locator('[data-composer-input]').first()
        await input.fill('Continue this recording')
        const refusal = page.waitForResponse('**/api/session/prompt')
        await input.press('Enter')
        const response = await (await refusal).json() as { result: { error: { code: string; message: string } } }
        expect(response.result).toMatchObject({
          ok: false, error: {
            code: 'session/model-pending', details: { provider, model, reason },
            message: `Model "${provider}/${model}" is pending. ${reason}`,
          },
        })
        await expect.poll(() => input.textContent()).toContain('Continue this recording')
        await page.reload({ waitUntil: 'load' })
        await reply.waitFor()
        await expect.poll(() => trigger.getAttribute('title')).toBe(title)
        expect(await trigger.getAttribute('aria-description')).toBe(reason)
        expect(ctx.agentDefaultModel.currentSelection()).toEqual(defaultSelection)
        expect(admissions).toEqual([])
        await ctx.sessions.flush(session)
        expect(await readPersistedEvents(scaffold, sessionId)).toEqual(selected)
        await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'ui.expected.md'), [
          picker,
          response.result.error.code,
          response.result.error.message,
          await trigger.ariaSnapshot(),
          await trigger.getAttribute('title'),
          await reply.ariaSnapshot(),
        ].join('\n'), MODE)
      } finally {
        await browser.close()
      }
    } finally {
      await scaffold.close()
    }
  })

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['ui.expected.md'])
  })
})
