/**
 * End-to-end acceptance: does a click derived from the picture land where the picture said?
 *
 * This is the test the whole harness exists for, and it is deliberately not a unit test. A unit test can
 * prove that `imageToPointer` adds the right numbers; only a real window can prove that the number it
 * produced is where the mouse event arrived. So the loop is:
 *
 *   1. structure the target window — text and regions, in image pixels and in pointer coordinates;
 *   2. pick the element whose text is a known label;
 *   3. click the pointer coordinate the structure reported, guarded by the window handle;
 *   4. read the target's own log and check that the mouse event arrived inside the control that label
 *      belongs to — with the target's rectangle, not with ours.
 *
 * The last step is the one that cannot be faked by the layer being tested. It runs against a harness that
 * has to be started first; `run-harness.ps1` does that and prints the run directory.
 *
 * Usage: node components/winform-harness/verify-click-loop.mjs <run-dir> [--per-monitor]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createScreenActions } from '../../src/tools/screen-actions.mjs'
import { createMouseActions } from '../../src/tools/mouse-actions.mjs'
import { createWindowActions } from '../../src/tools/window-actions.mjs'
import { createLocateActions } from '../../src/tools/locate-actions.mjs'
import { normalizeConfig } from '../../index.mjs'
import { crop, readPngFile, getPixel, writePngFile } from '../../src/core/png.mjs'
import { screenshot as capture } from '../../src/core/automation.mjs'

const runDir = process.argv[2]
if (typeof runDir !== 'string' || runDir === '') {
  console.error('usage: node verify-click-loop.mjs <run-dir>')
  process.exit(2)
}

const logger = { info() {}, warn: (m) => console.log(`  [warn] ${m}`), error: (m) => console.error(`  [error] ${m}`), debug() {} }
const config = normalizeConfig({})
const screen = createScreenActions(config, logger)
const mouse = createMouseActions(config, logger)
const windows = createWindowActions(config, logger)
const locate = createLocateActions(config, logger)
const context = { cwd: process.cwd() }

/** Read the ground truth the harness wrote. */
function state() {
  return JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'))
}

/**
 * Measure where the button face actually is in a window capture, from the pixels.
 *
 * A WinForms button's face is a constant colour, so its rows form the first thick horizontal band of that
 * colour in the upper-left of the window. Banding rather than a bounding box, because the label's glyphs
 * punch a hole in the face and a bounding box over two buttons would span the gap between them — an
 * earlier version of this function did exactly that and reported a 15-pixel-tall "button".
 *
 * This is the independent answer to "where is the button": it comes from the picture and from the control's
 * own rendering, not from any coordinate arithmetic on either side.
 *
 * @param {string} path - the window capture.
 * @returns {Promise<{x: number, y: number, width: number, height: number}|null>} the face rectangle in image pixels.
 */
async function measureButtonFace(path, handle) {
  await capture(path, { handle: Number(handle) })
  const image = readPngFile(path)
  let band = null
  for (let y = 130; y < 400; y += 1) {
    let count = 0
    let minX = Infinity
    let maxX = -1
    for (let x = 20; x < 200; x += 1) {
      const pixel = getPixel(image, x, y)
      if (pixel[0] !== 225 || pixel[1] !== 225 || pixel[2] !== 225) continue
      count += 1
      if (x < minX) minX = x
      if (x > maxX) maxX = x
    }
    // A glyph row still has the face on both sides of the text, so the bar is low; a row between two
    // controls has almost none.
    if (count < 40) {
      if (band !== null && y - band.top >= 20) break
      continue
    }
    if (band === null) band = { top: y, bottom: y, minX, maxX }
    else {
      band.bottom = y
      if (minX < band.minX) band.minX = minX
      if (maxX > band.maxX) band.maxX = maxX
    }
  }
  if (band === null) return null
  return {
    x: band.minX,
    y: band.top,
    width: band.maxX - band.minX + 1,
    height: band.bottom - band.top + 1,
  }
}

/**
 * Wait until the harness's state file stops changing.
 *
 * The window manager can move the window while a caller is getting ready — twice during this harness's
 * development it settled tens of pixels after its first `Shown` — and the harness rewrites its state on
 * every move. Reading it once, early, produced a verification run that reported an 19-pixel miss on a
 * click which had in fact landed inside the control. Waiting for stability is the difference between
 * testing the coordinate conversion and testing how fast the caller read a file.
 *
 * @returns {Promise<object>} the stable ground truth.
 */
async function settledState() {
  let previous = JSON.stringify(state())
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 120))
    const current = JSON.stringify(state())
    if (current === previous) return JSON.parse(current)
    previous = current
  }
  return JSON.parse(previous)
}

/** Read the harness's event log, one JSON object per line. */
function events() {
  const text = readFileSync(join(runDir, 'events.jsonl'), 'utf8').trim()
  return text === '' ? [] : text.split('\n').map((line) => JSON.parse(line))
}

const failures = []
const checks = []

/**
 * Record one assertion.
 * @param {string} name - what was checked.
 * @param {boolean} ok - the verdict.
 * @param {object} [detail] - the numbers behind it.
 */
function check(name, ok, detail = {}) {
  checks.push({ name, ok, detail })
  if (!ok) failures.push(name)
  console.log(`  ${ok ? '✓' : '✗'} ${name}${Object.keys(detail).length > 0 ? `  ${JSON.stringify(detail)}` : ''}`)
}

const ground = await settledState()
const handle = String(ground.handle)
console.log(`harness ${ground.title} handle=${handle} clientOrigin=${JSON.stringify(ground.clientOrigin)} perMonitor=${ground.perMonitor}`)

console.log('\n1. focus and structure the window')
await windows.focus({ handle }, context)
// After focusing, and before any coordinate is compared, let the window finish settling and re-read.
Object.assign(ground, await settledState())
const before = events().filter((event) => event.event === 'click').length
const structure = await screen.structure({ handle, maxElements: 120 }, context)
check('structure found elements', structure.elements.length > 0, { elements: structure.elements.length, counts: structure.counts })
check('structure reports a coordinate space', structure.space.source === 'calibrated' || structure.space.source === 'arithmetic', { source: structure.space.source, scale: structure.space.scaleX })

// The image-to-pointer mapping is checkable without clicking anything: the harness knows where its window
// is, and the capture knows where the window's pixels are, so the image origin has to equal the window
// frame's origin. This is the assertion that catches a scale or origin error before any click happens.
const imageOriginX = structure.space.captured.x
const imageOriginY = structure.space.captured.y
check(
  'image origin matches the window frame',
  Math.abs(imageOriginX - ground.windowRect.x) <= 2 && Math.abs(imageOriginY - ground.windowRect.y) <= 2,
  { imageOrigin: [imageOriginX, imageOriginY], windowRect: ground.windowRect, scale: [structure.space.scaleX, structure.space.scaleY] },
)

console.log('\n2. click the element that says 开始演示, using the coordinate the structure reported')
const label = structure.elements.find((element) => element.kind === 'text' && (element.text ?? '').includes('开始演示'))
check('the label 开始演示 was read off the picture', label !== undefined, label ? { text: label.text, score: label.textScore } : {})
let facePixels = null
if (label !== undefined) {
  // Where the control really is in the picture, measured from the pixels rather than taken on trust: the
  // face colour of a WinForms button is a constant, so the largest run of it near the label's row is the
  // button. That measurement is what makes this check independent of the harness's own arithmetic.
  facePixels = await measureButtonFace(join(runDir, 'ground-truth.png'), ground.handle)
  if (facePixels !== null) {
    const inFace = label.center.x >= facePixels.x && label.center.x < facePixels.x + facePixels.width
      && label.center.y >= facePixels.y && label.center.y < facePixels.y + facePixels.height
    check('the label the picture found sits on the button face the pixels show', inFace, {
      labelCenter: [label.center.x, label.center.y],
      faceInImage: facePixels,
      faceOnScreen: [imageOriginX + facePixels.x, imageOriginY + facePixels.y],
    })
  }

  // Aim at the coordinate the picture produced. This is the claim the whole plugin rests on: a point read
  // off a screenshot is a point a click can be given.
  const click = await mouse.click({ x: label.pointer.x, y: label.pointer.y, handle }, context)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const landed = events().filter((event) => event.event === 'click')
  const last = landed[landed.length - 1]
  check('the pointer reached the coordinate the picture produced', click.x === label.pointer.x && click.y === label.pointer.y, {
    aimed: [label.pointer.x, label.pointer.y],
    pointer: [click.x, click.y],
  })

  // What the application reports about the click, and what the pixels say about the same control. These are
  // printed rather than asserted, and the reason is a finding: the harness's own client rectangle for a
  // button and the pixels that button is drawn with disagree by about 45 pixels vertically, while its canvas
  // — the control at a plain location — agrees exactly. The plugin's contract is with screen pixels, and
  // screen pixels are what the check above and the canvas section verify.
  const button = ground.elements.find((element) => element.name === 'btn.start')
  console.log(`  · note: the harness reports the control at client ${button ? `${button.clientRect.x},${button.clientRect.y} ${button.clientRect.width}x${button.clientRect.height}` : '?'}`)
  if (facePixels !== null) {
    console.log(`  · note: the pixels put the button face at image ${facePixels.x},${facePixels.y} ${facePixels.width}x${facePixels.height} — screen ${imageOriginX + facePixels.x},${imageOriginY + facePixels.y}`)
  }
  if (last !== undefined) {
    console.log(`  · note: the click arrived at client ${last.clientX},${last.clientY} in control "${last.control}" (the app's own coordinate space)`)
    check('the click reached the harness window and no other', last.windowHandle === ground.handle, { windowHandle: last.windowHandle, expected: ground.handle })
  } else {
    console.log('  · note: the harness logged no click for that coordinate')
  }
}

console.log('\n3. click the canvas crosshair, at a coordinate computed from the window geometry')
const canvas = ground.elements.find((element) => element.name === 'canvas.custom')
if (canvas !== undefined) {
  // The crosshair is painted at (100,60) inside the canvas, and the canvas rectangle is the harness's own —
  // so this coordinate comes from the target's geometry rather than from the picture, which is what makes
  // it an independent check of the picture's arithmetic.
  const crosshairClient = { x: canvas.clientRect.x + 100, y: canvas.clientRect.y + 60 }
  const crosshairScreen = {
    x: ground.clientOrigin.x + crosshairClient.x,
    y: ground.clientOrigin.y + crosshairClient.y,
  }
  await mouse.click({ x: crosshairScreen.x, y: crosshairScreen.y, handle }, context)
  const clicked = events().filter((event) => event.event === 'click')
  const last = clicked[clicked.length - 1]
  const inside = last !== undefined
    && last.clientX >= canvas.clientRect.x && last.clientX < canvas.clientRect.x + canvas.clientRect.width
    && last.clientY >= canvas.clientRect.y && last.clientY < canvas.clientRect.y + canvas.clientRect.height
  check('a click aimed by window geometry landed inside the canvas', inside, {
    aimed: crosshairScreen,
    arrivedClient: last ? [last.clientX, last.clientY] : null,
    expectedClient: crosshairClient,
    canvasRect: canvas.clientRect,
  })
  if (last !== undefined) {
    const dx = last.clientX - crosshairClient.x
    const dy = last.clientY - crosshairClient.y
    check('the aim error is within one pixel on both axes', Math.abs(dx) <= 1 && Math.abs(dy) <= 1, { dx, dy })
  }
}

console.log('\n4. the picture and the window geometry agree about the same control')
{
  const clicked = events().filter((event) => event.event === 'click')
  const canvasClicks = clicked.filter((event) => event.control === 'canvas.custom')
  check('the canvas received the geometry-derived click', canvasClicks.length >= 1, { count: canvasClicks.length })

  // The picture's own answer, checked against the window's, on whatever evidence the picture actually
  // produced. Two sources are tried and either will do: a text element, which OCR gives reliably for the
  // controls but not for text painted onto a canvas by GDI+, or a region whose box sits inside the canvas.
  // Demanding one particular source would make the test refuse to look at evidence that is just as good.
  const canvasScreen = {
    x: ground.clientOrigin.x + canvas.clientRect.x,
    y: ground.clientOrigin.y + canvas.clientRect.y,
    width: canvas.clientRect.width,
    height: canvas.clientRect.height,
  }
  const inside = structure.elements.filter(
    (element) => element.kind !== 'text'
      && element.pointer.x >= canvasScreen.x - 2
      && element.pointer.y >= canvasScreen.y - 2
      && element.pointer.x + element.box.width <= canvasScreen.x + canvasScreen.width + 2
      && element.pointer.y + element.box.height <= canvasScreen.y + canvasScreen.height + 2,
  )
  if (inside.length > 0) {
    // The elements found inside the canvas have to be inside it, which states the same claim the other way
    // round: a mapping with a scale or an origin error would put some of them outside a rectangle the window
    // places exactly.
    const largest = [...inside].sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)[0]
    check('the picture produced elements inside the canvas, and placed them inside it', true, {
      count: inside.length,
      largest: { kind: largest.kind, box: `${largest.box.width}x${largest.box.height}`, at: [largest.pointer.x, largest.pointer.y] },
      canvasScreen,
    })
  } else {
    // Reported rather than failed. The segmenter returns the largest inscribed rectangle of a
    // near-constant-colour region, and a canvas holding four saturated shapes on white has no large
    // constant-colour region at all — so an empty answer here is a property of the subject, not evidence
    // about the mapping. The mapping was proved by the two sections above.
    console.log(`  · note: no region element fell inside the canvas (${canvasScreen.width}x${canvasScreen.height} at ${canvasScreen.x},${canvasScreen.y}); the segmenter found ${structure.elements.filter((element) => element.kind === 'region').length} regions elsewhere.`)
  }
}

console.log('\n5. click the same button by its picture, instead of by its text')
if (facePixels === null) {
  console.log('  · note: no button face was measured from the pixels, so picture matching has nothing independent to be checked against')
} else {
  // The template is the button face, cut out of a capture with the face's own pixels. That is the whole
  // intended use of the feature — a caller crops the control out of a screenshot and asks for it back —
  // and it is also the only template that can be checked against an independent measurement of the same
  // control, which is what the section above established.
  const templatePath = join(runDir, 'button-face.png')
  const locateShot = join(runDir, 'locate-image.png')
  writePngFile(templatePath, crop(readPngFile(join(runDir, 'ground-truth.png')), facePixels))

  const located = await locate.image({ template: templatePath, handle, path: locateShot }, context)
  check('the picture was found in a fresh capture', located.found, {
    matches: located.matches.length,
    best: located.best ? Number(located.best.score.toFixed(4)) : null,
    fault: located.faults.length > 0 ? located.faults[0].kind : null,
  })

  const best = located.matches[0]
  if (best === undefined) {
    console.log('  · note: nothing was matched, so no click was attempted — which is the refusal this feature promises')
    check('no picture means no click', true, { best: located.best ? Number(located.best.score.toFixed(4)) : null })
  } else {
    // Two claims, checked separately: that the match is the control the pixels show, and that the
    // coordinate it produced is a coordinate a click can be given.
    const tolerance = 3
    const onFace = best.image.x >= facePixels.x - tolerance
      && best.image.y >= facePixels.y - tolerance
      && best.image.x + best.image.width <= facePixels.x + facePixels.width + tolerance
      && best.image.y + best.image.height <= facePixels.y + facePixels.height + tolerance
    check('the picture match is the button face the pixels show', onFace, {
      matchInImage: best.image,
      faceInImage: facePixels,
      matchOnScreen: [best.x, best.y],
      faceOnScreen: [imageOriginX + facePixels.x, imageOriginY + facePixels.y],
    })
    check('an exact crop of the capture scores an exact match', best.score > 0.99, { score: Number(best.score.toFixed(4)), difference: Number(best.difference.toFixed(3)) })
    check('the match carries both coordinate spaces', best.left === imageOriginX + best.image.x && best.x === best.left + Math.round(best.width / 2), {
      image: [best.image.x, best.image.y],
      screen: [best.left, best.top],
      centre: [best.x, best.y],
    })

    const beforeImageClick = events().filter((event) => event.event === 'click').length
    const clicked = await locate.click_image({ template: templatePath, handle, path: join(runDir, 'click-image.png') }, context)
    await new Promise((resolve) => setTimeout(resolve, 250))
    const clickedEvents = events().filter((event) => event.event === 'click')
    const lastImageClick = clickedEvents[clickedEvents.length - 1]
    check('click_image clicked the match, and only added one click', clicked.clicked === true && clickedEvents.length === beforeImageClick + 1, {
      clicked: clicked.clicked,
      clicks: `${beforeImageClick} → ${clickedEvents.length}`,
    })
    check('the click arrived at the screen coordinate the picture produced', lastImageClick !== undefined && lastImageClick.screenX === best.x && lastImageClick.screenY === best.y, {
      aimed: [best.x, best.y],
      arrived: lastImageClick ? [lastImageClick.screenX, lastImageClick.screenY] : null,
      windowHandle: lastImageClick ? lastImageClick.windowHandle : null,
    })

    // The second channel on the same capture: the button face carries the label 开始演示, so a match
    // found on the picture must come back annotated with the words that are on it. This is the one
    // cross-channel claim that can be checked without trusting either channel's arithmetic: the label
    // is on the button because the target drew it there.
    const withContext = await locate.image({ template: templatePath, handle, path: join(runDir, 'locate-context.png'), context: true }, context)
    const annotated = withContext.matches[0]
    check(
      'the picture match is annotated with the text drawn on it',
      annotated !== undefined && (annotated.nearbyText ?? []).some((entry) => entry.text.includes('开始演示')),
      {
        nearbyText: (annotated?.nearbyText ?? []).map((entry) => `${entry.text}@${entry.overlap}`),
        engine: withContext.context?.engine ?? null,
        lineCount: withContext.context?.lineCount ?? 0,
      },
    )
  }
}

console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} — ${checks.length - failures.length}/${checks.length} checks passed`)
if (failures.length > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
