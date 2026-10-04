/**
 * The bundle patch's contract: every row it inserts must name a module specifier Node can resolve.
 *
 * `name` is a specifier, not a label. The loader resolves it from the dsh installation first, then
 * from the profile directory, and an unresolvable name costs the whole entry: the import fails, the
 * entry never gets a fiber, and no tool is ever registered. From the outside the only symptom is one
 * warning line at startup — a plugin that looks installed and does nothing. That is the failure this
 * plugin exists to make impossible elsewhere, so it gets a test here.
 *
 * @module computer-use/test/patch
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const PATCH_PATH = join(HERE, '..', 'cordis.patch.yml')
const require = createRequire(import.meta.url)

/**
 * Read the `id`/`name` pair of every row an insert list contributes.
 *
 * A hand-rolled scan rather than a YAML dependency: this plugin ships with none, and the shape it
 * needs is fixed — a `- id:` line, then a `name:` line at the same column as the text after the
 * dash. Deeper `name:` lines belong to a row's own `config` and are not row names.
 *
 * @param {string} source - the patch file.
 * @returns {Array<{id: string, name: string}>} the named rows, in file order.
 */
function insertedRows(source) {
  const rows = []
  let current = null
  for (const line of source.split(/\r?\n/)) {
    const id = /^(\s*)-\s*id:\s*(\S+)\s*$/.exec(line)
    if (id !== null) {
      current = { column: id[1].length + 2, id: id[2], name: null }
      rows.push(current)
      continue
    }
    if (current === null) continue
    const name = /^(\s*)name:\s*'?([^'\s#]+)'?\s*$/.exec(line)
    if (name !== null && name[1].length === current.column) current.name = name[2]
  }
  return rows.filter((row) => row.name !== null)
}

test('every row the bundle patch inserts names a resolvable module specifier', () => {
  const rows = insertedRows(readFileSync(PATCH_PATH, 'utf8'))
  assert.ok(rows.length > 0, 'the patch inserts at least one named row, or this test proves nothing')
  for (const row of rows) {
    assert.doesNotThrow(
      () => require.resolve(row.name),
      `${row.id}: ${JSON.stringify(row.name)} is not a resolvable module — the loader would report "failed to import" and mount nothing`,
    )
  }
})

test('the computer-use row names this package, so self-resolution is what resolves it', () => {
  const rows = insertedRows(readFileSync(PATCH_PATH, 'utf8'))
  const row = rows.find((entry) => entry.id === 'computer-use')
  assert.ok(row !== undefined, 'the patch inserts the computer-use row')
  assert.equal(row.name, require('../package.json').name)
})
