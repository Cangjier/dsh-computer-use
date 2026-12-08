/**
 * The plugin's own contract: identity, config validation, registration, and the refusals that must
 * happen before anything touches the desktop.
 *
 * The refusal tests are deliberately the ones that need no operating system: a malformed call must
 * be rejected from its arguments alone, without spawning PowerShell or looking a window up. That is
 * both faster and the actual design rule — arguments first, then the world.
 *
 * @module computer-use/test/plugin
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, inject, name, normalizeConfig } from '../index.mjs'
import { DRAG_REASONS } from '../src/core/index.mjs'
import { MOUSE_ACTIONS } from '../src/tools/mouse.mjs'
import { TOOL_NAMES, toolDefinitions } from '../src/tools/index.mjs'

/** A file that certainly exists, whoever runs the tests from wherever: this test file itself. */
const EXISTING_FILE = fileURLToPath(new URL('./plugin.test.mjs', import.meta.url))

const logger = { info() {}, warn() {}, error() {}, debug() {} }

/** A stand-in host context, recording what was registered. */
function fakeContext() {
  const registered = []
  const logs = []
  const ctx = {
    logger: {
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
      error: (message) => logs.push({ level: 'error', message }),
      debug: (message) => logs.push({ level: 'debug', message }),
    },
    inject: (_deps, fn) => fn({ tools: { register: (definition) => {
      registered.push(definition)
      return () => {}
    } } }),
  }
  return { ctx, registered, logs }
}

/** Build the surface once, the way the plugin entry does. */
function surface(config = normalizeConfig({})) {
  const definitions = toolDefinitions(config, logger)
  return new Map(definitions.map((definition) => [definition.name, definition]))
}

test('plugin identity is stable', () => {
  assert.equal(name, 'computer-use')
  assert.deepEqual(inject, ['tools'])
})

test('normalizeConfig fills defaults and derives the screenshot directory', () => {
  const config = normalizeConfig()
  assert.equal(config.projectRoot.endsWith('dsh-computer-use'), true)
  assert.equal(config.screenshotDir, `${config.projectRoot}\\tmp\\screens`)
  assert.equal(config.scriptTimeoutMs, 60_000)
  assert.equal(config.input.preference, null)
  assert.equal(config.ocr.language, 'zh-Hans-CN')
  assert.equal(config.ocr.scale, 'auto')
  assert.equal(config.ocr.timeoutMs, 30_000)

  const explicit = normalizeConfig({ screenshotDir: 'D:/shots', ocr: { scale: 2 }, input: { preference: ['sendinput'] } })
  assert.equal(explicit.screenshotDir, 'D:/shots')
  assert.equal(explicit.ocr.scale, 2)
  assert.deepEqual(explicit.input.preference, ['sendinput'])
})

test('normalizeConfig rejects wrong types instead of silently coercing', () => {
  assert.throws(() => normalizeConfig({ projectRoot: 42 }), /projectRoot/)
  assert.throws(() => normalizeConfig({ screenshotDir: [] }), /screenshotDir/)
  assert.throws(() => normalizeConfig({ scriptTimeoutMs: 0 }), /scriptTimeoutMs/)
  assert.throws(() => normalizeConfig({ ocr: { scale: -1 } }), /ocr.scale/)
  assert.throws(() => normalizeConfig({ ocr: { scale: 'huge' } }), /ocr.scale/)
  assert.throws(() => normalizeConfig({ ocr: { timeoutMs: 'soon' } }), /ocr.timeoutMs/)
  assert.throws(() => normalizeConfig({ input: { preference: [] } }), /input.preference/)
  assert.throws(() => normalizeConfig({ input: { preference: ['virtualkbd', 'nope'] } }), /nope/)
})

test('an invalid config registers nothing and says why', () => {
  const { ctx, registered, logs } = fakeContext()
  apply(ctx, { ocr: { scale: 'huge' } })
  assert.equal(registered.length, 0)
  assert.ok(
    logs.some((entry) => entry.level === 'error' && entry.message.includes('配置无效')),
    'an invalid config must produce one clear error log',
  )
})

test('every tool registers, with a complete and self-consistent schema', () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, {})

  assert.equal(registered.length, TOOL_NAMES.length, 'every declared tool should register')
  for (const definition of registered) {
    assert.ok(TOOL_NAMES.includes(definition.name), `unexpected tool name ${definition.name}`)
    assert.ok(definition.description.length > 80, `${definition.name} needs a useful description`)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(definition.parameters.required, ['action'])
    const action = definition.parameters.properties.action
    assert.ok(Array.isArray(action?.enum) && action.enum.length > 0)
    assert.ok(action.description.length > 40, `${definition.name} action list needs an explanation`)
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output.render, 'function')
  }
})

test('the output renderer prints text when an action returns it, and JSON otherwise', () => {
  const tool = surface().get('computer_env')
  assert.deepEqual(tool.output.render({}, { text: 'hello' }), [{ type: 'text', text: 'hello' }])
  const rendered = tool.output.render({}, { action: 'cursor', x: 1, y: 2 })
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /"x": 1/)
})

test('unknown actions fail with an actionable message', async () => {
  const tool = surface().get('computer_env')
  await assert.rejects(() => tool.execute({ action: 'nope' }), /computer_env: unknown action "nope"/)
  await assert.rejects(() => tool.execute({}), /unknown action/)
})

test('every action rejects a malformed call from its arguments, without touching the desktop', async () => {
  const tools = surface()
  const expectations = [
    ['computer_locate', 'find', {}, /需要 "needle"/],
    ['computer_locate', 'click_text', {}, /需要 "needle"/],
    ['computer_locate', 'read', { handle: 1, region: '1,2,3,4' }, /请二选一/],
    ['computer_locate', 'image', {}, /需要 "template"/],
    ['computer_locate', 'click_image', {}, /需要 "template"/],
    ['computer_locate', 'image', { template: 'icon.png', handle: 1, region: '1,2,3,4' }, /请二选一/],
    ['computer_locate', 'image', { template: 'icon.png', minScore: 3 }, /"minScore"/],
    ['computer_locate', 'click_image', { template: 'icon.png', minScore: -1 }, /"minScore"/],
    ['computer_ocr_read', 'read', {}, /需要 "image"/],
    ['computer_ocr_read', 'read', { image: '   ' }, /需要 "image"/],
    ['computer_ocr_read', 'read', { image: 'no-such-image.png' }, /图片不存在/],
    ['computer_ocr_read', 'read', { image: EXISTING_FILE, engine: 'nope' }, /"engine"/],
    ['computer_ocr_read', 'read', { image: EXISTING_FILE, minScore: 3 }, /"minScore"/],
    ['computer_ocr_read', 'read', { image: EXISTING_FILE, region: '0,0,10,10' }, /PNG/],
    ['computer_ocr_read', 'read', { image: EXISTING_FILE, region: '0,0,10' }, /region/],
    ['computer_screen', 'screenshot', { handle: 1, region: '1,2,3,4' }, /请二选一/],
    // A bad capture source is refused from the arguments alone, before any capture is taken.
    ['computer_screen', 'screenshot', { handle: 1, source: 'nope' }, /"source" 只能是/],
    ['computer_screen', 'screenshot', { handle: 1, source: 7 }, /"source" 只能是/],
    ['computer_screen', 'structure', { templates: 'icon.png' }, /需要数组/],
    ['computer_screen', 'structure', { templates: [{}] }, /"path"/],
    ['computer_screen', 'structure', { templates: [{ path: 'icon.png', minScore: 2 }] }, /0\.\.1/],
    ['computer_screen', 'structure', { templates: [{ path: 'icon.png', maxMatches: 0 }] }, /maxMatches/],
    ['computer_screen', 'structure', { templates: [{ path: 'icon.png', scale: 0 }] }, /scale/],
    ['computer_screen', 'structure', { needles: 42 }, /需要字符串/],
    ['computer_screen', 'structure', { objects: null, appearance: ['nope'] }, /不接受/],
    ['computer_script', 'read', {}, /脚本名/],
    ['computer_script', 'read', { name: '../escape' }, /不可用/],
    ['computer_script', 'run', {}, /需要 "name"/],
    ['computer_script', 'run', { name: 'x', source: 'const a = 1' }, /export default/],
    ['computer_script', 'save', { name: 'x' }, /空的/],
    ['computer_script', 'save', { name: 'has space', source: 'export default async () => 1' }, /不可用/],
    ['computer_window', 'find', {}, /至少给一个条件/],
    ['computer_window', 'focus', {}, /需要 "handle"/],
    ['computer_window', 'calibrate', {}, /需要 "handle"/],
    ['computer_window', 'calibrate', { handle: 5 }, /需要 \{x,y\}/],
    ['computer_mouse', 'move', {}, /"x"/],
    ['computer_mouse', 'scroll', {}, /"notches"/],
    ['computer_mouse', 'scroll_to', {}, /需要 "needle"/],
    ['computer_mouse', 'scroll_to', { needle: 'x' }, /需要 "region"/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', handle: 1 }, /请二选一/],
    ['computer_mouse', 'scroll_to', { needle: 'x', handle: 'abc' }, /正整数窗口句柄/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', step: 0 }, /"step" 不能是 0/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', maxSteps: 0 }, /"maxSteps"/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', maxSteps: 999 }, /"maxSteps"/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', noChangePixels: -1 }, /"noChangePixels"/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', minScore: 3 }, /"minScore"/],
    ['computer_mouse', 'scroll_to', { template: 'no-such-template.png', region: '1,2,3,4' }, /读不出模板图/],
    ['computer_mouse', 'scroll_to', { needle: '   ', region: '1,2,3,4' }, /需要 "needle"/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', engine: 'nope' }, /"engine"/],
    ['computer_mouse', 'scroll_to', { needle: 'x', region: '1,2,3,4', imageScale: 0 }, /"imageScale"/],
    ['computer_mouse', 'click_client', { handle: 'x' }, /需要 "handle"/],
    ['computer_mouse', 'click_client', { handle: 1 }, /需要 "client"/],
    // drag: every one of these is refused from the arguments alone, before a capture is taken or the
    // button is pressed. They are listed in the order the action checks them, so each expected message
    // also pins down which check ran first — an empty call complains about the destination, not about
    // the window it never mentioned.
    ['computer_mouse', 'drag', {}, /"x" 需要数字/],
    ['computer_mouse', 'drag', { x: 1 }, /"y"/],
    ['computer_mouse', 'drag', { toClient: { x: 1, y: 1 } }, /"toClient" 就必须给 "handle"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, handle: 'abc' }, /正整数窗口句柄/],
    ['computer_mouse', 'drag', { x: 1, y: 1, steps: 0 }, /"steps"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, steps: 999 }, /"steps"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, stepMs: -1 }, /"stepMs"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, stepMs: 5000 }, /"stepMs"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, durationMs: -5 }, /"durationMs"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, durationMs: 999999 }, /"durationMs"/],
    ['computer_mouse', 'drag', { x: 1, y: 1 }, /需要 "region"/],
    ['computer_mouse', 'drag', { x: 1, y: 1, region: '1,2,3,4', button: 'thumb' }, /"button" 只能是/],    ['computer_keyboard', 'type', {}, /需要 "text"/],
    ['computer_keyboard', 'key', {}, /需要 "chord"/],
    ['computer_keyboard', 'type', { text: 'hi', handle: 'abc' }, /必须是正整数窗口句柄/],
    ['computer_keyboard', 'key', { chord: 'ENTER', handle: 'abc' }, /必须是正整数窗口句柄/],
  ]

  for (const [toolName, action, args, pattern] of expectations) {
    const tool = tools.get(toolName)
    await assert.rejects(
      () => tool.execute({ action, ...args }, { cwd: process.cwd() }),
      pattern,
      `${toolName}.${action} should refuse from its arguments alone`,
    )
  }
})

test('scroll_to declares the knobs its loop needs, and explains itself in the resident schema', () => {
  const tool = surface().get('computer_mouse')
  const action = tool.parameters.properties.action

  assert.ok(action.enum.includes('scroll_to'), 'scroll_to must be dispatchable')
  assert.match(action.description, /scroll_to — /, 'scroll_to needs a one-line explanation in the action enum')
  for (const property of ['needle', 'template', 'region', 'step', 'maxSteps', 'noChangePixels', 'minScore', 'imageScale', 'mark', 'engine', 'exact']) {
    assert.ok(tool.parameters.properties[property] !== undefined, `computer_mouse needs a "${property}" property for scroll_to`)
  }

  // Nothing but `action` is required, so the action stays callable with just what to look for and
  // where to look: every other knob has a documented default.
  assert.deepEqual(tool.parameters.required, ['action'])
})

test('an unknown transport is rejected through the schema enum rather than at run time', () => {
  for (const definition of toolDefinitions(normalizeConfig({}), logger)) {
    const transport = definition.parameters.properties.transport
    if (transport === undefined) continue
    assert.deepEqual(transport.enum, ['auto', 'sendinput', 'virtualkbd', 'virtualmouse'])
  }
})

test('drag is a first-class mouse action that declares its own knobs', () => {
  const tool = surface().get('computer_mouse')
  const action = tool.parameters.properties.action

  assert.ok(action.enum.includes('drag'), 'drag must be dispatchable')
  assert.match(action.description, /drag — /, 'drag needs a one-line explanation in the action enum')
  for (const property of ['from', 'fromClient', 'toClient', 'steps', 'stepMs', 'durationMs']) {
    assert.ok(tool.parameters.properties[property] !== undefined, `computer_mouse needs a "${property}" property for drag`)
  }

  // Adding an action must not renumber the existing ones: a caller that sends "click" must still get
  // a click, whatever else the family has grown.
  assert.deepEqual(MOUSE_ACTIONS, ['move', 'click', 'click_client', 'drag', 'scroll', 'scroll_to'])
  assert.deepEqual(action.enum, MOUSE_ACTIONS, 'the resident enum and the dispatch list must be the same list')
})

test('the drag failure vocabulary is exported, so a caller can branch on it instead of on prose', () => {
  // The codes are the contract: the sentences next to them will be reworded, these must not be.
  for (const code of [
    'MISSING_ARGS',
    'UNKNOWN_BUTTON',
    'NO_WINDOW_HANDLE',
    'WINDOW_NOT_FOUND',
    'FOREGROUND_NOT_TARGET',
    'POINT_NOT_OWNED',
    'POINTER_NOT_ARRIVED',
    'DESTINATION_OUTSIDE_WINDOW',
    'NOTHING_CHANGED',
    'TRANSPORT_FAILED',
  ]) {
    assert.equal(typeof DRAG_REASONS[code], 'string', `DRAG_REASONS.${code} must exist and explain itself`)
    assert.ok(DRAG_REASONS[code].length > 0)
  }
})
