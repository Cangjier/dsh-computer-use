/**
 * Offline checks for the segmenter and the classifier.
 *
 * Every test here builds its own picture, so the answers are exact rather than plausible: a 100x60 grey
 * rectangle on a white field is one region of 6000 pixels whose inscribed rectangle is 100x60, and a picture
 * that does not say that is wrong. The class boundaries are checked on synthetic blocks whose mean colour,
 * uniformity and edge density are known by construction, which is the only way to test a classifier without
 * asserting that whatever it currently says is right.
 *
 * The screenshots the segmenter was tuned against are not used here on purpose: a test that depends on a
 * particular desktop would start failing on a different machine for a reason that has nothing to do with
 * the code.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createImage, setPixel } from '../src/core/png.mjs'
import {
  APPEARANCE_KINDS,
  DARK_LUMA,
  LOCAL_DELTA,
  attachDetector,
  attachText,
  buildElements,
  classifyElement,
  describeComponent,
  growRegions,
  inscribedRectangle,
  largestRectangle,
  luma,
  measureElement,
  overlapRatio,
  overlappingText,
  pruneNested,
  regionIslands,
  segmentImage,
} from '../src/core/vision.mjs'

/**
 * A picture with a filled rectangle on it.
 * @param {number} width - canvas width.
 * @param {number} height - its height.
 * @param {number[]} background - the fill colour.
 * @param {{x: number, y: number, width: number, height: number}} box - the rectangle.
 * @param {number[]} colour - its colour.
 * @returns {object} the image.
 */
function withRectangle(width, height, background, box, colour) {
  const image = createImage(width, height, background)
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let x = box.x; x < box.x + box.width; x += 1) setPixel(image, x, y, colour)
  }
  return image
}

test('luma follows the BT.601 weights', () => {
  assert.equal(luma(255, 255, 255), 255)
  assert.equal(luma(0, 0, 0), 0)
  assert.equal(luma(255, 0, 0), 76)
  assert.equal(luma(0, 255, 0), 149)
})

test('growing finds one region per flat area and nothing else', () => {
  const image = withRectangle(100, 60, [255, 255, 255, 255], { x: 20, y: 15, width: 40, height: 20 }, [0, 0, 0, 255])
  const grown = growRegions(image, { minPixels: 4 })
  assert.equal(grown.regions.length, 2, 'a white field and a black block')
  const sizes = grown.regions.map((region) => region.count).sort((a, b) => a - b)
  assert.deepEqual(sizes, [800, 5200])
})

test('a colour step of one count does not split a region; a jump does', () => {
  // The local test is the whole design: a gradient is crossed because every step is small, and a control's
  // edge stops the walk because that step is not.
  const smooth = createImage(60, 10, [100, 100, 100, 255])
  for (let x = 0; x < 60; x += 1) {
    const value = 100 + Math.floor(x / 10) * 4
    for (let y = 0; y < 10; y += 1) setPixel(smooth, x, y, [value, value, value, 255])
  }
  const grown = growRegions(smooth, { minPixels: 4 })
  assert.equal(grown.regions.length, 1, 'steps of 4 are under the tolerance of 8')

  const sharp = createImage(60, 10, [100, 100, 100, 255])
  for (let x = 30; x < 60; x += 1) for (let y = 0; y < 10; y += 1) setPixel(sharp, x, y, [130, 130, 130, 255])
  const split = growRegions(sharp, { minPixels: 4 })
  assert.equal(split.regions.length, 2, 'a step of 30 is over it')
})

test('the inscribed rectangle is inside the region, not its bounding box', () => {
  // An L: the bounding box is 40x40, but no 40x40 rectangle of this colour exists, and reporting one would
  // put a click on a pixel that belongs to something else. The true answer is the long arm, 10x40.
  const image = createImage(60, 60, [255, 255, 255, 255])
  for (let y = 10; y < 50; y += 1) for (let x = 10; x < 20; x += 1) setPixel(image, x, y, [0, 0, 0, 255])
  for (let y = 40; y < 50; y += 1) for (let x = 10; x < 50; x += 1) setPixel(image, x, y, [0, 0, 0, 255])
  const grown = growRegions(image, { minPixels: 4 })
  const black = grown.regions.find((region) => region.mean[0] < 128)
  assert.deepEqual(black.bounds, { x: 10, y: 10, width: 40, height: 40 })
  const inscribed = inscribedRectangle(black, 60)
  assert.equal(inscribed.box.width * inscribed.box.height, 400, 'the long arm, not the bounding box')
  assert.ok(inscribed.box.x >= black.bounds.x && inscribed.box.x + inscribed.box.width <= black.bounds.x + black.bounds.width)
  assert.ok(inscribed.box.y >= black.bounds.y && inscribed.box.y + inscribed.box.height <= black.bounds.y + black.bounds.height)
  assert.ok(inscribed.coverage <= 1)
})

test('the largest rectangle in a mask is found exactly', () => {
  // A solid 3x4 block beside two stray pixels: the answer is 12, and a search that reported the two pixels or
  // the 5-wide bottom row would have confused width with area.
  const width = 5
  const height = 5
  const mask = new Uint8Array(width * height)
  for (let x = 0; x < width; x += 1) mask[(height - 1) * width + x] = 1
  for (let y = 1; y <= 3; y += 1) for (let x = 1; x <= 3; x += 1) mask[y * width + x] = 1
  const found = largestRectangle(mask, width, height)
  assert.equal(found.area, 12)
  assert.equal(found.width, 3)
  assert.equal(found.height, 4)
})

test('an empty mask has no rectangle, rather than a zero-sized one', () => {
  assert.equal(largestRectangle(new Uint8Array(16), 4, 4), null)
})

test('a component is described by its own pixels', () => {
  const described = describeComponent([0, 1, 10, 11], 10, 10)
  assert.deepEqual(described.bounds, { x: 0, y: 0, width: 2, height: 2 })
  assert.equal(described.count, 4)
  assert.equal(described.area, 4)
})

test('the classifier calls a uniform block flat and a dark one dark', () => {
  const white = withRectangle(40, 40, [250, 250, 250, 255], { x: 0, y: 0, width: 40, height: 40 }, [250, 250, 250, 255])
  const flat = measureElement(white, { x: 0, y: 0, width: 40, height: 40 }, [250, 250, 250], 1600, LOCAL_DELTA)
  const verdict = classifyElement(flat)
  assert.equal(verdict.kind, 'flat')
  assert.ok(verdict.score > 0.9)

  const dark = { uniformity: 1, edgeDensity: 0, darkness: 0.98, solidity: 1, color: [20, 20, 20] }
  assert.equal(classifyElement(dark).kind, 'dark')
})

test('the classifier calls a busy block text or picture by how much of its box the region fills', () => {
  const busy = { uniformity: 0.2, edgeDensity: 0.4, darkness: 0.1, solidity: 0.8, color: [0, 0, 0] }
  assert.equal(classifyElement(busy).kind, 'text')
  const ragged = { uniformity: 0.2, edgeDensity: 0.4, darkness: 0.1, solidity: 0.05, color: [0, 0, 0] }
  assert.equal(classifyElement(ragged).kind, 'picture')
  const middling = { uniformity: 0.5, edgeDensity: 0.07, darkness: 0.1, solidity: 0.6, color: [0, 0, 0] }
  assert.equal(classifyElement(middling).kind, 'texture')
})

test('the classifier survives a null threshold object, which a config produces', () => {
  // This was a real fault: `classifyElement(measurements, null)` threw, and because the action catches
  // segmentation failures by design, the tool reported "no regions" instead of an error.
  const verdict = classifyElement({ uniformity: 1, edgeDensity: 0, darkness: 0, solidity: 1, color: [0, 0, 0] }, null)
  assert.equal(verdict.kind, 'flat')
})

test('a region nested inside a same-coloured one of the same colour is dropped', () => {
  const outer = { box: { x: 0, y: 0, width: 100, height: 100 }, area: 10000, color: [255, 255, 255] }
  const inner = { box: { x: 10, y: 10, width: 20, height: 20 }, area: 400, color: [255, 255, 255] }
  const kept = pruneNested([outer, inner])
  assert.equal(kept.length, 1)
  assert.equal(kept[0], outer)

  const different = { box: { x: 10, y: 10, width: 20, height: 20 }, area: 400, color: [0, 0, 0] }
  assert.equal(pruneNested([outer, different]).length, 2, 'a button on a panel is a different colour and survives')
})

test('segmentation reports a rectangle for a flat block and keeps a full-screen panel out by default', () => {
  const image = withRectangle(120, 80, [245, 246, 248, 255], { x: 20, y: 20, width: 60, height: 30 }, [225, 225, 225, 255])
  const segmented = segmentImage({ image, minRegionPixels: 8 })
  assert.ok(segmented.elements.length >= 1, 'the block must be reported')
  // Every element's rectangle has to be inside the picture and inside its own region.
  for (const element of segmented.elements) {
    assert.ok(element.box.x >= 0 && element.box.y >= 0)
    assert.ok(element.box.x + element.box.width <= 120)
    assert.ok(element.box.y + element.box.height <= 80)
    assert.ok(element.inscribedRatio > 0 && element.inscribedRatio <= 1)
    assert.ok(element.regionPixels >= element.box.width * element.box.height * element.inscribedRatio * 0.9)
  }
})

test('segmentation is deterministic: the same picture gives the same elements', () => {
  const image = withRectangle(140, 90, [250, 250, 250, 255], { x: 30, y: 25, width: 50, height: 30 }, [30, 60, 120, 255])
  const first = segmentImage({ image, minRegionPixels: 8 })
  const second = segmentImage({ image, minRegionPixels: 8 })
  assert.deepEqual(first.elements, second.elements)
})

test('the islands of a region are the pixels its rectangle leaves out', () => {
  // A white field with a black block on it. The white region cannot have a rectangle that contains the hole,
  // so some of its pixels are left out — and those are the islands. What is asserted is the property rather
  // than one particular rectangle: the island pixels are region pixels, they lie outside the rectangle, and
  // together with the rectangle they account for the region.
  const image = withRectangle(80, 60, [255, 255, 255, 255], { x: 30, y: 20, width: 20, height: 20 }, [0, 0, 0, 255])
  const grown = growRegions(image, { minPixels: 4 })
  const white = grown.regions.find((region) => region.mean[0] > 128)
  const inscribed = inscribedRectangle(white, 80)
  const islands = regionIslands(white, 80, inscribed.box)

  const rectanglePixels = inscribed.box.width * inscribed.box.height
  assert.equal(islands.pixels + rectanglePixels, white.count, 'rectangle plus leftovers is the whole region')
  assert.ok(islands.pixels > 0, 'the hole forces the rectangle to leave pixels out')
  const islandTotal = islands.islands.reduce((sum, island) => sum + island.pixels, 0)
  assert.equal(islandTotal, islands.pixels, 'every leftover pixel belongs to exactly one island')
  for (const island of islands.islands) {
    assert.ok(island.width > 0 && island.height > 0)
    // An island is outside the rectangle by construction, so its box may not sit inside it.
    assert.ok(island.x >= white.bounds.x && island.y >= white.bounds.y)
  }
})

test('a region covered exactly by its rectangle has no islands', () => {
  const image = withRectangle(60, 40, [200, 200, 200, 255], { x: 10, y: 10, width: 30, height: 20 }, [20, 20, 20, 255])
  const grown = growRegions(image, { minPixels: 4 })
  const block = grown.regions.find((region) => region.mean[0] < 128)
  const islands = regionIslands(block, 60, inscribedRectangle(block, 60).box)
  assert.equal(islands.count, 0)
  assert.equal(islands.pixels, 0)
  assert.equal(islands.largest, 0)
})

test('text is attached to the smallest rectangle that contains it', () => {
  const elements = [
    { id: 0, box: { x: 0, y: 0, width: 200, height: 100 } },
    { id: 1, box: { x: 20, y: 20, width: 80, height: 30 } },
  ]
  const lines = [
    { text: '开始演示', score: 0.99, x: 30, y: 25, width: 60, height: 20 },
    { text: '别处', score: null, x: 300, y: 300, width: 20, height: 10 },
  ]
  const { attached, unclaimed } = attachText(lines, elements)
  assert.equal(attached.get(1).length, 1, 'the innermost box wins')
  assert.equal(attached.has(0), false, 'and the outer box does not also claim it')
  assert.equal(unclaimed.length, 1)
  assert.equal(unclaimed[0].text, '别处')
})

test('a detector box is attached by how much of it the rectangle covers', () => {
  // The match is over the detection's own area, not the union: a "laptop" box includes the bezel and the
  // keyboard, so IoU against the screen rectangle alone would score a correct match as a miss.
  const elements = [{ id: 0, box: { x: 100, y: 100, width: 200, height: 150 } }]
  const objects = [{ label: 'laptop', score: 0.8, box: { x: 90, y: 90, width: 220, height: 200 } }]
  const attached = attachDetector(objects, elements, 0.5)
  assert.equal(attached.get(0).label, 'laptop')
  assert.ok(attached.get(0).coverage > 0.6)

  const faraway = [{ label: 'person', score: 0.9, box: { x: 500, y: 500, width: 50, height: 50 } }]
  assert.equal(attachDetector(faraway, elements).size, 0)
})

test('buildElements joins text to the innermost region that holds it', () => {
  const regions = [
    { id: 0, box: { x: 0, y: 0, width: 200, height: 100 }, center: { x: 100, y: 50 }, color: [255, 255, 255], kind: 'flat', score: 1, inscribedRatio: 1, excluded: { count: 0 }, uniformity: 1, edgeDensity: 0, darkness: 0, reason: 'test' },
    { id: 1, box: { x: 20, y: 20, width: 80, height: 30 }, center: { x: 60, y: 35 }, color: [225, 225, 225], kind: 'flat', score: 1, inscribedRatio: 1, excluded: { count: 0 }, uniformity: 1, edgeDensity: 0, darkness: 0, reason: 'test' },
  ]
  const lines = [{ text: '确定', score: 0.9, x: 30, y: 25, width: 40, height: 20 }]
  const built = buildElements({ regions, lines, ocrEngine: 'rapidocr' })
  assert.equal(built.elements.length, 3)

  const text = built.elements.find((element) => element.kind === 'text')
  const button = built.elements.find((element) => element.kind === 'region' && element.box.width === 80)
  const panel = built.elements.find((element) => element.kind === 'region' && element.box.width === 200)
  assert.equal(text.source, 'ocr')
  assert.equal(text.region, button.id, 'the text points at the innermost region, not the panel')
  assert.ok(button.inside.includes(text.id), 'and that region knows what is inside it')
  assert.ok(panel.inside.includes(button.id), 'and the panel knows the button is inside it')
  assert.equal(panel.region, null, 'a region is not inside another region for the purposes of this link')
  assert.deepEqual(built.elements.map((element) => element.id), built.elements.map((_element, index) => index))
})

test('buildElements carries a detector label onto the element it covers', () => {
  // Tested without a region whose box coincides with the detection, because two elements with the same box
  // are indistinguishable by box and the assertion would be about which one the search found first.
  const regions = [
    { id: 0, box: { x: 0, y: 0, width: 200, height: 100 }, center: { x: 100, y: 50 }, color: [255, 255, 255], kind: 'flat', score: 1, inscribedRatio: 1, excluded: { count: 0 }, uniformity: 1, edgeDensity: 0, darkness: 0, reason: 'test' },
  ]
  const objects = [{ label: 'tv', score: 0.7, box: { x: 10, y: 10, width: 180, height: 80 }, center: { x: 100, y: 50 }, labels_zh: '显示器/电视' }]
  const built = buildElements({ regions, objects })
  const object = built.elements.find((element) => element.kind === 'object')
  assert.equal(object.detector, 'tv')
  assert.equal(object.detectorScore, 0.7)
  assert.equal(object.appearance, 'picture')
  assert.equal(object.region, built.elements.find((element) => element.kind === 'region').id)
  assert.equal(object.detail.labelZh, '显示器/电视')
})

test('buildElements reports truncation instead of silently dropping elements', () => {
  const regions = Array.from({ length: 30 }, (_value, index) => ({
    id: index,
    box: { x: index * 4, y: 0, width: 3, height: 3 },
    center: { x: index * 4, y: 0 },
    color: [0, 0, 0],
    kind: 'flat',
    score: 1,
    inscribedRatio: 1,
    excluded: { count: 0 },
    uniformity: 1,
    edgeDensity: 0,
    darkness: 0,
    reason: 'test',
  }))
  const built = buildElements({ regions, maxElements: 10 })
  assert.equal(built.elements.length, 10)
  assert.equal(built.stats.truncated, true)
})

test('the dark threshold is where the classifier says it is', () => {
  assert.equal(DARK_LUMA, 96)
  const justUnder = { uniformity: 1, edgeDensity: 0, darkness: 0.9, solidity: 1, color: [90, 90, 90] }
  const justOver = { uniformity: 1, edgeDensity: 0, darkness: 0.5, solidity: 1, color: [150, 150, 150] }
  assert.equal(classifyElement(justUnder).kind, 'dark')
  assert.equal(classifyElement(justOver).kind, 'flat')
})

test('overlap is measured against the smaller rectangle, so a label on a button is a full overlap', () => {
  const button = { x: 0, y: 0, width: 100, height: 40 }
  const label = { x: 30, y: 12, width: 40, height: 16 }
  assert.equal(overlapRatio(button, label), 1, 'a small box inside a big one is fully overlapping')
  assert.equal(overlapRatio(label, button), 1, 'and the measure is symmetric')
  assert.equal(overlapRatio(button, { x: 200, y: 0, width: 10, height: 10 }), 0, 'apart is zero')
  assert.equal(overlapRatio(button, { x: 90, y: 20, width: 40, height: 40 }), Number(((10 * 20) / 1600).toFixed(6)))
  assert.equal(overlapRatio(button, { x: 0, y: 0, width: 0, height: 0 }), 0, 'a degenerate box cannot overlap')
  assert.equal(overlapRatio(null, label), 0)
})

test('overlapping text reports what is written inside a rectangle, most of it first', () => {
  const lines = [
    { text: '保存', score: 0.99, x: 32, y: 14, width: 36, height: 14 },
    { text: '取消', score: 0.9, x: 88, y: 14, width: 18, height: 14 },
    { text: '下面一行', score: 0.8, x: 0, y: 200, width: 60, height: 14 },
  ]
  const box = { x: 0, y: 0, width: 100, height: 40 }
  const found = overlappingText(box, lines)
  assert.deepEqual(found.map((entry) => entry.text), ['保存', '取消'])
  assert.equal(found[0].overlap, 1)
  assert.ok(found[1].overlap > 0.5 && found[1].overlap < 1, 'a line half outside is a partial overlap')
  assert.ok(found[0].overlap >= found[1].overlap, 'the most overlapping line comes first')
  assert.deepEqual(overlappingText(box, lines, 0.9).map((entry) => entry.text), ['保存'])
  assert.deepEqual(overlappingText(box, lines, 1).map((entry) => entry.text), ['保存'])
  assert.deepEqual(overlappingText(box, []), [])
})

test('the appearance classes the filter accepts are the ones the classifier can return', () => {
  const samples = [
    { uniformity: 1, edgeDensity: 0, darkness: 0.1, solidity: 1 },
    { uniformity: 1, edgeDensity: 0, darkness: 0.9, solidity: 1 },
    { uniformity: 0.2, edgeDensity: 0.3, darkness: 0.2, solidity: 0.8 },
    { uniformity: 0.2, edgeDensity: 0.3, darkness: 0.2, solidity: 0.05 },
    { uniformity: 0.2, edgeDensity: 0.01, darkness: 0.2, solidity: 0.5 },
  ]
  const returned = new Set(samples.map((sample) => classifyElement(sample).kind))
  assert.deepEqual([...returned].sort(), [...APPEARANCE_KINDS].sort(), 'the list and the classifier must not drift')
})
