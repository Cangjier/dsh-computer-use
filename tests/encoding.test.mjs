/**
 * The text encoding of the PowerShell helpers.
 *
 * Windows PowerShell 5.1 reads a `.ps1` file as the ANSI code page unless it begins with a UTF-8 BOM. On a
 * zh-CN machine that is code page 936, and the consequence is not cosmetic: measured on this repository,
 * `post-reboot-verify.ps1` had 228 non-ASCII characters and produced five parser errors that way, so the
 * script could not run at all — and `pwsh` parses the same file happily, which is exactly why the fault
 * survived every check made from a PowerShell 7 prompt.
 *
 * The rule locked in here: a PowerShell script containing any non-ASCII character carries a BOM. The rest of
 * this repository already followed it; these three did not.
 *
 * @module computer-use/tests/encoding
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')

/** Directories that hold no source, or hold build products that are not the author's to police. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'tmp', 'out', 'build', '.agents', '.vscode'])
const SKIP_DIR_PATHS = ['components/vhfkey/out', 'components/vhfkey/build', 'components/vhfkey/driver/x64']

/**
 * Every file under a directory, skipping the trees that are generated or irrelevant.
 * @param {string} dir - where to start.
 * @returns {string[]} absolute file paths.
 */
function walk(dir) {
  const found = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const rel = relative(ROOT, full).split(/[\\/]/).join('/')
    if (statSync(full).isDirectory()) {
      if (SKIP_DIRS.has(entry) || SKIP_DIR_PATHS.includes(rel)) continue
      found.push(...walk(full))
    } else {
      found.push(full)
    }
  }
  return found
}

test('every PowerShell script with non-ASCII text carries a UTF-8 BOM', () => {
  const scripts = walk(ROOT).filter((file) => file.toLowerCase().endsWith('.ps1'))

  // A guard on the guard: if the walk ever stops finding the helpers, this test would pass by finding nothing.
  assert.ok(scripts.length >= 10, `expected to find the PowerShell helpers, found ${scripts.length}`)

  const misencoded = []
  for (const file of scripts) {
    const bytes = readFileSync(file)
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    const nonAscii = /[^\x00-\x7F]/.test(bytes.toString('utf8'))
    if (nonAscii && !hasBom) misencoded.push(relative(ROOT, file).split(/[\\/]/).join('/'))
  }

  assert.deepEqual(
    misencoded,
    [],
    `Windows PowerShell 5.1 would decode these as ANSI, mangling the text and quite possibly refusing to parse them: ${misencoded.join(', ')}`,
  )
})
