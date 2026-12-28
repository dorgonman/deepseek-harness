/** Check Windows x64 Office conversion with the staged dsh directory and unpacked resources. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

assert.equal(process.platform, 'win32')
assert.equal(process.arch, 'x64')
assert.equal(basename(process.execPath).toLowerCase(), 'node.exe')
const [dsh, resources] = process.argv.slice(2)
assert.ok(dsh && resources, 'Pass the staged dsh directory and unpacked resources')
const library = resolve(dsh, 'node_modules/@deepseek-ai/libreoffice-kit/lib/index.js')
const { createConverter } = await import(pathToFileURL(library).href)
const engineName = '@deepseek-ai/libreoffice-kit-win32-x64'
const nativeRoot = resolve(resources, 'app.asar.unpacked/dsh/node_modules', engineName)
const python = resolve(resources, 'runtime/primary-runtime/dependencies/python/python.exe')
const temp = realpathSync(tmpdir())
const root = mkdtempSync(join(temp, 'desktop-office-'))
const inputPath = join(root, 'input.docx')
const alias = nativeRoot.length === 224 ? nativeRoot : join(root, 'engine').padEnd(224, 'x')

async function render(directory, outputPath) {
  const converter = await createConverter({
    fontMetadataCacheDirectory: false,
    resolveEnginePackage(name) {
      assert.equal(name, engineName)
      return join(directory, 'package.json')
    },
  })
  try {
    const result = await converter.render({ inputPath, outputPath })
    assert.equal(result.backend, 'native')
    assert.equal(readFileSync(outputPath).subarray(0, 5).toString(), '%PDF-')
  } finally {
    await converter.dispose()
  }
}

try {
  execFileSync(python, ['-I', '-B', join(import.meta.dirname, 'office-conversion-inputs.py'), root],
    { env: { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root }, timeout: 120_000, windowsHide: true })
  // Reproduce a 240-character program directory and its 262-character registry path.
  assert.equal(join(alias, 'program/program/services/services.rdb').length, 262, 'Use a shorter temporary directory')
  if (alias !== nativeRoot) symlinkSync(nativeRoot, alias, 'junction')
  try {
    await render(alias, join(root, 'document.pdf'))
  } finally {
    if (alias !== nativeRoot) {
      assert.ok(lstatSync(alias).isSymbolicLink())
      unlinkSync(alias)
    }
  }

  // Node rejects --program-directory with exit 9 and no stdout. Use only a disposable copy.
  const rejected = join(root, 'rejected')
  mkdirSync(join(rejected, 'bin'), { recursive: true })
  mkdirSync(join(rejected, 'program/program'), { recursive: true })
  const { schemaVersion, version, platform, status, engine } = JSON.parse(readFileSync(join(nativeRoot, 'prebuilds.json'), 'utf8'))
  assert.equal(engine.executable, 'bin/dsoffice.exe')
  copyFileSync(process.execPath, join(rejected, engine.executable))
  writeFileSync(join(rejected, 'prebuilds.json'), JSON.stringify({ schemaVersion, version, platform, status, engine }))
  writeFileSync(join(rejected, 'package.json'), JSON.stringify({ name: engineName, version }))
  const output = join(root, 'rejected.pdf')
  await assert.rejects(render(rejected, output), { code: 'failed', message: 'LibreOffice helper exited without a response (exit 9).' })
  assert.equal(existsSync(output), false)
  console.log('desktop Office: nested Windows bootstrap and empty helper exit passed')
} finally {
  if (alias !== nativeRoot) assert.equal(lstatSync(alias, { throwIfNoEntry: false }), undefined)
  assert.ok(!lstatSync(root).isSymbolicLink())
  assert.equal(dirname(realpathSync(root)), temp)
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}
