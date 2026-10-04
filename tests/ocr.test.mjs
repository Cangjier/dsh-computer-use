/**
 * The pure part of reading text off a screenshot: region parsing, scaling, matching, and the image
 * header reader that `scale: "auto"` depends on.
 *
 * None of this needs a screen, a window or a process, which is exactly why it is worth testing: it is
 * the arithmetic that a wrong answer would hide behind a plausible-looking click.
 *
 * @module computer-use/test/ocr
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AUTO_TARGET_LONG_SIDE,
  OcrError,
  findLines,
  imageSize,
  normaliseText,
  parseRegion,
  resolveScale,
  winrtArguments,
} from '../src/core/ocr.mjs'

const directory = mkdtempSync(join(tmpdir(), 'computer-use-ocr-'))

/** A minimal PNG: signature, IHDR length and type, width and height. */
function pngHeader(width, height) {
  const buffer = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'latin1')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

/** A minimal JPEG: SOI, then a frame header carrying the dimensions. */
function jpegHeader(width, height) {
  const buffer = Buffer.alloc(20)
  buffer[0] = 0xff
  buffer[1] = 0xd8
  buffer[2] = 0xff
  buffer[3] = 0xc0
  buffer.writeUInt16BE(17, 4)
  buffer[6] = 8
  buffer.writeUInt16BE(height, 7)
  buffer.writeUInt16BE(width, 9)
  return buffer
}

test('parseRegion accepts both spellings and refuses nonsense', () => {
  assert.equal(parseRegion(undefined), null)
  assert.equal(parseRegion(''), null)
  assert.deepEqual(parseRegion('10,20,300,40'), { x: 10, y: 20, width: 300, height: 40 })
  assert.deepEqual(parseRegion({ x: 10, y: 20, width: 300, height: 40 }), { x: 10, y: 20, width: 300, height: 40 })
  // A negative origin is clamped: it is a crop, and a crop cannot start before the image.
  assert.deepEqual(parseRegion({ x: -5, y: -5, width: 10, height: 10 }), { x: 0, y: 0, width: 10, height: 10 })
  assert.throws(() => parseRegion('10,20,300'), OcrError)
  assert.throws(() => parseRegion({ x: 1, y: 2 }), OcrError)
  assert.throws(() => parseRegion(42), OcrError)
})

test('resolveScale follows the auto rule and refuses to invent detail', () => {
  assert.equal(resolveScale({ scale: 'auto', width: 500, height: 400 }), 2)
  assert.equal(resolveScale({ scale: 'auto', width: 2000, height: 1000 }), 1)
  // Three times is the ceiling: past that, interpolation invents more than it recovers.
  assert.equal(resolveScale({ scale: 'auto', width: 100, height: 100 }), 3)
  assert.equal(resolveScale({ scale: 2 }), 2)
  assert.equal(resolveScale({ scale: -1 }), 1)
  assert.equal(resolveScale({ scale: 'auto' }), 1, 'without dimensions nothing can be decided')
  assert.equal(resolveScale({ scale: 'auto', width: AUTO_TARGET_LONG_SIDE / 2, height: 10 }), 2)
})

test('normaliseText removes case and the spacing a recogniser inserts', () => {
  assert.equal(normaliseText('音 频'), '音频')
  assert.equal(normaliseText('TypeScript'), 'typescript')
  assert.equal(normaliseText('  A B  '), 'ab')
})

test('findLines matches case- and space-insensitively, in reading order, with centres', () => {
  const lines = [
    { text: '开始 演示', x: 100, y: 200, width: 80, height: 20 },
    { text: 'Cancel', x: 300, y: 200, width: 60, height: 20 },
    { text: '开始演示', x: 100, y: 300, width: 80, height: 20 },
  ]
  const matches = findLines(lines, '开始演示')
  assert.equal(matches.length, 2, 'both spellings must match')
  assert.deepEqual(matches[0].center, { x: 140, y: 210 })
  assert.equal(matches[0].y < matches[1].y, true, 'reading order is by y then x')

  assert.equal(findLines(lines, 'cancel').length, 1, 'matching ignores case')
  // Both spellings normalise to the same key, so an exact match finds both; what exact changes is
  // whether a PARTIAL line counts, and `开始` is a prefix of both lines.
  assert.equal(findLines(lines, '开始演示', { match: 'exact' }).length, 2)
  assert.equal(findLines(lines, '开始').length, 2, 'contains matches a prefix')
  assert.equal(findLines(lines, '开始', { match: 'exact' }).length, 0, 'exact requires the whole line')
  assert.equal(findLines(lines, ['nope']).length, 0)
  assert.equal(findLines(lines, []).length, 0)
  assert.equal(findLines(lines, '   ').length, 0)
})

test('imageSize reads PNG and JPEG headers without a media probe', () => {
  const png = join(directory, 'shot.png')
  writeFileSync(png, pngHeader(1200, 1013))
  assert.deepEqual(imageSize(png), { width: 1200, height: 1013 })

  const jpg = join(directory, 'shot.jpg')
  writeFileSync(jpg, jpegHeader(640, 480))
  assert.deepEqual(imageSize(jpg), { width: 640, height: 480 })

  const unknown = join(directory, 'shot.bin')
  writeFileSync(unknown, Buffer.from('not an image at all'))
  assert.deepEqual(imageSize(unknown), {})

  assert.deepEqual(imageSize(join(directory, 'missing.png')), {}, 'a missing file is not an exception here')
})

test('winrtArguments only asks for what it was given', () => {
  const bare = winrtArguments('shot.png', {})
  assert.ok(bare.includes('-Path'))
  assert.ok(!bare.includes('-Scale'))
  assert.ok(!bare.includes('-Region'))
  assert.ok(!bare.includes('-Language'))

  const explicit = winrtArguments('shot.png', { scale: 3, language: 'en-US', region: { x: 1, y: 2, width: 30, height: 40 } })
  assert.deepEqual(explicit.slice(explicit.indexOf('-Scale'), explicit.indexOf('-Scale') + 2), ['-Scale', '3'])
  assert.deepEqual(explicit.slice(explicit.indexOf('-Region'), explicit.indexOf('-Region') + 2), ['-Region', '1,2,30,40'])
  assert.deepEqual(explicit.slice(explicit.indexOf('-Language'), explicit.indexOf('-Language') + 2), ['-Language', 'en-US'])

  // `auto` on a small region enlarges; on a large one it asks for nothing.
  const small = winrtArguments('shot.png', { scale: 'auto', region: { x: 0, y: 0, width: 200, height: 100 } })
  assert.ok(small.includes('-Scale'))
  const large = winrtArguments('shot.png', { scale: 'auto', region: { x: 0, y: 0, width: 1920, height: 1080 } })
  assert.ok(!large.includes('-Scale'))
})
