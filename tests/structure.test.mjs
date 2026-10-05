/**
 * The structured answer, end to end: a real PNG on disk, the template matching stage, and the
 * coordinate rule that decides whether the box in the picture is the box a click needs.
 *
 * What this file is for is the seam rather than the parts. `match.mjs` is tested against images it
 * builds in memory, and `buildElements` is tested against boxes it is handed; neither of those can
 * show that a template match comes back as an element with an id, a nesting, a pointer coordinate
 * and a name. That is the join that a caller actually consumes, so it is tested through a file, the
 * way the tool calls it.
 *
 * @module computer-use/test/structure
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildPixelSpace } from '../src/core/space.mjs'
import { createImage, writePngFile } from '../src/core/png.mjs'
import { structureCapture } from '../src/core/structure.mjs'
const PLUGIN_ROOT = join(import.meta.dirname, '..')
const SCRATCH = join(PLUGIN_ROOT, 'tmp', 'test-structure')

/** Paint an image through a callback. */
function paint(width, height, paintPixel) {
  const image = createImage(width, height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = paintPixel(x, y)
      const index = (y * width + x) * 4
      image.data[index] = r
      image.data[index + 1] = g
      image.data[index + 2] = b
      image.data[index + 3] = a
    }
  }
  return image
}

/** A square with a ring, a block and a diagonal in it: distinctive, and identical every run. */
function glyph(size) {
  const centre = (size - 1) / 2
  return paint(size, size, (x, y) => {
    const radius = Math.sqrt((x - centre) ** 2 + (y - centre) ** 2)
    const lit = (radius > size * 0.3 && radius < size * 0.42) || (x > size * 0.6 && y > size * 0.6) || Math.abs(x - y) <= 1
    const value = lit ? 235 : 20 + ((x * 7 + y * 13) % 24)
    return [value, value, value, 255]
  })
}

/** Copy a patch into an image at a position. */
function paste(target, source, x, y) {
  for (let row = 0; row < source.height; row += 1) {
    for (let column = 0; column < source.width; column += 1) {
      const from = (row * source.width + column) * 4
      const to = ((y + row) * target.width + x + column) * 4
      for (let channel = 0; channel < 4; channel += 1) target.data[to + channel] = source.data[from + channel]
    }
  }
  return target
}

/** A desktop whose pointer space is the same as the image's pixels, so the mapping is an addition. */
function flatSpace(width, height, dpi = 96) {
  return buildPixelSpace({
    awareness: 'per-monitor',
    physical: { x: 0, y: 0, width, height },
    logical: { x: 0, y: 0, width, height },
    systemDpi: dpi,
    logicalDpi: dpi,
  })
}

/** Write the fixture pair once per run and hand back the paths. */
function fixture() {
  mkdirSync(SCRATCH, { recursive: true })
  const search = paint(240, 160, (x, y) => [18 + ((x * 3 + y * 7) % 26), 30, 44, 255])
  paste(search, glyph(24), 150, 90)
  const searchPath = join(SCRATCH, 'search.png')
  const templatePath = join(SCRATCH, 'template.png')
  writePngFile(searchPath, search)
  writePngFile(templatePath, glyph(24))
  return { searchPath, templatePath }
}

test('a template match comes back as an element with a pointer coordinate, not just a score', async () => {
  const { searchPath, templatePath } = fixture()
  try {
    const result = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      text: false,
      regions: false,
      detect: false,
      detectorAvailable: false,
      templates: [{ name: 'mark', path: templatePath }],
    })

    assert.equal(result.templates.length, 1)
    assert.equal(result.templates[0].found, true)
    assert.equal(result.templates[0].matchCount, 1)
    assert.ok(result.templates[0].best.score > 0.99, `best was ${result.templates[0].best.score}`)
    assert.deepEqual(result.templates[0].faults, [])

    const matches = result.elements.filter((element) => element.kind === 'image')
    assert.equal(matches.length, 1)
    assert.equal(result.counts.image, 1)

    const element = matches[0]
    assert.equal(element.source, 'template:mark')
    assert.deepEqual(element.box, { x: 150, y: 90, width: 24, height: 24 })
    assert.deepEqual(element.center, { x: 162, y: 102 })
    assert.equal(element.appearance, 'picture')
    assert.ok(element.score > 0.99)
    assert.equal(element.detail.template, 'mark')
    assert.equal(element.detail.method, 'zncc')
    // With this desktop the pointer space is the image's own pixels, so the two must agree exactly.
    assert.deepEqual(element.pointer, { x: 162, y: 102, space: 'physical' })
    assert.deepEqual(element.boxPointer, { x: 150, y: 90, width: 24, height: 24, space: 'physical' })
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a capture with an origin moves the match by that origin, and does not move it twice', async () => {
  const { searchPath, templatePath } = fixture()
  try {
    const result = await structureCapture({
      path: searchPath,
      // A region captured 100 to the right and 50 down: every coordinate in this image is 100/50
      // away from where it is on the desktop, and that is the whole conversion under test.
      captured: { x: 100, y: 50, width: 240, height: 160 },
      space: flatSpace(1200, 800),
      text: false,
      regions: false,
      detect: false,
      detectorAvailable: false,
      templates: [{ path: templatePath }],
    })

    const element = result.elements.find((entry) => entry.kind === 'image')
    assert.deepEqual(element.center, { x: 162, y: 102 }, 'the box stays in the image\'s own pixels')
    assert.deepEqual(element.pointer, { x: 262, y: 152, space: 'physical' }, 'the click point carries the origin')
    // Unnamed, the template is named after its file.
    assert.equal(element.detail.template, 'template.png')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('an unusable template is reported against itself and does not fail the call', async () => {
  const { searchPath, templatePath } = fixture()
  try {
    const flatPath = join(SCRATCH, 'flat.png')
    writePngFile(flatPath, paint(20, 20, () => [128, 128, 128, 255]))

    const result = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      text: false,
      regions: false,
      detect: false,
      detectorAvailable: false,
      templates: [
        { name: 'missing', path: join(SCRATCH, 'not-here.png') },
        { name: 'flat', path: flatPath },
        { name: 'mark', path: templatePath },
      ],
    })

    assert.equal(result.templates.length, 3)
    assert.equal(result.templates[0].found, false)
    assert.equal(result.templates[0].faults[0].kind, 'template-unreadable')
    assert.equal(result.templates[1].faults[0].kind, 'template-flat')
    assert.equal(result.templates[2].found, true, 'a bad template must not stop the good one')
    assert.equal(result.elements.filter((element) => element.kind === 'image').length, 1)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a template that is not on the screen yields no element, and still reports how close it got', async () => {
  const { searchPath } = fixture()
  try {
    const elsewhere = join(SCRATCH, 'elsewhere.png')
    // The same kind of shape, drawn at twice the size: related, but not the picture in the capture.
    writePngFile(elsewhere, glyph(48))

    const result = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      text: false,
      regions: false,
      detect: false,
      detectorAvailable: false,
      templates: [{ name: 'big', path: elsewhere, minScore: 0.85 }],
    })

    assert.equal(result.templates[0].found, false)
    assert.equal(result.elements.filter((element) => element.kind === 'image').length, 0)
    assert.ok(result.templates[0].best !== null, 'the best attempt is what turns a miss into a diagnosis')
    assert.ok(result.notes.some((note) => note.includes('模板匹配没有命中')))
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

/** A recogniser that answers with a fixed reading, so the text channel needs no engine and no file. */
function recogniseWith(lines) {
  return async () => ({ lines, engine: 'fake', language: 'zh-Hans-CN', elapsedMs: 1, fault: null })
}

/** A detector that answers with fixed boxes, so the object channel needs no model and no runtime. */
function detectorWith(objects) {
  return async () => ({ objects, model: 'fake', candidates: objects.length, layout: null, inferenceMs: 1, readSize: { width: 240, height: 160 }, elapsedMs: 1 })
}

/** The three lines every filter test reads: two labels in a corner, one label on the icon. */
const READ_LINES = [
  { text: '保存', score: 0.99, x: 10, y: 10, width: 40, height: 14 },
  { text: '取消', score: 0.98, x: 10, y: 30, width: 40, height: 14 },
  { text: 'OK', score: 0.97, x: 155, y: 95, width: 20, height: 12 },
]

test('the text filter narrows the element list without blinding the cross-channel evidence', async () => {
  const { searchPath, templatePath } = fixture()
  try {
    const result = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      recognise: recogniseWith(READ_LINES),
      regions: false,
      detect: false,
      detectorAvailable: false,
      needles: ['保存'],
      templates: [{ name: 'mark', path: templatePath }],
    })

    // Read 3, kept 1 — the two numbers mean different things and are both reported.
    assert.equal(result.text.lineCount, 3)
    assert.deepEqual(result.text.needles, ['保存'])
    assert.equal(result.text.kept, 1)
    assert.deepEqual(result.elements.filter((element) => element.kind === 'text').map((element) => element.text), ['保存'])

    // "OK" was dropped from the element list by the filter, and is still the evidence that says which
    // rectangle the match is: the annotation comes from everything read, not from what survived.
    const image = result.elements.find((element) => element.kind === 'image')
    assert.deepEqual(image.nearbyText, ['OK'])
    // "取消" is not on the icon, so it is not evidence about it.
    assert.ok(!image.nearbyText.includes('取消'))
    assert.ok(!result.notes.some((note) => note.includes('文字过滤没有命中')))
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a text filter that matches nothing says so, and is not mistaken for a screen with no text', async () => {
  const { searchPath } = fixture()
  try {
    const result = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      recognise: recogniseWith(READ_LINES),
      regions: false,
      detect: false,
      detectorAvailable: false,
      needles: ['不存在的词'],
    })

    assert.equal(result.text.lineCount, 3, 'what was read is still reported')
    assert.equal(result.text.kept, 0)
    assert.equal(result.elements.filter((element) => element.kind === 'text').length, 0)
    assert.ok(result.notes.some((note) => note.includes('文字过滤没有命中')))
    assert.ok(result.notes.some((note) => note.includes('读到 3 行')))
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the detector class filter keeps the named classes and reports what it dropped', async () => {
  const { searchPath } = fixture()
  const objects = [
    { label: 'person', score: 0.91, box: { x: 5, y: 5, width: 30, height: 40 }, center: { x: 20, y: 25 }, coverage: 0.9 },
    { label: 'laptop', score: 0.72, box: { x: 200, y: 120, width: 30, height: 20 }, center: { x: 215, y: 130 }, coverage: 0.8 },
  ]
  try {
    const kept = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      text: false,
      regions: false,
      detect: true,
      detectorAvailable: true,
      detectImage: detectorWith(objects),
      objects: ['PERSON'],
    })

    assert.deepEqual(kept.detection.labels, ['PERSON'])
    assert.equal(kept.detection.detected, 2)
    assert.equal(kept.detection.kept, 1)
    assert.deepEqual(kept.elements.filter((element) => element.kind === 'object').map((element) => element.detector), ['person'])

    const dropped = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      text: false,
      regions: false,
      detect: true,
      detectorAvailable: true,
      detectImage: detectorWith(objects),
      objects: ['cat'],
    })
    assert.equal(dropped.detection.detected, 2)
    assert.equal(dropped.detection.kept, 0)
    assert.ok(dropped.notes.some((note) => note.includes('检测类别过滤没有命中')))
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the appearance filter keeps the named classes, and reports what it dropped', async () => {
  mkdirSync(SCRATCH, { recursive: true })
  try {
    // A picture built to segment: one big flat panel on a dark surround, with something textured on it.
    const panelPath = join(SCRATCH, 'panel.png')
    const image = paint(240, 160, (x, y) => (x > 20 && x < 220 && y > 20 && y < 140 ? [235, 235, 235, 255] : [28, 28, 38, 255]))
    paste(image, glyph(24), 100, 60)
    writePngFile(panelPath, image)

    const request = {
      path: panelPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      text: false,
      detect: false,
      detectorAvailable: false,
    }
    const all = await structureCapture(request)
    const kinds = [...new Set(all.elements.filter((element) => element.kind === 'region').map((element) => element.appearance))]
    assert.ok(kinds.length > 0, `the fixture must segment into something, got ${JSON.stringify(all.counts)}`)

    const filtered = await structureCapture({ ...request, appearance: [kinds[0]] })
    assert.deepEqual(filtered.segmentation.appearance, [kinds[0]])
    assert.equal(filtered.segmentation.kept, filtered.counts.region)
    assert.equal(filtered.segmentation.total, all.counts.region)
    assert.ok(filtered.segmentation.kept <= filtered.segmentation.total)
    for (const element of filtered.elements.filter((entry) => entry.kind === 'region')) {
      assert.equal(element.appearance, kinds[0])
    }

    const dropped = await structureCapture({ ...request, appearance: [kinds.includes('flat') ? 'texture' : 'flat'] })
    if (dropped.segmentation.kept === 0) {
      assert.ok(dropped.notes.some((note) => note.includes('外观过滤没有命中')))
    }
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('an empty filter list means no filter, not an empty answer', async () => {
  const { searchPath } = fixture()
  try {
    const result = await structureCapture({
      path: searchPath,
      captured: { x: 0, y: 0, width: 240, height: 160 },
      space: flatSpace(240, 160),
      recognise: recogniseWith(READ_LINES),
      regions: false,
      detect: false,
      detectorAvailable: false,
      needles: [],
    })
    assert.equal(result.text.needles, null)
    assert.equal(result.text.kept, 3)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})
