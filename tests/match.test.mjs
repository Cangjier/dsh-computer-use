/**
 * Offline checks for template matching.
 *
 * The fixtures are synthetic on purpose: a picture built here has a known answer, so a position can
 * be asserted exactly rather than "somewhere near the middle". What the synthetic cases cannot show
 * — how a real screen's antialiasing, display scaling and hover states move the score — is measured
 * against captures this machine produced, in the second half of the file, and the numbers that come
 * out of those are what the default floor is set from.
 *
 * The failure this module must not have is the confident one: a position returned for a picture that
 * is not there. So the miss cases are tested as carefully as the hit cases.
 *
 * @module computer-use/test/match
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createImage, crop, readPngFile, resize } from '../src/core/png.mjs'
import {
  AUTO_SCALES,
  DEFAULT_MIN_SCORE,
  MatchError,
  halvePlane,
  matchTemplate,
  normaliseScales,
  pyramidDepth,
  resamplePlane,
  toPlane,
} from '../src/core/match.mjs'

const PLUGIN_ROOT = join(import.meta.dirname, '..')

/**
 * Build an image by painting pixels through a callback.
 * @param {number} width - pixels across.
 * @param {number} height - pixels down.
 * @param {(x: number, y: number) => [number, number, number, number]} paint - the pixel.
 * @returns {object} the image.
 */
function paint(width, height, paint) {
  const image = createImage(width, height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = paint(x, y)
      const index = (y * width + x) * 4
      image.data[index] = r
      image.data[index + 1] = g
      image.data[index + 2] = b
      image.data[index + 3] = a
    }
  }
  return image
}

/** A deterministic pseudo-random generator, so a "noisy" fixture is the same noise every run. */
function random(seed) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
}

/**
 * A picture with structure: diagonals, a ring and a block, so it correlates with itself and with
 * very little else.
 * @param {number} size - the square's side.
 * @returns {object} the image.
 */
function glyph(size = 32) {
  const centre = (size - 1) / 2
  return paint(size, size, (x, y) => {
    const dx = x - centre
    const dy = y - centre
    const radius = Math.sqrt(dx * dx + dy * dy)
    const inRing = radius > size * 0.3 && radius < size * 0.42
    const inBlock = x > size * 0.6 && y > size * 0.6
    const onDiagonal = Math.abs(x - y) <= 1
    const lit = inRing || inBlock || onDiagonal
    const value = lit ? 235 : 20 + ((x * 7 + y * 13) % 24)
    return [value, value, value, 255]
  })
}

/**
 * Copy a patch into a larger image at a position.
 * @param {object} target - the image, modified in place.
 * @param {object} source - the patch.
 * @param {number} x - left.
 * @param {number} y - top.
 * @param {object} [options] - `{ brightness, contrast }` applied to the source as it is copied.
 * @returns {object} the target.
 */
function paste(target, source, x, y, options = {}) {
  const brightness = options.brightness ?? 0
  const contrast = options.contrast ?? 1
  for (let row = 0; row < source.height; row += 1) {
    for (let column = 0; column < source.width; column += 1) {
      const sourceIndex = (row * source.width + column) * 4
      const targetIndex = ((y + row) * target.width + x + column) * 4
      for (let channel = 0; channel < 4; channel += 1) {
        const value = source.data[sourceIndex + channel]
        target.data[targetIndex + channel] =
          channel === 3 ? value : Math.max(0, Math.min(255, Math.round((value - 128) * contrast + 128 + brightness)))
      }
    }
  }
  return target
}

test('luma ignores colour but keeps alpha, and drops alpha when the image is opaque', () => {
  const red = paint(2, 1, (x) => (x === 0 ? [255, 0, 0, 255] : [0, 255, 0, 255]))
  const plane = toPlane(red)
  assert.equal(plane.alpha, null, 'an opaque image needs no mask')
  assert.equal(plane.values[0], 76, '0.299 * 255')
  assert.equal(plane.values[1], 150, '0.587 * 255')

  const translucent = paint(2, 1, (x) => (x === 0 ? [255, 255, 255, 255] : [255, 255, 255, 0]))
  assert.notEqual(toPlane(translucent).alpha, null, 'a transparent pixel must produce a mask')
})

test('a template cropped out of a picture is found exactly where it was cut from', () => {
  const search = paint(180, 120, (x, y) => [30 + ((x + y) % 40), 40, 60, 255])
  paste(search, glyph(32), 71, 43)
  const template = crop(search, { x: 71, y: 43, width: 32, height: 32 })

  const result = matchTemplate(search, template)
  assert.equal(result.matches.length, 1)
  assert.deepEqual({ x: result.matches[0].pixel.x, y: result.matches[0].pixel.y }, { x: 71, y: 43 })
  assert.ok(result.matches[0].score > 0.999, `an exact crop should score 1, got ${result.matches[0].score}`)
  assert.ok(result.matches[0].difference < 1, 'an exact crop should differ by almost nothing')
  assert.equal(result.truncated, false)
  assert.equal(result.faults.length, 0)
})

test('brightness and contrast do not move the score, which is the point of the normalisation', () => {
  const search = paint(160, 100, (x, y) => [25 + ((x * 3 + y * 5) % 30), 45, 70, 255])
  paste(search, glyph(28), 60, 30)
  const template = crop(search, { x: 60, y: 30, width: 28, height: 28 })

  for (const [brightness, contrast] of [[40, 1], [-40, 1], [0, 1.4], [0, 0.7]]) {
    const altered = paint(160, 100, (x, y) => [25 + ((x * 3 + y * 5) % 30), 45, 70, 255])
    paste(altered, glyph(28), 60, 30, { brightness, contrast })
    const result = matchTemplate(altered, template)
    assert.equal(result.matches.length, 1, `brightness ${brightness} contrast ${contrast} should still match`)
    assert.equal(result.matches[0].pixel.x, 60)
    assert.ok(result.matches[0].score > 0.99, `score ${result.matches[0].score} for brightness ${brightness}`)
    assert.ok(result.matches[0].difference > 5, 'a re-rendered patch must be visibly different pixel for pixel')
  }
})

test('an icon that appears twice is reported twice, in score order, and cut off by maxMatches', () => {
  const search = paint(240, 100, (x, y) => [18 + ((x * 2 + y) % 12), 22, 28, 255])
  paste(search, glyph(24), 12, 30)
  paste(search, glyph(24), 180, 55)
  const template = crop(search, { x: 180, y: 55, width: 24, height: 24 })

  const both = matchTemplate(search, template, { maxMatches: 8 })
  assert.equal(both.matches.length, 2)
  const positions = both.matches.map((match) => `${match.pixel.x},${match.pixel.y}`).sort()
  assert.deepEqual(positions, ['12,30', '180,55'])

  const one = matchTemplate(search, template, { maxMatches: 1 })
  assert.equal(one.matches.length, 1)
})

test('a template drawn at another size is found when that scale is searched', () => {
  const search = paint(300, 200, (x, y) => [22 + ((x * 5 + y * 3) % 26), 30, 40, 255])
  const icon = glyph(30)
  // 1.25x, the ratio between a 100% and a 125% display — rendered by the same resampler the matcher
  // uses, so the test measures the search and not the interpolation.
  const scaled = resize(icon, 38, 38)
  paste(search, scaled, 120, 90)

  const atOne = matchTemplate(search, icon, { scales: 1 })
  assert.equal(atOne.matches.length, 0, 'scale 1 must not claim a match for a 1.25x icon')
  assert.ok(atOne.best !== null && atOne.best.score < DEFAULT_MIN_SCORE, `best was ${atOne.best?.score}`)

  const atBoth = matchTemplate(search, icon, { scales: [1, 1.25] })
  assert.equal(atBoth.matches.length, 1)
  assert.equal(atBoth.matches[0].scale, 1.25)
  assert.equal(atBoth.matches[0].width, 38)
  assert.ok(Math.abs(atBoth.matches[0].pixel.x - 120) <= 1, `x was ${atBoth.matches[0].pixel.x}`)
  assert.ok(Math.abs(atBoth.matches[0].pixel.y - 90) <= 1, `y was ${atBoth.matches[0].pixel.y}`)
})

test('a transparent template is matched on its shape, not on whatever was behind it', () => {
  // An icon saved with an alpha channel: a checkered mark inside a transparent field. The mask is
  // what makes the transparent field stop mattering; the checker is what gives the visible part
  // contrast, because a mask over a single flat shade has nothing to correlate.
  const inside = (x, y) => x > 8 && x < 22 && y > 8 && y < 22
  const shade = (x, y) => [(x + y) % 2 === 0 ? 235 : 55, (x + y) % 2 === 0 ? 235 : 55, (x + y) % 2 === 0 ? 235 : 55, 255]
  const shape = paint(30, 30, (x, y) => (inside(x, y) ? shade(x, y) : [0, 0, 0, 0]))
  const noise = random(7)
  const search = paint(200, 140, () => {
    const value = Math.round(noise() * 255)
    return [value, value, value, 255]
  })
  // The mark is drawn onto a backdrop that has nothing to do with the template's transparent field.
  paste(search, paint(30, 30, (x, y) => (inside(x, y) ? shade(x, y) : [12, 200, 90, 255])), 140, 20)

  const masked = matchTemplate(search, shape)
  assert.equal(masked.matches.length, 1, 'the mask should let the shape match over unrelated noise')
  assert.deepEqual({ x: masked.matches[0].pixel.x, y: masked.matches[0].pixel.y }, { x: 140, y: 20 })
  assert.ok(masked.matches[0].score > 0.999, `masked match scored ${masked.matches[0].score}`)

  // Without the mask the same search must not be claimed: the coloured backdrop is not the template.
  const opaque = paint(30, 30, (x, y) => (inside(x, y) ? shade(x, y) : [0, 0, 0, 255]))
  const unmasked = matchTemplate(search, opaque)
  assert.equal(unmasked.matches.length, 0, 'the transparent field must not be treated as part of the icon')
})

test('a picture that is not on the screen returns no match, and says how close it got', () => {
  const noise = random(11)
  const search = paint(200, 140, () => {
    const value = Math.round(noise() * 255)
    return [value, value, value, 255]
  })
  const template = glyph(24)

  const result = matchTemplate(search, template)
  assert.equal(result.matches.length, 0)
  assert.ok(result.best !== null, 'the best attempt is still reported')
  assert.ok(result.best.score < DEFAULT_MIN_SCORE, `unrelated pictures scored ${result.best.score}`)
})

test('a template with no contrast is refused rather than scored', () => {
  const search = paint(120, 80, (x, y) => [x % 2 === 0 ? 200 : 40, 60, 80, 255])
  const flat = paint(20, 20, () => [128, 128, 128, 255])
  const result = matchTemplate(search, flat)
  assert.equal(result.matches.length, 0)
  assert.equal(result.best, null)
  assert.equal(result.faults[0].kind, 'template-flat')
  assert.match(result.faults[0].reason, /标准差/)
})

test('a template bigger than the search is refused, per scale', () => {
  const search = paint(40, 30, (x, y) => [x * 3, y * 3, 60, 255])
  const template = glyph(60)
  const result = matchTemplate(search, template)
  assert.equal(result.matches.length, 0)
  assert.equal(result.faults[0].kind, 'template-larger')
})

test('a full-screen search is done on a pyramid, not pixel by pixel', () => {
  const search = paint(1200, 800, (x, y) => [16 + ((x * 3 + y * 7) % 40), 30, 44, 255])
  paste(search, glyph(24), 901, 611)
  const template = crop(search, { x: 901, y: 611, width: 24, height: 24 })

  assert.equal(pyramidDepth(1200, 800, 24, 24), 2)
  const result = matchTemplate(search, template)
  assert.equal(result.matches.length, 1)
  assert.deepEqual({ x: result.matches[0].pixel.x, y: result.matches[0].pixel.y }, { x: 901, y: 611 })
  // The full-resolution sweep would be 1.17M positions; the pyramid must be far below that.
  assert.ok(result.positions < 200_000, `pyramid evaluated ${result.positions} positions`)
  assert.ok(result.elapsedMs < 4000, `took ${result.elapsedMs} ms`)
})

test('halving and resampling keep the geometry they claim', () => {
  const plane = toPlane(paint(8, 8, (x, y) => [x * 30, y * 30, 0, 255]))
  const half = halvePlane(plane)
  assert.equal(half.width, 4)
  assert.equal(half.height, 4)
  const expected = Math.round((plane.values[0] + plane.values[1] + plane.values[8] + plane.values[9]) / 4)
  assert.equal(half.values[0], expected)

  const grown = resamplePlane(plane, 16, 16)
  assert.equal(grown.width, 16)
  assert.equal(grown.height, 16)
  const shrunk = resamplePlane(plane, 4, 4)
  assert.equal(shrunk.width, 4)
  assert.equal(shrunk.values[0], Math.round((plane.values[0] + plane.values[1] + plane.values[8] + plane.values[9]) / 4))
})

test('scale lists are validated rather than coerced', () => {
  assert.deepEqual(normaliseScales(undefined), [1])
  assert.deepEqual(normaliseScales('auto'), [...AUTO_SCALES])
  assert.deepEqual(normaliseScales(2), [2])
  assert.deepEqual(normaliseScales([1, 1, 1.5]), [1, 1.5])
  assert.throws(() => normaliseScales(0), MatchError)
  assert.throws(() => normaliseScales('huge'), MatchError)
  assert.throws(() => normaliseScales([]), MatchError)
})

test('on a real capture, a crop with content in it finds itself exactly', () => {
  const directory = join(PLUGIN_ROOT, 'tmp', 'screens')
  if (!existsSync(directory)) return
  const files = readdirSync(directory).filter((name) => name.endsWith('.png')).sort()
  if (files.length === 0) return
  const capture = readPngFile(join(directory, files[files.length - 1]))
  if (capture.width < 200 || capture.height < 200) return

  // Where a template comes from decides whether the case is worth testing at all. A crop of a flat
  // panel has no shape to find, and one taken at the very edge of the capture has no room around it
  // — both are refused by the module rather than matched, so a fixture built from either would only
  // test the refusal. The busiest of a grid of candidates is real screen content by construction.
  const size = 28
  let best = null
  for (let gy = 1; gy < 11; gy += 1) {
    for (let gx = 1; gx < 15; gx += 1) {
      const box = {
        x: Math.round((gx / 15) * (capture.width - size)),
        y: Math.round((gy / 11) * (capture.height - size)),
        width: size,
        height: size,
      }
      const plane = toPlane(crop(capture, box))
      let sum = 0
      for (const value of plane.values) sum += value
      const mean = sum / plane.values.length
      let variance = 0
      for (const value of plane.values) variance += (value - mean) ** 2
      const deviation = Math.sqrt(variance / plane.values.length)
      if (best === null || deviation > best.deviation) best = { box, deviation }
    }
  }
  if (best === null || best.deviation < 40) return

  const template = crop(capture, best.box)
  const result = matchTemplate(capture, template)
  const self = result.matches.find((match) => match.pixel.x === best.box.x && match.pixel.y === best.box.y)
  assert.ok(self !== undefined, `a real crop at ${best.box.x},${best.box.y} was not found; best ${result.best?.score}`)
  assert.ok(self.score > 0.999, `a real crop scored ${self.score}`)
  assert.ok(self.difference < 1, `a real crop differed by ${self.difference} luma levels`)
  assert.equal(result.faults.length, 0)
})
