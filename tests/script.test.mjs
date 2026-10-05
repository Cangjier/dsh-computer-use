/**
 * The scripting layer: naming, the library, the limits, and what a script can reach.
 *
 * The tests that matter most here are the ones about *stopping*: a step budget, a deadline, and the
 * refusal to run scripts from scripts. A scripting facility whose limits are decorative is worse than
 * none, because it invites sequences nobody has bounded.
 *
 * Everything runs against a scratch directory and a fake dispatcher. Nothing here touches the
 * desktop, spawns PowerShell, or writes outside `tmp/`.
 *
 * @module computer-use/test/script
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ScriptError,
  checkScriptName,
  listScripts,
  readMetaFromSource,
  readScript,
  runScript,
  safeValue,
  saveScript,
} from '../src/core/script.mjs'
import { normalizeConfig } from '../index.mjs'
import { toolDefinitions } from '../src/tools/index.mjs'

const PLUGIN_ROOT = join(import.meta.dirname, '..')
const SCRATCH = join(PLUGIN_ROOT, 'tmp', 'test-script')

const logger = { info() {}, warn() {}, error() {}, debug() {} }

/** A fresh library directory per test. */
function library() {
  rmSync(SCRATCH, { recursive: true, force: true })
  mkdirSync(SCRATCH, { recursive: true })
  return SCRATCH
}

/** A dispatcher that records what it was asked and answers with a canned result. */
function fakeCall(answers = {}) {
  const calls = []
  const call = async (tool, args) => {
    calls.push({ tool, args })
    const key = `${tool}.${args.action}`
    if (answers[key] === 'throw') throw new Error(`${key} failed on purpose`)
    return answers[key] ?? { tool, action: args.action ?? null, ok: true }
  }
  call.calls = calls
  return call
}

/** A tool definition shaped like the real ones, for the namespace generation. */
function definition(name, actions) {
  return {
    name,
    description: 'test',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: actions } }, required: ['action'] },
    output: { schema: {}, render: () => [] },
    execute: async () => ({}),
  }
}

test('a script name is one path segment, and nothing else is accepted', () => {
  assert.equal(checkScriptName('save-my-work'), 'save-my-work')
  assert.equal(checkScriptName('  spaced  '), 'spaced')
  for (const bad of ['', '   ', '../escape', 'sub/dir', 'sub\\dir', '.hidden', 'Upper', 'has space', 'a'.repeat(65), 42, null]) {
    assert.throws(() => checkScriptName(bad), ScriptError, `${JSON.stringify(bad)} should be refused`)
  }
})

test('saving, listing and reading round-trip through the library', () => {
  const dir = library()
  try {
    const source = ['export const meta = { description: "示例", args: { window: "标题" } }', 'export default async () => 1'].join('\n')
    const saved = saveScript(dir, { name: 'demo', source })
    assert.equal(saved.created, true)
    assert.equal(existsSync(saved.path), true)
    assert.equal(saved.meta.description, '示例')

    const listing = listScripts(dir)
    assert.equal(listing.exists, true)
    assert.equal(listing.scripts.length, 1)
    assert.equal(listing.scripts[0].name, 'demo')
    assert.equal(listing.scripts[0].description, '示例')
    assert.deepEqual(listing.scripts[0].args, { window: '标题' })
    assert.equal(listing.scripts[0].indexed, true)
    assert.equal(listing.scripts[0].stale, false)

    const read = readScript(dir, 'demo')
    assert.match(read.source, /export default/)
    assert.equal(read.meta.description, '示例')

    // Replacing keeps one file and marks the entry as not-new.
    const again = saveScript(dir, { name: 'demo', source: `${source}\n// v2` })
    assert.equal(again.created, false)
    assert.equal(listScripts(dir).scripts.length, 1)

    // An index that is older than the file is reported as stale rather than described confidently.
    // The clock is moved rather than waited on: this asserts the rule, and a test that sleeps and
    // hopes for a filesystem timestamp to advance is a test that fails under load.
    const file = join(dir, 'demo.mjs')
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n// edited by hand`, 'utf8')
    const later = new Date(Date.now() + 5000)
    utimesSync(file, later, later)
    const listing2 = listScripts(dir)
    assert.equal(listing2.scripts[0].stale, true, 'an edited script must not be described by its old summary')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the library refuses a source it could never call, before writing anything', () => {
  const dir = library()
  try {
    assert.throws(() => saveScript(dir, { name: 'a', source: '' }), ScriptError)
    assert.throws(() => saveScript(dir, { name: 'b', source: 'const x = 1' }), /export default/)
    assert.throws(() => saveScript(dir, { name: 'c', source: `export default 1\n${'// pad\n'.repeat(40_000)}` }), /KB/)
    assert.equal(listScripts(dir).scripts.length, 0, 'a refused save must leave nothing behind')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('running a script records every step, and the namespaces reach the same dispatcher', async () => {
  const dir = library()
  const call = fakeCall({ 'computer_window.find': { window: { handle: 7 } } })
  try {
    saveScript(dir, {
      name: 'two-steps',
      source: [
        'export default async function ({ window, mouse, log, args }) {',
        '  const found = await window.find({ title: args.title })',
        '  log("handle " + found.window.handle)',
        '  await mouse.click({ x: 10, y: 20, handle: found.window.handle })',
        '  return { handle: found.window.handle, done: true }',
        '}',
      ].join('\n'),
    })

    const record = await runScript({
      dir,
      name: 'two-steps',
      args: { title: '记事本' },
      call,
      definitions: [definition('computer_window', ['find', 'focus']), definition('computer_mouse', ['click'])],
      timeoutMs: 5000,
      maxSteps: 10,
    })

    assert.equal(record.ok, true)
    assert.equal(record.stepCount, 2)
    assert.deepEqual(record.steps.map((step) => `${step.tool}.${step.action}`), ['computer_window.find', 'computer_mouse.click'])
    assert.deepEqual(call.calls[0], { tool: 'computer_window', args: { title: '记事本', action: 'find' } })
    assert.deepEqual(call.calls[1], { tool: 'computer_mouse', args: { x: 10, y: 20, handle: 7, action: 'click' } })
    assert.deepEqual(record.logs, ['handle 7'])
    assert.deepEqual(record.returned, { handle: 7, done: true })
    assert.equal(record.error, null)
    assert.ok(record.steps.every((step) => typeof step.ms === 'number' && step.ok === true))
    assert.match(record.steps[0].args, /记事本/, 'the step record carries the arguments it was given')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a script only gets namespaces for the tools it was handed', async () => {
  const dir = library()
  const call = fakeCall()
  try {
    const record = await runScript({
      dir,
      source: [
        'export default async function (api) {',
        '  const skip = new Set(["args", "core", "steps"])',
        '  const namespaces = Object.keys(api).filter((key) => !skip.has(key) && typeof api[key] === "object" && api[key] !== null).sort()',
        '  return { namespaces, hasScript: api.script !== undefined }',
        '}',
      ].join('\n'),
      call,
      definitions: [definition('computer_window', ['find']), definition('computer_mouse', ['click']), definition('computer_script', ['run'])],
    })
    assert.deepEqual(record.returned.namespaces, ['mouse', 'window'])
    assert.equal(record.returned.hasScript, false, 'the script tool must not be reachable as a namespace')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the step budget stops a runaway script, and the record says which budget it was', async () => {
  const dir = library()
  const call = fakeCall()
  try {
    const record = await runScript({
      dir,
      source: [
        'export default async function ({ mouse }) {',
        '  for (let index = 0; index < 50; index += 1) await mouse.click({ x: index, y: 0 })',
        '  return "never reached"',
        '}',
      ].join('\n'),
      call,
      definitions: [definition('computer_mouse', ['click'])],
      maxSteps: 3,
      timeoutMs: 5000,
    })

    assert.equal(record.ok, false)
    assert.equal(record.stepCount, 3)
    assert.equal(record.error.kind, 'steps')
    assert.match(record.error.message, /超过 3 步/)
    assert.equal(call.calls.length, 3, 'the fourth call must never reach the desktop')
    assert.equal(record.returned, null)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the deadline stops a script that keeps calling, and reports it as a timeout', async () => {
  const dir = library()
  const call = fakeCall()
  try {
    const record = await runScript({
      dir,
      source: [
        'export default async function ({ mouse, sleep }) {',
        '  for (let index = 0; index < 20; index += 1) { await sleep(30); await mouse.click({ x: index, y: 0 }) }',
        '  return "never reached"',
        '}',
      ].join('\n'),
      call,
      definitions: [definition('computer_mouse', ['click'])],
      timeoutMs: 120,
      maxSteps: 100,
    })

    assert.equal(record.ok, false)
    assert.equal(record.error.kind, 'timeout')
    assert.ok(record.stepCount < 20, `expected to stop early, ran ${record.stepCount} steps`)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a failing action stops the script, and the record keeps how far it got', async () => {
  const dir = library()
  const call = fakeCall({ 'computer_mouse.click': 'throw' })
  try {
    const record = await runScript({
      dir,
      source: [
        'export default async function ({ window, mouse }) {',
        '  await window.find({ title: "x" })',
        '  await mouse.click({ x: 1, y: 2 })',
        '  return "never reached"',
        '}',
      ].join('\n'),
      call,
      definitions: [definition('computer_window', ['find']), definition('computer_mouse', ['click'])],
    })

    assert.equal(record.ok, false)
    assert.equal(record.error.kind, 'threw')
    assert.match(record.error.message, /computer_mouse.click failed/)
    assert.equal(record.steps.length, 2)
    assert.equal(record.steps[0].ok, true)
    assert.equal(record.steps[1].ok, false)
    assert.match(record.steps[1].error, /failed on purpose/)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a script cannot call computer_script, and cannot call a tool that does not exist', async () => {
  const dir = library()
  const call = fakeCall()
  try {
    const recursion = await runScript({
      dir,
      source: 'export default async ({ call }) => call("computer_script", { action: "run", name: "x" })',
      call,
      definitions: [definition('computer_script', ['run'])],
    })
    assert.equal(recursion.ok, false)
    assert.match(recursion.error.message, /不能再调用 computer_script|不能调用 computer_script/)

    const unknown = await runScript({
      dir,
      source: 'export default async ({ call }) => call("computer_nope", { action: "x" })',
      call,
      definitions: [definition('computer_mouse', ['click'])],
    })
    assert.equal(unknown.ok, false)
    assert.match(unknown.error.message, /不存在的工具/)
    assert.equal(call.calls.length, 0)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('inline source runs, is stamped into no library entry, and leaves no file behind', async () => {
  const dir = library()
  const call = fakeCall()
  try {
    const record = await runScript({ dir, source: 'export default async ({ log }) => { log("hi"); return 42 }', call, definitions: [] })
    assert.equal(record.ok, true)
    assert.equal(record.script.inline, true)
    assert.equal(record.script.path, null)
    assert.equal(record.returned, 42)
    assert.deepEqual(record.logs, ['hi'])
    assert.deepEqual(readdirSync(dir), [], 'the scratch module must be deleted')
    assert.throws(() => readScript(dir, 'inline'), ScriptError, 'and it must not appear in the library')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('editing a script and running it again runs the edited code, not the cached module', async () => {
  const dir = library()
  const call = fakeCall()
  try {
    saveScript(dir, { name: 'versioned', source: 'export default async () => "v1"' })
    const first = await runScript({ dir, name: 'versioned', call, definitions: [] })
    assert.equal(first.returned, 'v1')

    // A save within the same millisecond would share the timestamp; the runtime keys on mtime, so give
    // the filesystem a moment rather than pretending clocks are finer than they are.
    await new Promise((resolve) => setTimeout(resolve, 20))
    saveScript(dir, { name: 'versioned', source: 'export default async () => "v2"' })
    const second = await runScript({ dir, name: 'versioned', call, definitions: [] })
    assert.equal(second.returned, 'v2', 'a fixed script must not keep failing with the old code')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a missing script names the ones that do exist', async () => {
  const dir = library()
  try {
    saveScript(dir, { name: 'present', source: 'export default async () => 1' })
    await assert.rejects(() => runScript({ dir, name: 'absent', call: fakeCall(), definitions: [] }), /present/)
    assert.throws(() => readScript(dir, 'absent'), /没有脚本 absent/)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a return value that JSON cannot carry is described rather than thrown away', () => {
  assert.deepEqual(safeValue({ a: 1 }), { a: 1 })
  assert.equal(safeValue(undefined), null)
  const circular = { name: 'loop' }
  circular.self = circular
  assert.match(safeValue(circular).unserialisable, /circular|cyclic/i)
  const big = { text: 'x'.repeat(30_000) }
  assert.equal(safeValue(big).truncated, true)
  assert.equal(typeof safeValue(big).preview, 'string')
})

test('meta is scraped from the source, so listing never has to execute a script', () => {
  assert.deepEqual(readMetaFromSource('export const meta = {\n  description: "d",\n  args: { a: "b" }\n}\nexport default async () => 1'), {
    description: 'd',
    args: { a: 'b' },
  })
  assert.equal(readMetaFromSource('export default async () => 1'), null)
  assert.equal(readMetaFromSource('export const meta = build()'), null)

  // Single-quoted values with a nested object, a trailing comma and double quotes inside - every one
  // of which an author writes without thinking about the scraper.
  assert.deepEqual(
    readMetaFromSource([
      'export const meta = {',
      "  description: 'exit DSH by matching the tray icon',",
      '  args: {',
      "    scale: 'measured as 1.5 on this machine {action:\"dpi\"} prints it',",
      "    dryRun: 'true stops one click short',",
      '  },',
      '}',
      'export default async () => 1',
    ].join('\n')),
    {
      description: 'exit DSH by matching the tray icon',
      args: { scale: 'measured as 1.5 on this machine {action:"dpi"} prints it', dryRun: 'true stops one click short' },
    },
  )

  // A value containing an escaped apostrophe survives too.
  assert.deepEqual(readMetaFromSource("export const meta = { description: 'it\\'s fine' }"), { description: "it's fine" })
})

test('every action of every tool is reachable from a script', async () => {
  const config = normalizeConfig({})
  const definitions = toolDefinitions(config, logger)
  const expected = {}
  for (const definition of definitions) {
    const namespace = definition.name.replace(/^computer_/, '')
    if (namespace === 'script') continue
    expected[namespace] = definition.parameters.properties.action.enum
  }
  const flattened = Object.entries(expected).flatMap(([namespace, actions]) => actions.map((action) => `${namespace}.${action}`)).sort()

  const dir = library()
  const call = fakeCall()
  try {
    const record = await runScript({
      dir,
      source: [
        'export default async function (api) {',
        '  const missing = []',
        '  const present = []',
        '  for (const [namespace, actions] of Object.entries(api.args.expected)) {',
        '    for (const action of actions) {',
        '      if (typeof api[namespace]?.[action] !== "function") missing.push(namespace + "." + action)',
        '      else present.push(namespace + "." + action)',
        '    }',
        '  }',
        '  return { missing, present: present.sort() }',
        '}',
      ].join('\n'),
      args: { expected },
      call,
      definitions,
      maxSteps: 1,
    })
    assert.deepEqual(record.returned.missing, [])
    assert.deepEqual(record.returned.present, flattened, 'the script surface and the tool surface must be the same surface')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})
