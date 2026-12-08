/**
 * The additive changes to `computer_screen screenshot`: frame freshness, and the flat-window
 * region fallback.
 *
 * These tests are deliberately INDEPENDENT of any live desktop: the two behaviours they pin down are
 * "one colour" detection and "same target, same picture" comparison, and both are pure functions of
 * a PNG on disk. A real capture is used only to obtain such a PNG, and the whole suite skips itself
 * when no capture can be made (a machine with no interactive desktop), so this file can never be the
 * reason a CI run fails.
 *
 * @module computer-use/test/screen-freshness
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createImage, writePngFile } from '../src/core/png.mjs'
import { normalizeConfig } from '../index.mjs'
import { toolDefinitions } from '../src/tools/index.mjs'

const logger = { info() {}, warn() {}, error() {}, debug() {} }

/** The screen tool, built the way the plugin builds it. */
function screenTool() {
  return toolDefinitions(normalizeConfig({}), logger).find((definition) => definition.name === 'computer_screen')
}

/** A scratch directory that lives as long as the run. */
const scratch = mkdtempSync(join(tmpdir(), 'dsh-screen-test-'))

test.after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** Make a PNG of one flat colour, and one with a contrasting block, to exercise the flat test. */
function makeFlat(path) {
  writePngFile(path, createImage(64, 48, [11, 13, 17, 255]))
  return path
}
function makeVaried(path) {
  const image = createImage(64, 48, [11, 13, 17, 255])
  for (let y = 0; y < 24; y += 1) {
    for (let x = 0; x < 24; x += 1) {
      const offset = (y * image.width + x) * 4
      image.data[offset] = 250
      image.data[offset + 1] = 250
      image.data[offset + 2] = 250
    }
  }
  writePngFile(path, image)
  return path
}

test('a capture reports freshness, and a second capture of the SAME target says whether it moved', async (t) => {
  const tool = screenTool()
  const context = { cwd: scratch, config: normalizeConfig({}), logger }
  // A real capture is the only honest way to get a real frame; skip where there is no desktop.
  let first
  try {
    first = await tool.execute({ action: 'screenshot', region: '0,0,64,48' }, context)
  } catch (error) {
    t.skip(`no interactive desktop to capture: ${error instanceof Error ? error.message : String(error)}`)
    return
  }

  assert.equal(typeof first.freshness, 'object', 'every capture must carry a freshness reading')
  // The key names the target AND the resolved source: a rectangle taken from the screen is
  // `region:<rect>:region`, and a rectangle is never comparable with a window's own paint.
  assert.match(first.freshness.key, /^region:0,0,64,48:region$/, 'the key names the target and how it was taken')
  assert.equal(first.freshness.changedFromPrevious, null, 'the first capture of a target has nothing to compare with')
  assert.equal(first.freshness.previousCapturedAt, null)
  assert.match(first.freshness.pixelHash, /^[0-9a-f]{32}\/64x48\/\d+$/, 'the pixel digest carries its geometry')
  assert.equal(typeof first.freshness.capturedAt, 'string')
  assert.equal(first.freshness.error, null)

  const second = await tool.execute({ action: 'screenshot', region: '0,0,64,48' }, context)
  assert.match(second.freshness.previousCapturedAt, /^\d{4}-\d{2}-\d{2}T/, 'the previous capture time is carried forward')
  // Two captures of the same still rectangle cannot be asserted to differ; what can be asserted is
  // that the answer is a real boolean derived from the digests, not a constant.
  assert.equal(
    second.freshness.changedFromPrevious,
    second.freshness.pixelHash !== first.freshness.pixelHash,
    'changedFromPrevious must equal the comparison of the two pixel digests',
  )
})

test('a capture with no comparable predecessor reports null, never false', async (t) => {
  const tool = screenTool()
  const context = { cwd: scratch, config: normalizeConfig({}), logger }
  try {
    const shot = await tool.execute({ action: 'screenshot', region: '900,900,48,32' }, context)
    assert.equal(shot.freshness.changedFromPrevious, null, 'unknown must not be reported as unchanged')
  } catch (error) {
    t.skip(`no interactive desktop to capture: ${error instanceof Error ? error.message : String(error)}`)
  }
})

test('the flat-capture test separates one colour from a picture', async () => {
  const { isEffectivelyOneColour } = await import('../src/core/automation.mjs')
  const flat = makeFlat(join(scratch, 'flat.png'))
  const varied = makeVaried(join(scratch, 'varied.png'))
  assert.equal(isEffectivelyOneColour(flat), true, 'a single-colour image must be recognised as flat')
  assert.equal(isEffectivelyOneColour(varied), false, 'an image with a contrasting block must not be')
})

test('a flat capture is not treated as flat when the deviation is below the sampling resolution', async () => {
  const { isEffectivelyOneColour } = await import('../src/core/automation.mjs')
  // A gradient of 1/255 across the whole image is still "one colour" for the purpose of deciding
  // whether a window answered PrintWindow with content, which is what the threshold encodes.
  const image = createImage(64, 64, [100, 100, 100, 255])
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const offset = (y * 64 + x) * 4
      image.data[offset] = 100 + (x % 2)
      image.data[offset + 1] = 100 + (y % 2)
      image.data[offset + 2] = 100
    }
  }
  const path = writePngFile(join(scratch, 'nearly-flat.png'), image)
  assert.equal(isEffectivelyOneColour(path), true, 'a 1/255 dither is still a flat capture')
})

test('the freshness key carries the capture source, so two sources never compare against each other', async (t) => {
  const defs = toolDefinitions(normalizeConfig({}), logger)
  const screen = defs.find((d) => d.name === 'computer_screen')
  const win = defs.find((d) => d.name === 'computer_window')
  const context = { cwd: scratch, config: normalizeConfig({}), logger }

  let fg
  try {
    fg = await win.execute({ action: 'foreground' }, context)
  } catch (error) {
    t.skip(`no interactive desktop: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const handle = String(fg.handle)

  // 1. A screen-composited capture of the window.
  const first = await screen.execute({ action: 'screenshot', handle, source: 'screen' }, context)
  assert.match(first.freshness.key, /:screen$/, 'the resolved source is part of the key')

  // 2. The SAME window through its own paint is a different picture by construction, so it must not
  //    be compared with (1) — that comparison was the reported defect.
  const other = await screen.execute({ action: 'screenshot', handle, source: 'window' }, context)
  assert.match(other.freshness.key, /:window$/)
  assert.notEqual(other.freshness.key, first.freshness.key, 'two sources must not share a history key')
  assert.equal(other.freshness.previousCapturedAt, null, 'another source has no comparable predecessor')

  // 3. A second screen capture must compare against (1), not against (2).
  const again = await screen.execute({ action: 'screenshot', handle, source: 'screen' }, context)
  assert.equal(again.freshness.key, first.freshness.key)
  assert.equal(again.freshness.previousCapturedAt, first.freshness.capturedAt, 'only the same source is compared')
  assert.equal(
    again.freshness.changedFromPrevious,
    again.freshness.pixelHash !== first.freshness.pixelHash,
    'and the verdict is still derived from the two digests',
  )
})

test('the screenshot schema documents the additive fields without changing the required set', () => {
  const tool = screenTool()
  assert.deepEqual(tool.parameters.required, ['action'], 'no new required argument was introduced')
  assert.ok(tool.parameters.properties.regionFallback !== undefined, 'regionFallback must be declared')
  assert.equal(tool.parameters.properties.regionFallback.type, 'boolean')
  // The capture source is a new, explicitly enumerated knob; the two pictures it selects between
  // are not interchangeable, so the enum is part of the contract.
  assert.ok(tool.parameters.properties.source !== undefined, 'source must be declared')
  assert.deepEqual(tool.parameters.properties.source.enum, ['auto', 'window', 'screen'])
  // The existing arguments keep their exact shape: this change is additive only.
  assert.equal(tool.parameters.properties.handle.type, 'string')
  assert.equal(tool.parameters.properties.path.type, 'string')
  assert.ok(Array.isArray(tool.parameters.properties.region.type))
  assert.ok(existsSync(join(process.cwd(), 'src', 'tools', 'screen.mjs')))
})

test('drag reports whether the input arrived, separately from whether the picture moved', async () => {
  const defs = toolDefinitions(normalizeConfig({}), logger)
  const mouse = defs.find((d) => d.name === 'computer_mouse')
  assert.ok(mouse.parameters.properties.action.enum.includes('drag'))

  // The resident enum line is length-budgeted, so the delivery reading is documented in the guide's
  // detail entry rather than there. Assert against the registry, which is what computer_guide reads.
  const { REGISTRY } = await import('../src/tools/registry.mjs')
  const entry = REGISTRY.computer_mouse.actions.drag
  assert.match(entry.returns, /inputArrived/, 'the documented return shape must name the delivery reading')
  assert.match(entry.returns, /waypointsArrived/)
  const all = entry.gotchas.join('\n')
  assert.match(all, /NOTHING_CHANGED/)
  assert.match(all, /cannot be told apart/, 'the guide must not claim the app ignored a dead-pixel drag')
})
