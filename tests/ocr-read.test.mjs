/**
 * `computer_ocr_read`: reading text off an image FILE.
 *
 * Two halves are tested, and both of them are the parts a wrong answer would hide behind:
 *
 *   - the crop, which is what a `region` really is — the numbers it reports are the ones the returned
 *     coordinates are shifted by, so a clip that disagreed with the cut would move every line;
 *   - the wiring, driven with an injected recogniser and an injected crop, so the argument handling,
 *     the coordinate mapping and the refusals can be checked without an engine, a desktop or a real
 *     screenshot.
 *
 * Nothing here needs Windows, OCR, or a screen, which is the point: the failure this guards against
 * is arithmetic, and arithmetic is quiet.
 *
 * @module computer-use/test/ocr-read
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeConfig } from '../index.mjs'
import { createImage, cropImageRegion, decodePng, writePngFile } from '../src/core/index.mjs'
import { createOcrReadActions } from '../src/tools/ocr-read-actions.mjs'
import { OCR_READ_ACTIONS, OCR_READ_TOOL_NAME, createOcrReadTool } from '../src/tools/ocr-read.mjs'

const logger = { info() {}, warn() {}, error() {}, debug() {} }
const directory = mkdtempSync(join(tmpdir(), 'computer-use-ocr-read-'))

/** A real 40x20 PNG, and a file that is certainly not one. */
const png = join(directory, 'shot.png')
writePngFile(png, createImage(40, 20))
const notAnImage = join(directory, 'notes.txt')
writeFileSync(notAnImage, 'this is not a png')

/**
 * Build the tool with the file-reading half replaced.
 * @param {object} dependencies - `{ recogniseImage, cropImageRegion, imageSize }`.
 * @returns {object} the tool definition.
 */
function toolWith(dependencies) {
  const config = normalizeConfig({ screenshotDir: directory })
  return createOcrReadTool(createOcrReadActions(config, logger, dependencies))
}

test('the surface is one action, and the tool is registered under its own name', () => {
  assert.equal(OCR_READ_TOOL_NAME, 'computer_ocr_read')
  assert.deepEqual(OCR_READ_ACTIONS, ['read'])
})

test('cropImageRegion cuts the box it reports, clipped to the image', () => {
  const out = join(directory, 'crop.png')
  const cropped = cropImageRegion(png, { x: 10, y: 5, width: 20, height: 10 }, out)

  assert.deepEqual(cropped, {
    path: out,
    region: { x: 10, y: 5, width: 20, height: 10 },
    width: 20,
    height: 10,
    source: { width: 40, height: 20 },
  })
  const written = decodePng(readFileSync(out))
  assert.equal(written.width, 20, 'the file on disk is the size the answer claims')
  assert.equal(written.height, 10)

  // A region that hangs off the edge is a region, not an error: it is clipped, and the clipped box is
  // what the coordinates will be shifted by.
  const clipped = cropImageRegion(png, { x: 30, y: 15, width: 100, height: 100 }, join(directory, 'clipped.png'))
  assert.deepEqual(clipped.region, { x: 30, y: 15, width: 10, height: 5 })
  assert.equal(clipped.width, 10)
  assert.equal(clipped.height, 5)
})

test('cropImageRegion refuses what it cannot honour, rather than reading the wrong thing', () => {
  // Starting outside the image is not a small crop, it is a different question.
  assert.throws(
    () => cropImageRegion(png, { x: 100, y: 0, width: 10, height: 10 }, join(directory, 'outside.png')),
    /region 落在图片之外/,
  )
  // Only PNG is decoded here, so a JPEG is refused with the two ways out instead of being read whole.
  assert.throws(
    () => cropImageRegion(notAnImage, { x: 0, y: 0, width: 10, height: 10 }, join(directory, 'nope.png')),
    /需要 PNG 输入/,
  )
})

test('a cropped reading comes back in the caller image coordinates', async () => {
  const calls = []
  const recogniseImage = async (path, options) => {
    calls.push({ path, options })
    return {
      engine: 'rapidocr',
      source: 'shared',
      language: options.language,
      elapsedMs: 42,
      dropped: 0,
      lines: [{ text: '保存', score: 0.97, x: 3, y: 4, width: 30, height: 12, box: [[3, 4], [33, 4], [33, 16], [3, 16]] }],
      text: '保存',
      fault: null,
    }
  }
  const crop = (_image, region, outPath) => ({
    path: outPath,
    region: { x: region.x, y: region.y, width: 60, height: 20 },
    width: 60,
    height: 20,
    source: { width: 800, height: 600 },
  })
  const tool = toolWith({ recogniseImage, cropImageRegion: crop, imageSize: () => ({ width: 800, height: 600 }) })

  const result = await tool.execute({ action: 'read', image: 'shot.png', region: '120,240,60,20' }, { cwd: directory })

  assert.equal(result.action, 'read')
  assert.equal(result.image, png, 'a relative image resolves against cwd')
  assert.equal(typeof result.crop, 'string', 'the crop that was recognised is named')
  assert.ok(result.crop.endsWith('.png'))
  assert.deepEqual(result.region, { x: 120, y: 240, width: 60, height: 20 })
  assert.deepEqual(result.origin, { x: 120, y: 240 })
  assert.deepEqual(result.lines, [
    {
      text: '保存',
      score: 0.97,
      x: 123,
      y: 244,
      width: 30,
      height: 12,
      box: [[123, 244], [153, 244], [153, 256], [123, 256]],
    },
  ])
  assert.equal(result.lineCount, 1)
  assert.equal(result.text, '保存')
  assert.equal(result.width, 800, 'the size reported is the caller image, not the crop')
  assert.equal(result.height, 600)
  assert.equal(result.engine, 'rapidocr')
  assert.equal(result.source, 'shared')
  assert.equal(result.fault, null)
  assert.match(result.note, /不是屏幕坐标/, 'the note must say whose pixels these are')
  assert.match(result.note, /crop/, 'the note must point at the crop that was read')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, result.crop, 'the recogniser is handed the crop, not the source file')
  assert.equal(calls[0].options.engine, 'auto')
  assert.equal(calls[0].options.language, 'zh-Hans-CN', 'the configured language is the default')
  assert.equal(calls[0].options.scale, 'auto')
  assert.equal(calls[0].options.timeoutMs, 30_000)
})

test('without a region the source file is read whole, and the two dials are forwarded', async () => {
  const calls = []
  const recogniseImage = async (path, options) => {
    calls.push({ path, options })
    return {
      engine: 'winrt',
      source: 'windows',
      language: null,
      elapsedMs: 150,
      dropped: 0,
      lines: [{ text: 'OK', score: null, x: 1, y: 2, width: 20, height: 10 }],
      text: 'OK',
      fault: { reason: '没有找到共享 OCR 引擎', kind: 'engine', note: '…' },
    }
  }
  const tool = toolWith({ recogniseImage, imageSize: () => ({ width: 40, height: 20 }) })

  const result = await tool.execute(
    { action: 'read', image: png, engine: 'winrt', language: 'en-US', minScore: 0.5 },
    { cwd: directory },
  )

  assert.equal(result.crop, null)
  assert.equal(result.region, null)
  assert.deepEqual(result.origin, { x: 0, y: 0 })
  assert.deepEqual(result.lines[0], { text: 'OK', score: null, x: 1, y: 2, width: 20, height: 10, box: [] })
  assert.equal(calls[0].path, png)
  assert.deepEqual(calls[0].options.minScore, 0.5)
  assert.equal(calls[0].options.engine, 'winrt')
  assert.equal(calls[0].options.language, 'en-US')
  assert.match(result.note, /Windows 自带识别器/, 'a fallback reading must say so')
})

test('every refusal happens before a recogniser is reached', async () => {
  const called = []
  const tool = toolWith({
    recogniseImage: async () => {
      called.push('recognise')
      return { lines: [], text: '', elapsedMs: 0, engine: 'rapidocr', source: 'shared' }
    },
    imageSize: () => ({}),
  })
  const context = { cwd: directory }

  await assert.rejects(() => tool.execute({ action: 'read' }, context), /需要 "image"/)
  await assert.rejects(() => tool.execute({ action: 'read', image: '  ' }, context), /需要 "image"/)
  await assert.rejects(() => tool.execute({ action: 'read', image: 'missing.png' }, context), /图片不存在/)
  await assert.rejects(() => tool.execute({ action: 'read', image: png, engine: 'nope' }, context), /"engine"/)
  await assert.rejects(() => tool.execute({ action: 'read', image: png, minScore: 2 }, context), /"minScore"/)
  await assert.rejects(() => tool.execute({ action: 'read', image: png, region: '1,2,3' }, context), /region/)
  await assert.rejects(() => tool.execute({ action: 'read', image: notAnImage, region: '0,0,10,10' }, context), /需要 PNG 输入/)
  await assert.rejects(() => tool.execute({ action: 'nope', image: png }, context), /unknown action/)

  assert.deepEqual(called, [], 'no recogniser runs for a call that was refused')
})
