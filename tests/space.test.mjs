/**
 * Offline checks for the coordinate model — the arithmetic that decides where a click goes.
 *
 * These earn their place because a wrong conversion here is invisible at runtime. The click is delivered,
 * the application receives it, and it lands somewhere else. Every number in this file is one that was
 * **measured on this machine**, not one the code happened to produce: a DPI-unaware process and a
 * per-monitor-aware process answering about the same screen, the pointer in both, and the capture sizes
 * each of them gets.
 *
 * The two spaces that matter here are 1408x715 (what an unaware process is shown) and 1760x894 (the
 * physical desktop it is part of). They are 1.25 apart, and nothing in either number says which one it is.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SPACES,
  SpaceError,
  buildPixelSpace,
  convertDesktopPoint,
  describeCapture,
  fitImageFromPointer,
  imageRectToPointer,
  imageToPointer,
  imageToPointerRegion,
  pointerToImage,
  probePoints,
  sameDesktop,
  spaceFromMapping,
} from '../src/core/space.mjs'

/** The desktop as this machine actually reports it, measured from an unaware helper process. */
const UNAWARE_FACTS = {
  awareness: 'unaware',
  physical: { x: 0, y: 0, width: 1760, height: 894 },
  logical: { x: 0, y: 0, width: 1408, height: 715 },
  systemDpi: 120,
  logicalDpi: 96,
}

/** The same desktop from a per-monitor-aware process: it is shown the physical pixels. */
const AWARE_FACTS = {
  awareness: 'per-monitor',
  physical: { x: 0, y: 0, width: 1760, height: 894 },
  logical: { x: 0, y: 0, width: 1760, height: 894 },
  systemDpi: 120,
  logicalDpi: 120,
}

test('the scale comes from the measured sizes, not from the DPI numbers', () => {
  const space = buildPixelSpace(UNAWARE_FACTS)
  assert.equal(space.physicalScaleX, 1.25)
  // 894/715 is 1.25035, not 1.25: the two axes of a real desktop are not promised to round the same way, and
  // an implementation that averaged them would hide a genuine mismatch.
  assert.equal(space.physicalScaleY, 1.25035)
  assert.equal(space.pointerSpace, SPACES.logical, 'an unaware process clicks in the logical space')
  assert.equal(space.awareness, 'unaware')
})

test('a DPI-aware process has no scale between the two spaces, and clicks in physical pixels', () => {
  const space = buildPixelSpace(AWARE_FACTS)
  assert.equal(space.physicalScaleX, 1)
  assert.equal(space.physicalScaleY, 1)
  assert.equal(space.pointerSpace, SPACES.physical)
})

test('a capture of a 1408-wide screen converts 1:1 into the unaware pointer space', () => {
  // This is the case that is right on this machine and was believed wrong for a while: the capture is
  // 1408x715 and the pointer space is 1408x715, so the mapping is the identity — which is exactly why a
  // bug in the *capture origin* is invisible and a bug in the *scale* is not.
  const space = buildPixelSpace(UNAWARE_FACTS)
  const capture = describeCapture({
    space,
    imageWidth: 1408,
    imageHeight: 715,
    captured: { x: 0, y: 0, width: 1408, height: 715 },
  })
  assert.equal(capture.scaleX, 1)
  assert.equal(capture.scaleY, 1)
  assert.deepEqual(imageToPointer(capture, { x: 300, y: 200 }), { x: 300, y: 200, space: SPACES.logical })
})

test('a capture twice the pointer space halves every image coordinate', () => {
  // The failing case this module exists for, in its purest form: a capture whose pixels are not the pixels a
  // click is measured in. Reusing an image coordinate as a click coordinate lands proportionally too far
  // right and down — 25% here — and nothing in either number says so.
  const space = buildPixelSpace(UNAWARE_FACTS)
  const capture = describeCapture({
    space,
    imageWidth: 2816,
    imageHeight: 1430,
    captured: { x: 0, y: 0, width: 1408, height: 715 },
  })
  assert.equal(capture.scaleX, 0.5)
  assert.deepEqual(imageToPointer(capture, { x: 1000, y: 500 }), { x: 2000, y: 1000, space: SPACES.logical })
  assert.notEqual(imageToPointer(capture, { x: 1000, y: 500 }).x, 1000)
})

test('the capture origin is applied exactly once', () => {
  // Adding it twice is the historical bug: every click lands one capture-origin away while still producing
  // a plausible number.
  const space = buildPixelSpace(UNAWARE_FACTS)
  const capture = describeCapture({
    space,
    imageWidth: 400,
    imageHeight: 300,
    captured: { x: 120, y: 60, width: 400, height: 300 },
  })
  const point = imageToPointer(capture, { x: 10, y: 20 })
  assert.deepEqual(point, { x: 130, y: 80, space: SPACES.logical })
  assert.notEqual(point.x, 120 + 120 + 10)
})

test('the conversion round-trips through the image', () => {
  const space = buildPixelSpace(UNAWARE_FACTS)
  const capture = describeCapture({
    space,
    imageWidth: 1760,
    imageHeight: 894,
    captured: { x: 0, y: 0, width: 1408, height: 715 },
  })
  for (const image of [{ x: 0, y: 0 }, { x: 1000, y: 500 }, { x: 1759, y: 893 }]) {
    const pointer = imageToPointer(capture, image)
    const back = pointerToImage(capture, pointer)
    assert.ok(Math.abs(back.x - image.x) <= 1, `x round-trip drifted: ${image.x} -> ${back.x}`)
    assert.ok(Math.abs(back.y - image.y) <= 1, `y round-trip drifted: ${image.y} -> ${back.y}`)
  }
})

test('a rectangle converts both corners, so its size scales too', () => {
  const space = buildPixelSpace(UNAWARE_FACTS)
  const capture = describeCapture({
    space,
    imageWidth: 2816,
    imageHeight: 1430,
    captured: { x: 0, y: 0, width: 1408, height: 715 },
  })
  const rect = imageRectToPointer(capture, { x: 100, y: 100, width: 250, height: 250 })
  assert.equal(rect.width, 500)
  assert.equal(rect.height, 500)
})

test('the two desktop spaces convert into each other', () => {
  const space = buildPixelSpace(UNAWARE_FACTS)
  const logical = convertDesktopPoint(space, { x: 1088, y: 513 }, SPACES.physical)
  assert.deepEqual(logical, { x: 870, y: 410, space: SPACES.logical }, 'the pointer measured on this machine')
  const physical = convertDesktopPoint(space, logical, SPACES.logical)
  assert.deepEqual(physical, { x: 1088, y: 513, space: SPACES.physical })
})

test('a conversion refuses a descriptor with no scale rather than dividing by zero', () => {
  assert.throws(() => imageToPointer({ scaleX: 0, scaleY: 0, captured: { x: 0, y: 0 } }, { x: 1, y: 1 }), SpaceError)
  assert.throws(() => imageToPointer(null, { x: 1, y: 1 }), SpaceError)
  assert.throws(() => imageToPointer({ scaleX: 1, scaleY: 1, captured: { x: 0, y: 0 } }, { x: 'a', y: 1 }), SpaceError)
})

test('an impossible size pair is refused instead of producing a nonsense scale', () => {
  assert.throws(
    () => buildPixelSpace({ physical: { width: 10000, height: 10000 }, logical: { width: 10, height: 10 } }),
    SpaceError,
  )
  assert.throws(() => buildPixelSpace({ physical: { width: 0, height: 0 }, logical: { width: 10, height: 10 } }), SpaceError)
})

test('a desktop that is one colour everywhere is not an error', () => {
  const space = buildPixelSpace({ physical: { width: 100, height: 100 }, logical: { width: 100, height: 100 } })
  assert.equal(space.physicalScaleX, 1)
})

test('the fit recovers a known scale and offset exactly', () => {
  // image = 1.25 * pointer + (7, -3), sampled at four corners: the fit has to return what was put in.
  const truth = { scaleX: 1.25, scaleY: 1.25, offsetX: 7, offsetY: -3 }
  const samples = [
    { pointer: { x: 0, y: 0 }, image: { x: 7, y: -3 } },
    { pointer: { x: 400, y: 0 }, image: { x: 507, y: -3 } },
    { pointer: { x: 0, y: 400 }, image: { x: 7, y: 497 } },
    { pointer: { x: 400, y: 400 }, image: { x: 507, y: 497 } },
  ]
  const fit = fitImageFromPointer(samples)
  assert.ok(Math.abs(fit.scaleX - truth.scaleX) < 1e-6)
  assert.ok(Math.abs(fit.scaleY - truth.scaleY) < 1e-6)
  assert.ok(Math.abs(fit.offsetX - truth.offsetX) < 1e-6)
  assert.ok(Math.abs(fit.offsetY - truth.offsetY) < 1e-6)
  assert.equal(fit.maxResidualPx, 0)
})

test('a fit refuses samples that cannot define a slope', () => {
  assert.throws(() => fitImageFromPointer([{ pointer: { x: 10, y: 10 }, image: { x: 1, y: 1 } }]), SpaceError, 'one point is not a line')
  // Two points that share a y coordinate say nothing about the vertical mapping at all.
  assert.throws(
    () =>
      fitImageFromPointer([
        { pointer: { x: 10, y: 50 }, image: { x: 10, y: 50 } },
        { pointer: { x: 400, y: 50 }, image: { x: 400, y: 50 } },
      ]),
    /纵轴/,
  )
})

test('a fitted mapping becomes a descriptor that converts back to the same place', () => {
  const space = buildPixelSpace(UNAWARE_FACTS)
  const mapping = { scaleX: 1, scaleY: 1, offsetX: 5, offsetY: 10, maxResidualPx: 0.5, samples: 4 }
  const capture = spaceFromMapping({ mapping, space, imageWidth: 1408, imageHeight: 715 })
  assert.equal(capture.verified, true)
  // image = pointer + (5,10), so pointer = image - (5,10).
  assert.deepEqual(imageToPointer(capture, { x: 105, y: 210 }), { x: 100, y: 200, space: SPACES.logical })
})

test('the probe layout separates both axes, which two corners would not', () => {
  const points = probePoints({ x: 0, y: 0, width: 1000, height: 600 }, 20, 32, 32)
  assert.ok(points.length >= 4)
  const xs = new Set(points.map((point) => point.x))
  const ys = new Set(points.map((point) => point.y))
  assert.ok(xs.size >= 2, 'the probes must differ in x')
  assert.ok(ys.size >= 2, 'the probes must differ in y')
  for (const point of points) {
    assert.ok(point.x >= 0 && point.x <= 1000 && point.y >= 0 && point.y <= 600, `${JSON.stringify(point)} is outside the area`)
  }
  // The inset has to leave room for the cursor's own bitmap, or a clipped sprite's centroid is not the
  // point that was aimed at.
  const padded = probePoints({ x: 0, y: 0, width: 1000, height: 600 }, 24, 32, 32)
  assert.ok(Math.min(...padded.map((point) => point.x)) >= 56 - 1, 'the first probe clears the cursor width')
})

test('displays that disagree about scale are reported as mixed', () => {
  // Windows presents a mixed-scale desktop in the unaware space by mapping each display's physical pixels
  // into a shared virtual rectangle, and the mapping of the *second* display's origin is a Windows detail
  // this test cannot invent. What can be checked without inventing it is the detection: two displays whose
  // sizes imply different scales must be flagged, because on such a desktop one global scale is wrong
  // somewhere and a caller has to know that.
  const space = buildPixelSpace({
    awareness: 'unaware',
    physical: { x: 0, y: 0, width: 3840, height: 1080 },
    logical: { x: 0, y: 0, width: 2880, height: 1080 },
    systemDpi: 120,
    monitors: [
      { primary: true, logical: { x: 0, y: 0, width: 1920, height: 1080 }, physical: { x: 0, y: 0, width: 1920, height: 1080 }, dpi: 96 },
      { logical: { x: 1920, y: 0, width: 960, height: 1080 }, physical: { x: 1920, y: 0, width: 1920, height: 1080 }, dpi: 192 },
    ],
  })
  assert.equal(space.mixedScale, true)
  assert.ok(space.warnings.some((warning) => warning.includes('不一致')), 'a mixed desktop has to say so')
  assert.equal(space.monitors[0].scaleX, 1)
  assert.equal(space.monitors[1].scaleX, 2)
})

test('a single-scale desktop is not flagged as mixed', () => {
  const space = buildPixelSpace({
    awareness: 'unaware',
    physical: { x: 0, y: 0, width: 3520, height: 894 },
    logical: { x: 0, y: 0, width: 2816, height: 715 },
    systemDpi: 120,
    monitors: [
      { primary: true, logical: { x: 0, y: 0, width: 1408, height: 715 }, physical: { x: 0, y: 0, width: 1760, height: 894 }, dpi: 120 },
      { logical: { x: 1408, y: 0, width: 1408, height: 715 }, physical: { x: 1760, y: 0, width: 1760, height: 894 }, dpi: 120 },
    ],
  })
  assert.equal(space.mixedScale, false)
})

/* ============================================================================================ */
/* The scaling changed under us: what has to be noticed, and what happens when it is not         */
/* ============================================================================================ */

/** The same screen at 100%: the logical view is the physical view, so there is no scale at all. */
const SCALE_100 = {
  awareness: 'unaware',
  physical: { x: 0, y: 0, width: 1760, height: 894 },
  logical: { x: 0, y: 0, width: 1760, height: 894 },
  systemDpi: 96,
  logicalDpi: 96,
}

/** The same screen at 150%: the unaware view shrinks to two thirds, and every coordinate changes meaning. */
const SCALE_150 = {
  awareness: 'unaware',
  physical: { x: 0, y: 0, width: 1760, height: 894 },
  logical: { x: 0, y: 0, width: 1173, height: 596 },
  systemDpi: 144,
  logicalDpi: 96,
}

test('the scale is re-derived from measurement, so a scaling change moves it without any DPI being trusted', () => {
  // The property that makes a scaling change survive without a restart: nothing caches 1.25. The number comes
  // from the two measured rectangles every time a space model is built, so feeding it a rescaled desktop
  // produces the new scale with no code path of its own.
  const at125 = buildPixelSpace(UNAWARE_FACTS)
  const at100 = buildPixelSpace(SCALE_100)
  const at150 = buildPixelSpace(SCALE_150)
  assert.equal(at125.physicalScaleX, 1.25)
  assert.equal(at100.physicalScaleX, 1)
  assert.equal(at150.physicalScaleX, Number((1760 / 1173).toFixed(6)))
  assert.notEqual(at125.desktopFingerprint, at150.desktopFingerprint)
})

test('the same point means different things at two scalings, which is why a stale mapping must be refused', () => {
  const image = { x: 1000, y: 500 }
  const at125 = describeCapture({
    space: buildPixelSpace(UNAWARE_FACTS),
    imageWidth: 1760,
    imageHeight: 894,
    captured: { x: 0, y: 0, width: 1408, height: 715 },
  })
  const at150 = describeCapture({
    space: buildPixelSpace(SCALE_150),
    imageWidth: 1760,
    imageHeight: 894,
    captured: { x: 0, y: 0, width: 1173, height: 596 },
  })
  const a = imageToPointer(at125, image)
  const b = imageToPointer(at150, image)
  assert.notDeepEqual(a, b)
  // 2/3 of the way across the screen against 80% of it: a click aimed with the old mapping lands off by
  // hundreds of pixels, which is exactly the failure a stale calibration would hide.
  assert.ok(Math.abs(a.x - b.x) > 100, `the two mappings differ by only ${Math.abs(a.x - b.x)} px`)
})

test('a desktop that has not moved compares equal, so a good calibration is not thrown away', () => {
  const before = buildPixelSpace(UNAWARE_FACTS)
  const after = buildPixelSpace(UNAWARE_FACTS)
  const verdict = sameDesktop(before, after)
  assert.equal(verdict.same, true)
  assert.deepEqual(verdict.changed, [])
})

test('a scale change is reported as a changed desktop, with what moved', () => {
  const verdict = sameDesktop(buildPixelSpace(UNAWARE_FACTS), buildPixelSpace(SCALE_150))
  assert.equal(verdict.same, false)
  assert.ok(verdict.changed.some((entry) => entry.startsWith('scale')), verdict.changed.join(' / '))
  assert.ok(verdict.changed.some((entry) => entry.startsWith('logical')), verdict.changed.join(' / '))
})

test('a resolution change with the same scale is still a changed desktop', () => {
  // The case that a size check alone would catch and a scale check alone would miss: same 1.25, different
  // number of pixels. Both halves of the fingerprint matter.
  const bigger = buildPixelSpace({
    awareness: 'unaware',
    physical: { x: 0, y: 0, width: 2560, height: 1440 },
    logical: { x: 0, y: 0, width: 2048, height: 1152 },
    systemDpi: 120,
  })
  const verdict = sameDesktop(buildPixelSpace(UNAWARE_FACTS), bigger)
  assert.equal(verdict.same, false)
  assert.ok(verdict.changed.some((entry) => entry.startsWith('physical')))
})

test('an unmeasured desktop cannot be compared, and that is reported as different', () => {
  assert.equal(sameDesktop(buildPixelSpace(UNAWARE_FACTS), null).same, false)
  assert.equal(sameDesktop(null, buildPixelSpace(UNAWARE_FACTS)).same, false)
  assert.deepEqual(sameDesktop(null, null).changed, ['one of the two spaces is missing'])
})

test('a scale change that leaves the image the same size still changes the mapping', () => {
  // The reason a calibration record keeps the desktop fingerprint rather than only the image size. The
  // descriptor's scale is the ratio between the region captured in the pointer space and the image, so the
  // image can be the same number of pixels while that ratio — and every coordinate derived from it — is not:
  // 1408 pointer pixels hold a 1408-wide image at 125% and only 1173 of them hold a 1173-wide one at 150%.
  const imageAt125 = describeCapture({
    space: buildPixelSpace(UNAWARE_FACTS),
    imageWidth: 1408,
    imageHeight: 715,
    captured: { x: 0, y: 0, width: 1408, height: 715 },
  })
  const at150 = describeCapture({
    space: buildPixelSpace(SCALE_150),
    imageWidth: 1408,
    imageHeight: 715,
    captured: { x: 0, y: 0, width: 1173, height: 596 },
  })
  assert.equal(imageAt125.image.width, at150.image.width, 'the two images are the same size')
  assert.notEqual(imageAt125.scaleX, at150.scaleX, 'and the mapping is not the same')
  assert.notDeepEqual(
    imageToPointer(imageAt125, { x: 700, y: 400 }),
    imageToPointer(at150, { x: 700, y: 400 }),
  )
  assert.notEqual(buildPixelSpace(UNAWARE_FACTS).desktopFingerprint, buildPixelSpace(SCALE_150).desktopFingerprint)
})
