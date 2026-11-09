/**
 * Offline checks for the PNG reader, the difference field, and the pointer measurement built on them.
 *
 * The decoder is tested by round-tripping through the encoder this module also provides, and by decoding a
 * capture this machine actually produced — a file written by `System.Drawing` through the plugin's own
 * screenshot path, stored under `tmp/`. That combination is deliberate: a hand-built fixture would pass
 * against a decoder that disagrees with .NET about filters, and .NET is what writes every capture.
 *
 * The pointer measurement is the part that earns the most caution, because its failure mode is a
 * *confident* answer: a wrong centroid produces a scale that is wrong by exactly as much, and every click
 * afterwards is wrong by a growing distance while the calibration reports success.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  PngError,
  changedBounds,
  centroid,
  createImage,
  crop,
  crc32,
  decodePng,
  difference,
  encodePng,
  getPixel,
  readPngFile,
  resize,
  setPixel,
  toRgb24,
} from '../src/core/png.mjs'
import { differenceClusters, findPointerInDifference } from '../src/core/calibrate.mjs'

const PLUGIN_ROOT = join(import.meta.dirname, '..')
const SCRATCH = join(PLUGIN_ROOT, 'tmp', 'test-png')

test('an image encodes and decodes back to the same pixels', () => {
  const image = createImage(40, 24, [10, 20, 30, 255])
  setPixel(image, 5, 7, [255, 0, 0, 255])
  setPixel(image, 39, 23, [0, 255, 0, 255])
  const decoded = decodePng(encodePng(image))
  assert.equal(decoded.width, 40)
  assert.equal(decoded.height, 24)
  assert.deepEqual(getPixel(decoded, 5, 7), [255, 0, 0, 255])
  assert.deepEqual(getPixel(decoded, 39, 23), [0, 255, 0, 255])
  assert.deepEqual(getPixel(decoded, 0, 0), [10, 20, 30, 255])
})

/** One PNG chunk: length, type, body, CRC. */
function chunk(type, body) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  const payload = Buffer.concat([Buffer.from(type, 'ascii'), body])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(payload) >>> 0)
  return Buffer.concat([length, payload, crc])
}

/** The Paeth predictor, as the encoder side of a filter needs it. */
function paethLeft(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

/** Encode one row with a chosen PNG filter, against the row above it. */
function filterRow(type, raw, previous, bpp) {
  const out = Buffer.alloc(raw.length)
  for (let index = 0; index < raw.length; index += 1) {
    const left = index >= bpp ? raw[index - bpp] : 0
    const up = previous === null ? 0 : previous[index]
    const upLeft = previous !== null && index >= bpp ? previous[index - bpp] : 0
    const predict = type === 1 ? left : type === 2 ? up : type === 3 ? (left + up) >> 1 : type === 4 ? paethLeft(left, up, upLeft) : 0
    out[index] = (raw[index] - predict) & 0xff
  }
  return out
}

test('every PNG row filter decodes back to the pixels it encodes', () => {
  // The plugin's own captures use filter type 2 only, which never consults the per-pixel step — so a
  // decoder that gets that step wrong passes every round-trip test and still turns any PNG written by
  // another tool into noise of exactly the right size. This fixture uses all five filters, one per row.
  const width = 4
  const height = 5
  const bpp = 3
  const rows = []
  for (let y = 0; y < height; y += 1) {
    const raw = Buffer.alloc(width * bpp)
    for (let x = 0; x < width; x += 1) {
      raw[x * 3] = (20 + x * 7 + y * 11) & 0xff
      raw[x * 3 + 1] = (200 - x * 5 - y * 13) & 0xff
      raw[x * 3 + 2] = (90 + x * 3 + y * 17) & 0xff
    }
    rows.push(raw)
  }

  const scanlines = rows.map((raw, y) =>
    Buffer.concat([Buffer.from([y]), filterRow(y, raw, y === 0 ? null : rows[y - 1], bpp)]),
  )

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(scanlines))),
    chunk('IEND', Buffer.alloc(0)),
  ])

  const decoded = decodePng(bytes)
  assert.equal(decoded.width, width)
  assert.equal(decoded.height, height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      assert.deepEqual(
        getPixel(decoded, x, y),
        [rows[y][x * 3], rows[y][x * 3 + 1], rows[y][x * 3 + 2], 255],
        `filter type ${y} must decode row ${y} pixel ${x} back to what was encoded`,
      )
    }
  }
})

test('a corrupt file is refused rather than decoded into noise', () => {  const bytes = encodePng(createImage(8, 8))
  const corrupt = Buffer.from(bytes)
  // Break one byte of the IDAT body: the CRC check is what catches it.
  corrupt[corrupt.length - 20] = corrupt[corrupt.length - 20] ^ 0xff
  assert.throws(() => decodePng(corrupt), PngError)
  assert.throws(() => decodePng(Buffer.from('not a png at all')), PngError)
  assert.throws(() => decodePng(Buffer.alloc(0)), PngError)
})

test('a truncated file is refused', () => {
  const bytes = encodePng(createImage(32, 32))
  assert.throws(() => decodePng(bytes.subarray(0, bytes.length - 12)), PngError)
})

test('the decoder reads a real capture from this machine', () => {
  const directory = join(PLUGIN_ROOT, 'tmp', 'screens')
  if (!existsSync(directory)) return
  const files = readdirSync(directory).filter((name) => name.endsWith('.png'))
  if (files.length === 0) return
  const image = readPngFile(join(directory, files[0]))
  assert.ok(image.width > 100 && image.height > 100, `${files[0]} decoded to ${image.width}x${image.height}`)
  assert.equal(image.data.length, image.width * image.height * 4)
  assert.equal(image.colorType, 6, '.NET writes truecolour with alpha')
  assert.equal(image.bitDepth, 8)
})

test('cropping and resizing keep the geometry they claim', () => {
  const image = createImage(100, 50, [0, 0, 0, 255])
  setPixel(image, 10, 10, [255, 255, 255, 255])
  const piece = crop(image, { x: 10, y: 10, width: 20, height: 20 })
  assert.equal(piece.width, 20)
  assert.deepEqual(getPixel(piece, 0, 0), [255, 255, 255, 255])
  const rgb = toRgb24(image)
  assert.equal(rgb.length, 100 * 50 * 3)
})

test('shrinking averages a block rather than sampling one pixel of it', () => {
  // Point sampling would give an anti-aliased glyph a coin-flip value per output pixel, which is the
  // difference between a readable label and a speckled one after a downscale.
  const image = createImage(4, 4, [0, 0, 0, 255])
  for (let y = 0; y < 2; y += 1) for (let x = 0; x < 2; x += 1) setPixel(image, x, y, [255, 255, 255, 255])
  const half = resize(image, 2, 2)
  assert.equal(half.width, 2)
  assert.deepEqual(getPixel(half, 0, 0), [255, 255, 255, 255])
  assert.deepEqual(getPixel(half, 1, 1), [0, 0, 0, 255])
  // The averaging is what this asserts: a 50/50 quadrant becomes grey, and a point sample would have made
  // it white or black.
  const mixed = createImage(4, 4, [0, 0, 0, 255])
  setPixel(mixed, 0, 0, [255, 255, 255, 255])
  const grey = resize(mixed, 2, 2)
  assert.deepEqual(getPixel(grey, 0, 0), [64, 64, 64, 255], 'one white of four is 64, not 255 and not 0')
})

test('a resize to the same size copies rather than returning the same buffer', () => {
  const image = createImage(8, 8, [7, 8, 9, 255])
  const same = resize(image, 8, 8)
  assert.ok(!same.data.equals ? false : true)
  same.data[0] = 200
  assert.equal(image.data[0], 7, 'the original must not be aliased')
})

test('the difference field finds only what changed', () => {
  const before = createImage(50, 40, [40, 40, 40, 255])
  const after = { width: 50, height: 40, data: Buffer.from(before.data) }
  for (let y = 10; y < 20; y += 1) for (let x = 10; x < 20; x += 1) setPixel(after, x, y, [200, 200, 200, 255])
  const field = difference(before, after)
  assert.equal(field.changed, 100)
  const box = changedBounds(field, 16)
  assert.deepEqual({ x: box.x, y: box.y, width: box.width, height: box.height }, { x: 10, y: 10, width: 10, height: 10 })
  const weight = centroid(field, box)
  assert.equal(weight.x, 14.5)
  assert.equal(weight.y, 14.5)
})

test('a difference between different sizes is refused', () => {
  assert.throws(() => difference(createImage(10, 10), createImage(11, 10)), PngError)
})

test('two identical captures report no change', () => {
  const image = createImage(60, 40, [90, 90, 90, 255])
  const bytes = encodePng(image)
  const field = difference(decodePng(bytes), decodePng(bytes))
  assert.equal(field.changed, 0)
  assert.equal(changedBounds(field, 16), null)
})

/**
 * Build the pair of captures a calibration probe compares: the same screen with and without a mark at a
 * known position.
 *
 * @param {number} width - capture width.
 * @param {number} height - capture height.
 * @param {number} markX - where to draw the mark.
 * @param {number} markY - where to draw it.
 * @param {number} [radius] - its half-size.
 * @returns {{background: Buffer, withMark: Buffer, mark: {x: number, y: number}}} the two PNGs and the mark.
 */
function probePair(width, height, markX, markY, radius = 6) {
  const background = createImage(width, height, [60, 70, 80, 255])
  const withMark = { width, height, data: Buffer.from(background.data) }
  for (let y = markY - radius; y <= markY + radius; y += 1) {
    for (let x = markX - radius; x <= markX + radius; x += 1) setPixel(withMark, x, y, [255, 255, 255, 255])
  }
  return { background: encodePng(background), withMark: encodePng(withMark), mark: { x: markX, y: markY } }
}

test('the pointer is found where it was drawn', () => {
  const pair = probePair(200, 150, 40, 30)
  const found = findPointerInDifference(pair.background, pair.withMark, { cursorWidth: 12 })
  assert.equal(found.found, true)
  assert.ok(Math.abs(found.center.x - pair.mark.x) < 1, `x: found ${found.center.x}, drew ${pair.mark.x}`)
  assert.ok(Math.abs(found.center.y - pair.mark.y) < 1, `y: found ${found.center.y}, drew ${pair.mark.y}`)
})

test('the mark offsets are independent of where it was drawn, which is what makes the fit exact', () => {
  // The centroid of the same sprite has to move by exactly the same amount the sprite did. If it did not, a
  // two-probe scale measurement would come out wrong and every click afterwards would drift.
  const offsets = []
  for (const [x, y] of [[30, 30], [150, 30], [30, 110], [150, 110]]) {
    const pair = probePair(200, 150, x, y)
    const found = findPointerInDifference(pair.background, pair.withMark, { cursorWidth: 12 })
    offsets.push({ dx: found.center.x - x, dy: found.center.y - y })
  }
  for (const offset of offsets) {
    assert.ok(Math.abs(offset.dx - offsets[0].dx) < 0.01, `the x offset moved: ${JSON.stringify(offsets)}`)
    assert.ok(Math.abs(offset.dy - offsets[0].dy) < 0.01, `the y offset moved: ${JSON.stringify(offsets)}`)
  }
})

test('an unchanged pair is reported as no cursor rather than as position zero', () => {
  const background = encodePng(createImage(120, 90, [20, 30, 40, 255]))
  const found = findPointerInDifference(background, background)
  assert.equal(found.found, false)
  assert.equal(found.center, null)
  assert.match(found.reason, /完全相同/)
})

test('a whole screen that changed is not mistaken for a cursor', () => {
  // The failure this guard exists for: a video, an animation or a scrolling page changes far more than a
  // pointer does, and a bounding box over all of it would be centred somewhere meaningless.
  const before = encodePng(createImage(200, 150, [10, 10, 10, 255]))
  const after = encodePng(createImage(200, 150, [240, 240, 240, 255]))
  const found = findPointerInDifference(before, after, { cursorWidth: 12 })
  assert.equal(found.found, false)
  assert.match(found.reason, /光标|大得多/)
})

test('a small cluster beside an unrelated animation is still found', () => {
  // The measured case: the desktop is animating somewhere else while the pointer mark appears. The clusters
  // are separated by connectivity, and the one that looks like a cursor wins.
  const background = createImage(400, 300, [120, 130, 140, 255])
  const withMark = { width: 400, height: 300, data: Buffer.from(background.data) }
  // The animation: a small block that moved.
  for (let y = 250; y < 258; y += 1) for (let x = 300; x < 308; x += 1) setPixel(background, x, y, [0, 0, 0, 255])
  for (let y = 252; y < 260; y += 1) for (let x = 304; x < 312; x += 1) setPixel(withMark, x, y, [0, 0, 0, 255])
  // The cursor.
  for (let y = 50; y < 68; y += 1) for (let x = 100; x < 112; x += 1) setPixel(withMark, x, y, [255, 255, 255, 255])

  const found = findPointerInDifference(encodePng(background), encodePng(withMark), { cursorWidth: 32 })
  assert.equal(found.found, true)
  assert.ok(found.clusters >= 2, `expected the animation to be its own cluster, saw ${found.clusters}`)
  assert.ok(found.center.x >= 100 && found.center.x <= 112, `picked the wrong cluster: ${JSON.stringify(found.center)}`)
  assert.ok(found.center.y >= 50 && found.center.y <= 68, `picked the wrong cluster: ${JSON.stringify(found.center)}`)
})

test('the cluster walk separates two changes that are far apart', () => {
  const before = createImage(100, 60, [0, 0, 0, 255])
  const after = { width: 100, height: 60, data: Buffer.from(before.data) }
  setPixel(after, 5, 5, [255, 255, 255, 255])
  setPixel(after, 90, 50, [255, 255, 255, 255])
  const clusters = differenceClusters(difference(before, after), 16)
  assert.equal(clusters.length, 2)
  assert.deepEqual(clusters.map((cluster) => cluster.box.width), [1, 1])
})

test('reading a file that does not exist says so, with the path', () => {
  assert.throws(() => readPngFile(join(SCRATCH, 'definitely-not-here.png')), PngError)
})

test('a written file is byte-identical to the encoded buffer', () => {
  const image = createImage(16, 16, [1, 2, 3, 255])
  const bytes = encodePng(image)
  mkdirSync(SCRATCH, { recursive: true })
  const path = join(SCRATCH, 'roundtrip.png')
  writeFileSync(path, bytes)
  assert.ok(readFileSync(path).equals(bytes))
  rmSync(path, { force: true })
})
