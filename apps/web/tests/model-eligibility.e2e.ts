// Verify both restrictions on the assembled picker without sending an inference request.
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

it('preserves drafts and selection on a hold and allows a manual model only after changing the real preset', async () => {
  const extraOverlayPath = fileURLToPath(new URL('../../cli/config/examples/kinf-chat-only.overlay.yml', import.meta.url))
  const scaffold = await launchWebScaffold({ extraOverlayPath })
  onTestFinished(() => scaffold.close())
  const reason = 'Waiting for the local device to pass the required checks. No model will load.'
  await scaffold.ctx.settings.update('llm-pi-ai', { providers: {
    'origin-gateway': {
      displayName: 'Origin Gateway',
      picker: {
        catalogLabel: 'All profiles',
        groups: [
          { label: 'Global auto', models: ['origin-large'] },
          { label: 'Local device', models: ['foreground', 'planned', 'manual'] },
        ],
      },
      api: 'openai-completions',
      baseURL: 'https://gateway.origin.example/v1',
      models: [
        { id: 'origin-large', name: 'Origin Large' },
        { id: 'manual', name: 'Manual text profile', manualChatOnly: true, input: ['text'], reasoningEfforts: false },
        {
          id: 'foreground', name: 'Foreground model', foregroundTools: true, input: ['text'], reasoningEfforts: false,
          contextWindow: 32768, maxTokens: 256, manualChatTimeoutMs: 14_700_000,
        },
        { id: 'planned', name: 'Planned local profile with a longer name for a constrained display', pendingReason: reason },
        { id: 'spare', name: 'Spare' },
        { id: 'second', name: 'Second' },
      ],
    },
  } })
  await scaffold.ctx.agentDefaultModel.saveSelection({ provider: 'origin-gateway', model: 'origin-large' })
  const before = scaffold.ctx.agentDefaultModel.currentSelection()
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  onTestFailed(() => saveFailureShot(page, 'model-eligibility'))
  const consoleEvents = watchConsole(page)
  page.setDefaultTimeout(15_000)
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  await connectFreshWorkspace(page, scaffold.workspaceCwd)
  const trigger = page.getByRole('button', { name: /^Select model, current/ })
  const input = page.locator('[data-composer-input][contenteditable="true"]')
  const draft = 'Leave this draft in place'
  await writeComposerDraft(page, input, draft)
  const open = async () => {
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
  }
  const manual = page.getByRole('menuitemradio', { name: /Manual text profile/ })
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 820 })
    await open()
    const search = page.getByRole('searchbox', { name: 'Search models…' })
    const menu = page.locator('[data-model-menu]')
    await menu.getByText('Global auto', { exact: true }).waitFor()
    const labels = await menu.innerText()
    expect(labels).toMatch(/Global auto[\s\S]*Local device[\s\S]*All profiles/)
    expect(await menu.getByRole('menuitemradio', { name: /Foreground model/ }).count()).toBe(2)
    expect(await manual.count()).toBe(1)
    expect(await menu.getByRole('menuitemradio', { name: /Planned local/ }).count()).toBe(1)
    await search.fill('foreground')
    await expect.poll(() => menu.getByRole('menuitemradio', { name: /Foreground model/ }).count()).toBe(1)
    await search.fill('manual')
    expect(await manual.getAttribute('aria-disabled')).toBe('true')
    await search.press('Enter')
    const info = page.locator('[data-model-menu]').getByRole('status')
    await info.filter({ hasText: /choose Chat only/ }).waitFor()
    await search.fill('planned')
    const held = page.getByRole('menuitemradio', { name: /Planned local/ })
    expect(await held.getAttribute('aria-disabled')).toBe('true')
    const box = await held.boundingBox()
    if (!box) throw new Error('Missing held model')
    await page.mouse.click(box.x + 12, box.y + box.height / 2)
    await page.getByText(reason, { exact: true }).waitFor()
    expect(await page.getByText(reason, { exact: true }).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    expect(await page.locator('[data-model-menu]').evaluate((node) => {
      const rect = node.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
    })).toBe(true)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false')
    expect(await trigger.getAttribute('aria-label')).toContain('Origin Large')
    expect(await input.textContent()).toContain(draft)
  }
  await page.setViewportSize({ width: 1440, height: 820 })
  await open()
  const foreground = page.getByRole('menuitemradio', { name: /Foreground model/ }).first()
  expect(await foreground.getAttribute('aria-disabled')).toBeNull()
  await foreground.click()
  await expect.poll(() => trigger.getAttribute('aria-label')).toContain('Foreground model')
  expect(await input.textContent()).toContain(draft)
  expect(scaffold.ctx.agentDefaultModel.currentSelection()).toEqual(before)
  await page.getByRole('button', { name: 'Standard mode', exact: true }).click()
  await page.getByRole('menuitem', { name: /^Chat only/ }).click()
  await page.getByRole('button', { name: 'Chat only', exact: true }).waitFor()
  await open()
  await expect.poll(() => manual.getAttribute('aria-disabled')).toBeNull()
  await manual.click()
  await expect.poll(() => trigger.getAttribute('aria-label')).toContain('Manual text profile')
  expect(scaffold.ctx.agentDefaultModel.currentSelection()).toEqual(before)
  expect(consoleEvents.pageErrors).toEqual([])
  expect(consoleEvents.warnings).toEqual([])
})
