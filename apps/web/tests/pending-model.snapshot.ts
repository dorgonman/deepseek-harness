/** A held model cannot be picked. A saved choice survives a refused send and reload. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, readPersistedEvents,
  seedSession, webSnapshotMode,
} from './scaffold.ts'
import { newEnglishPage, WEB_FIXTURE_TIME, writeComposerDraft } from './support.ts'

const MODE = webSnapshotMode()
const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/pending-model', import.meta.url))
const SEED = join(SNAPSHOT_DIR, '../seeded-history/session.v3.jsonl')

describe.skipIf(MODE === 'record')('web e2e: pending model on a recorded Session', () => {
  it('keeps the exact choice without admitting the prompt or changing history and defaults', async () => {
    const scaffold = await launchWebScaffold()
    const { ctx } = scaffold
    const provider = 'fixture-provider'
    const model = 'fixture-model'
    const name = 'Fixture model'
    const reason = 'Await hardware qualification'
    const title = [name, model, reason].join('\n')
    try {
      const defaultSelection = ctx.agentDefaultModel.currentSelection()
      const admissions: string[] = []
      ctx.on('llm/request-admission', (receipt) => { admissions.push(receipt.model) })
      await ctx.settings.update('llm-pi-ai', {
        providers: {
          [provider]: {
            displayName: 'Fixture provider',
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
        const choice = page.getByRole('menuitemradio', { name: /Fixture model/ })
        expect(await choice.getAttribute('aria-disabled')).toBe('true')
        expect(await choice.getAttribute('title')).toBe(title)
        expect(await choice.getAttribute('aria-description')).toBe(reason)
        expect(await choice.textContent()).toContain('Pending')
        const picker = await choice.ariaSnapshot()
        const before = await trigger.getAttribute('aria-label')
        await choice.press('Enter')
        await choice.getByRole('status').filter({ hasText: reason }).waitFor()
        await page.keyboard.press('Escape')
        await page.keyboard.press('Escape')
        await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false')
        expect(await trigger.getAttribute('aria-label')).toBe(before)
        // A Session can already carry a selection that the picker now blocks.
        const saved = await ctx.sessionController.selectModel({ sessionId, provider, model })
        expect(saved.selected).toMatchObject({ provider, model })
        await expect.poll(() => trigger.getAttribute('title')).toBe(title)
        // Resuming a cold session also records the effective permission and sandbox policies.
        const session = ctx.sessions.get(sessionId)
        if (session === undefined) throw new Error('The selected Session did not resume')
        await ctx.sessions.flush(session)
        const selected = await readPersistedEvents(scaffold, sessionId)
        expect(selected.slice(0, history.length)).toEqual(history)
        expect(selected.at(-1)).toMatchObject({ type: 'model/selection', data: { provider, model } })
        const input = page.locator('[data-composer-input]').first()
        await writeComposerDraft(page, input, 'Continue this recording')
        const refusal = page.waitForResponse('**/api/session/prompt')
        await input.press('Enter')
        const response = await (await refusal).json() as {
          result: { error: { code: string; message: string } }
        }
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
