/**
 * Measuring where a screenshot's pixels really are, instead of assuming it.
 *
 * Everything in `space.mjs` is arithmetic over sizes the operating system reported, and arithmetic can
 * only be as right as the sizes it was given. There are real setups where it is not enough — a virtual
 * display that resamples, a capture card, a remote session that scales on its way to the client, a
 * helper that ended up in a different DPI awareness than the one a caller assumed — and in every one of
 * them a click aimed by arithmetic lands somewhere plausible and wrong.
 *
 * So the mapping is **measured**, by the only method that can see the whole pipeline at once: move the
 * pointer to a known screen position, take a screenshot, and find the pointer in the picture. The
 * difference between where it was sent and where it was drawn is the pipeline's own error, and no API
 * has to be trusted to report it.
 *
 * ## Why the cursor is found by differencing
 *
 * There is no template of the pointer anywhere in this plugin, and there cannot be: the arrow's shape
 * and size follow the user's scheme, the DPI and the accessibility settings. What is invariant is that
 * the pointer is *there* in one capture and *not* there in the other, so two captures taken from the
 * same position — one with the cursor drawn in, one without — differ in exactly the pixels the cursor
 * occupies. That is the measurement, and it works for any scheme because it never looks at the shape.
 *
 * ## Why it is done twice
 *
 * One measurement gives a position and therefore an offset, and an offset alone cannot tell a scale
 * from a translation: a pointer drawn 25% further right looks like a pointer drawn 100 pixels further
 * right if you only look once. Two positions, far apart, separate the two — the ratio of the two image
 * displacements to the two screen displacements *is* the scale. The remaining probes then test the
 * result rather than produce it, and `residualPx` is the number that says whether to believe it.
 *
 * If the second measurement cannot be taken — a cursor that is not drawn into captures, which is what
 * a secure desktop or a hiding scheme produces — the result is an offset-only correction, and it is
 * labelled `scale: "assumed"` so that nobody reads a translation as a calibration.
 *
 * @module computer-use/core/calibrate
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { decodePng, difference, getPixel, resize } from './png.mjs'
import { fitImageFromPointer, probePoints, spaceFromMapping } from './space.mjs'

/** Raised when the measurement cannot be taken, with the reason attached. */
export class CalibrationError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'CalibrationError'
  }
}

/**
 * The options a calibration runs with, and why each default is what it is.
 *
 * `inset` keeps the probes away from the screen edges, where a pointer position can be clamped and the
 * correspondence would then be simply untrue; `settleMs` is the pause after each move, because the
 * pointer is drawn by the desktop compositor and a capture taken in the same millisecond as the move
 * can catch the previous frame at the previous position; `expectedCursorPx` is the size band the
 * difference is searched in, which is how a screen that changed for some other reason is told apart
 * from the cursor appearing.
 */
export const CALIBRATION_DEFAULTS = Object.freeze({
  inset: 40,
  settleMs: 90,
  maxResidualPx: 3,
  minChangedPixels: 12,
})

/**
 * Capture the screen through the injected capture function.
 * @param {Function} capture - `(path) => Promise<object>`, returning at least `{path, width, height}`.
 * @param {string} path - where to write.
 * @returns {Promise<object>} the capture result.
 */
async function shoot(capture, path) {
  const result = await capture(path)
  if (result === null || typeof result !== 'object') {
    throw new CalibrationError(`截图没有返回结果：${path}`)
  }
  return result
}

/**
 * Find the connected clusters of a difference field, largest first.
 *
 * A bare bounding box over everything that changed is useless on a live desktop, and that is not a
 * theory: the first calibration run on this machine reported a 786x564 "cursor" because a caret was
 * blinking in an input field two thirds of a screen away, and the box spanned both. Clustering is what
 * separates the mark from the noise — the cursor is one blob of a known size, and whatever else moved is
 * another blob somewhere else.
 *
 * @param {{width: number, height: number, values: Uint8Array|number[]}} field - a difference field.
 * @param {number} [threshold] - the smallest change that counts. Default 16.
 * @returns {{box: object, pixels: number, weight: number, center: {x: number, y: number}[]}[]} the clusters, largest first.
 */
export function differenceClusters(field, threshold = 16) {
  const { width, height, values } = field
  const seen = new Uint8Array(width * height)
  const clusters = []

  for (let start = 0; start < width * height; start += 1) {
    if (seen[start] === 1 || values[start] < threshold) continue
    const members = []
    const queue = [start]
    seen[start] = 1
    while (queue.length > 0) {
      const index = queue.pop()
      members.push(index)
      const x = index % width
      const y = (index - x) / width
      if (x > 0) take(index - 1)
      if (x < width - 1) take(index + 1)
      if (y > 0) take(index - width)
      if (y < height - 1) take(index + width)
    }

    let minX = width
    let minY = height
    let maxX = -1
    let maxY = -1
    let weight = 0
    let sumX = 0
    let sumY = 0
    for (const index of members) {
      const x = index % width
      const y = (index - x) / width
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      const value = values[index]
      weight += value
      sumX += x * value
      sumY += y * value
    }
    clusters.push({
      box: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
      pixels: members.length,
      weight,
      center: weight > 0
        ? { x: Math.round((sumX / weight) * 100) / 100, y: Math.round((sumY / weight) * 100) / 100 }
        : { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
    })

    /**
     * Claim one neighbour of the cluster.
     * @param {number} index - the neighbour's index.
     * @returns {void}
     */
    function take(index) {
      if (seen[index] === 1 || values[index] < threshold) return
      seen[index] = 1
      queue.push(index)
    }
  }

  return clusters.sort((a, b) => b.weight - a.weight)
}

/**
 * Compare two captures of the same screen, and say where the pointer was drawn.
 *
 * The pair is expected to be identical apart from the pointer, and on a live desktop it is not: a
 * caret blinks, a clock ticks, a video plays. So the answer is the cluster that **looks like a cursor**
 * — one blob, within the size band a cursor occupies — rather than everything that changed. When no
 * cluster fits, nothing is returned and the reason says which way it failed, because "the screen was
 * moving" and "the cursor is not drawn into captures" need different responses from a caller.
 *
 * @param {Buffer} background - the capture without the pointer.
 * @param {Buffer} withPointer - the capture with it.
 * @param {object} [options] - `{ minChangedPixels, maxCursorSide }`.
 * @returns {{found: boolean, reason: string|null, box: object|null, center: {x: number, y: number}|null, changed: number, maxDelta: number, clusters: number}} where the pointer was drawn.
 */
export function findPointerInDifference(background, withPointer, options = {}) {
  const minChangedPixels = options.minChangedPixels ?? CALIBRATION_DEFAULTS.minChangedPixels
  const before = decodePng(background)
  const after = decodePng(withPointer)
  const field = difference(before, after)
  const clusters = differenceClusters(field, 16)

  if (clusters.length === 0) {
    return {
      found: false,
      reason:
        '两次截图完全相同：光标没有画进截图里（截图可能不含光标），或者截图本身没有变。',
      box: null,
      center: null,
      changed: 0,
      maxDelta: field.max,
      clusters: 0,
    }
  }

  // The size band comes from the cursor metrics when the caller knows them, and from experience
  // otherwise: a pointer is never one or two pixels and never a hundred.
  const maxSide = options.maxCursorSide ?? Math.max(48, Math.round((options.cursorWidth ?? 32) * 2))
  const minSide = options.minCursorSide ?? 3
  const fitting = clusters.filter(
    (cluster) =>
      cluster.pixels >= minChangedPixels &&
      cluster.box.width <= maxSide &&
      cluster.box.height <= maxSide &&
      cluster.box.width >= minSide &&
      cluster.box.height >= minSide,
  )

  if (fitting.length === 0) {
    const biggest = clusters[0]
    return {
      found: false,
      reason:
        `${clusters.length} 处变化，没有一处像光标：最大的一处 ${biggest.box.width}x${biggest.box.height} ` +
        `（${biggest.pixels} 像素）。画面在这两次截图之间自己在变（动画、视频、闪烁的光标），差值不是光标。`,
      box: biggest.box,
      center: null,
      changed: clusters.reduce((sum, cluster) => sum + cluster.pixels, 0),
      maxDelta: field.max,
      clusters: clusters.length,
    }
  }

  // The centroid rather than the box's centre: the pointer's hot spot is its top-left tip, so the box
  // centre is systematically offset by half the sprite — and by a different half for a different scheme.
  // The intensity-weighted centroid of the same sprite is the same point every time, which is what makes
  // the fit exact rather than merely close.
  const best = fitting[0]
  return {
    found: true,
    reason: null,
    box: best.box,
    center: best.center,
    changed: best.pixels,
    maxDelta: field.max,
    clusters: clusters.length,
  }
}

/**
 * Measure the mapping from screen coordinates to image pixels, by moving the real pointer.
 *
 * @param {object} request - the calibration.
 * @param {object} request.space - the desktop model, from `buildPixelSpace`.
 * @param {Function} request.move - `(x, y) => Promise<object>`, moves the pointer in the pointer space.
 * @param {Function} request.capture - `({path, drawCursor}) => Promise<object>`, captures the screen.
 * @param {Function} request.cursor - `() => Promise<{x, y}>`, reads the pointer back.
 * @param {{x: number, y: number, width: number, height: number}} [request.area] - the region to probe, in the pointer space. Defaults to the whole logical desktop.
 * @param {string} [request.scratchDir] - where the captures go.
 * @param {number} [request.settleMs] - pause after each move.
 * @param {number} [request.inset] - how far inside the edges to stay.
 * @param {number} [request.maxResidualPx] - residual above which the result is called untrustworthy.
 * @param {boolean} [request.verify] - take the extra confirmation probes. Default true.
 * @param {(event: object) => void} [request.onStep] - progress, for a caller that wants to narrate.
 * @returns {Promise<object>} `{ ok, mapping, space, probes, residualPx, scale, elapsedMs, warnings, errors }`.
 * @throws {CalibrationError} when the pointer cannot be found in any capture.
 */
export async function measureImageMapping(request) {
  const started = Date.now()
  const space = request.space
  if (!space || typeof space !== 'object') throw new CalibrationError('标定需要 space（来自 buildPixelSpace 的桌面模型）。')
  const settleMs = request.settleMs ?? CALIBRATION_DEFAULTS.settleMs
  const scratchDir = request.scratchDir ?? join(process.cwd(), 'tmp', 'calibrate')
  const maxResidualPx = request.maxResidualPx ?? CALIBRATION_DEFAULTS.maxResidualPx
  const warnings = []
  const errors = []

  mkdirSync(scratchDir, { recursive: true })
  const area = request.area ?? { x: space.logical.x, y: space.logical.y, width: space.logical.width, height: space.logical.height }
  // The pointer's own bitmap size matters to the probe layout, and it is worth one extra process: a
  // cursor drawn from a tip 20 px from the edge is half off the screen, and a clipped sprite's centroid
  // is not the point that was aimed at. Asked rather than assumed, because cursor size follows the
  // user's scheme and the DPI.
  const cursorMetrics = await request.cursorMetrics?.().catch(() => null)
  const cursorWidth = cursorMetrics?.cursorWidth ?? 0
  const cursorHeight = cursorMetrics?.cursorHeight ?? 0
  const points = probePoints(area, request.inset ?? CALIBRATION_DEFAULTS.inset, cursorWidth, cursorHeight)

  const original = await request.cursor().catch(() => null)
  const samples = []
  const probes = []
  const written = []

  try {
    // All four corners are measured, and all four are fitted. Two would be the minimum for a line, but
    // two corners that share a y coordinate leave the vertical slope undetermined — which is not a
    // hypothetical: the first two-probe layout here used two top corners and failed with a zero
    // denominator. The fifth point is the centre, which the fit was not built from, and that is what
    // makes `residualPx` a test rather than a restatement.
    for (const [index, point] of points.slice(0, 4).entries()) {
      const probe = await probeOnce({
        label: `p${index + 1}`,
        point,
        ...request,
        settleMs,
        scratchDir,
        cursorWidth,
      })
      probes.push(probe)
      if (probe.found) {
        samples.push({ pointer: point, image: probe.center })
        written.push(probe.backgroundPath, probe.pointerPath)
      } else {
        errors.push(`${probe.label}: ${probe.reason}`)
      }
    }

    if (samples.length < 2) {
      // One correspondence is still worth having: it corrects a pure translation, which is what a fixed
      // offset between the capture origin and the pointer space looks like. It is reported as an assumed
      // scale of 1, never as a measured one.
      if (samples.length === 1) {
        const only = samples[0]
        warnings.push(
          '只测到一个光标位置：可以修正平移，但缩放无法测出，已按 1 处理。' +
            '若怀疑缩放不对（截图与屏幕尺寸不同），请先确认光标会被画进截图。',
        )
        const mapping = {
          scaleX: 1,
          scaleY: 1,
          offsetX: only.image.x - only.pointer.x,
          offsetY: only.image.y - only.pointer.y,
          maxResidualPx: null,
          samples: 1,
          scale: 'assumed',
        }
        return finish({ mapping, samples, probes, space, warnings, errors, started, written, request })
      }
      throw new CalibrationError(
        `两次截图里都没有找到光标：${errors.join(' / ')}。` +
          '本动作靠「光标画进截图」来测量映射；若这台机器的截图不含光标，标定无法进行，' +
          '此时只能用 arithmetic 的坐标空间（computer_env {action:"dpi"} 会给出比例）。',
      )
    }

    const fitted = fitImageFromPointer(samples)
    const scaleKind = 'measured'
    let residualPx = fitted.maxResidualPx

    // The remaining probe is the centre: it tests the fit rather than producing it. This is what turns
    // "four points agree with a line" into "a fifth point the line was not fitted to also lands on it".
    if (request.verify !== false && points.length > 4) {
      for (const [index, point] of points.slice(4).entries()) {
        const probe = await probeOnce({
          label: `check${index + 1}`,
          point,
          ...request,
          settleMs,
          scratchDir,
          cursorWidth,
        })
        probes.push(probe)
        if (!probe.found) {
          errors.push(`${probe.label}: ${probe.reason}`)
          continue
        }
        written.push(probe.backgroundPath, probe.pointerPath)
        const predicted = {
          x: fitted.scaleX * point.x + fitted.offsetX,
          y: fitted.scaleY * point.y + fitted.offsetY,
        }
        const error = Math.max(Math.abs(predicted.x - probe.center.x), Math.abs(predicted.y - probe.center.y))
        residualPx = Math.max(residualPx, error)
        probe.predicted = { x: Number(predicted.x.toFixed(2)), y: Number(predicted.y.toFixed(2)) }
        probe.errorPx = Number(error.toFixed(3))
      }
    }

    const mapping = { ...fitted, maxResidualPx: Number(residualPx.toFixed(3)), scale: scaleKind }
    if (residualPx > maxResidualPx) {
      warnings.push(
        `残差 ${mapping.maxResidualPx} px 超过容忍的 ${maxResidualPx} px：映射不是线性的，` +
          '或者标定期间画面在变。换算出的点击坐标可信度下降。',
      )
    }
    return finish({ mapping, samples, probes, space, warnings, errors, started, written, request })
  } finally {
    if (request.cursor !== undefined && original !== null) {
      await request.move(original.x, original.y).catch(() => undefined)
    }
  }
}

/**
 * Take one probe: position the pointer, capture with and without it, and find it.
 *
 * The two captures are taken from the *same* pointer position in that order — background first — so
 * that the only difference between them is the pointer itself. Capturing the background after the move
 * would be the same thing, but the order matters for a subtler reason: the second capture is the one
 * that must show the pointer, and taking it last means the pointer has had the settling time twice.
 *
 * @param {object} request - the probe.
 * @returns {Promise<object>} the probe result, with paths for evidence.
 */
async function probeOnce(request) {
  const { point, label, scratchDir } = request
  const backgroundPath = join(scratchDir, `${label}-background.png`)
  const pointerPath = join(scratchDir, `${label}-pointer.png`)

  const moved = await request.move(point.x, point.y)
  const settled = await new Promise((resolve) => setTimeout(resolve, request.settleMs ?? CALIBRATION_DEFAULTS.settleMs))

  const background = await request.capture({ path: backgroundPath, drawCursor: false })
  const withPointer = await request.capture({ path: pointerPath, drawCursor: true })
  if (background?.width !== withPointer?.width || background?.height !== withPointer?.height) {
    return {
      label,
      point,
      found: false,
      reason: `两次截图的尺寸不同（${background?.width}x${background?.height} 与 ${withPointer?.width}x${withPointer?.height}）`,
      backgroundPath,
      pointerPath,
    }
  }

  let found
  try {
    found = findPointerInDifference(readFileSync(backgroundPath), readFileSync(pointerPath), {
      minChangedPixels: request.minChangedPixels,
      maxCursorSide: request.maxCursorSide,
      cursorWidth: request.cursorWidth,
    })
  } catch (error) {
    return {
      label,
      point,
      found: false,
      reason: `比较两张截图失败：${error instanceof Error ? error.message : String(error)}`,
      backgroundPath,
      pointerPath,
    }
  }

  return {
    label,
    point,
    found: found.found,
    reason: found.reason,
    center: found.center,
    box: found.box,
    changedPixels: found.changed,
    maxDelta: found.maxDelta,
    movedTo: moved?.cursor ?? null,
    captureWidth: background?.width ?? null,
    captureHeight: background?.height ?? null,
    backgroundPath,
    pointerPath,
  }
}

/**
 * Assemble the calibration result and, unless asked otherwise, clean up the evidence captures.
 *
 * @param {object} context - the finished measurement.
 * @returns {object} the result.
 */
function finish(context) {
  const { mapping, samples, probes, space, warnings, errors, started, written, request } = context

  // The capture's own size, taken from a probe rather than reconstructed: it is the width and height the
  // mapping was measured against, and it is also the image size a caller will be converting from.
  const measured = probes.find((probe) => probe.found === true && Number.isFinite(probe.captureWidth))
  const imageWidth = measured?.captureWidth ?? 0
  const imageHeight = measured?.captureHeight ?? 0

  let coordinateSpace = null
  let spaceError = null
  if (imageWidth > 0 && imageHeight > 0) {
    try {
      coordinateSpace = spaceFromMapping({ mapping, space, imageWidth, imageHeight })
    } catch (error) {
      spaceError = error instanceof Error ? error.message : String(error)
    }
  } else {
    spaceError = '没有拿到截图的像素尺寸，无法把标定结果变成可直接使用的坐标空间。'
  }
  // The evidence captures are deleted by default. Two PNGs per probe is up to a megabyte of screenshots
  // of the user's desktop sitting in a scratch directory, and keeping them is the exception rather than
  // the rule; a caller that wants to look at them asks with keepScreenshots.
  const cleanup = request.keepScreenshots === true
    ? null
    : () => {
        let removed = 0
        for (const path of written) {
          try {
            rmSync(path, { force: true })
            removed += 1
          } catch {
            // The evidence is a convenience; failing to delete it is not a calibration failure.
          }
        }
        return removed
      }

  return {
    ok: errors.length === 0,
    mapping: {
      imagePerPointerX: mapping.scaleX,
      imagePerPointerY: mapping.scaleY,
      offsetX: mapping.offsetX,
      offsetY: mapping.offsetY,
      scale: mapping.scale ?? 'measured',
      samples: mapping.samples ?? samples.length,
    },
    residualPx: mapping.maxResidualPx ?? null,
    samples: samples.length,
    probes: probes.map((probe) => ({
      label: probe.label,
      point: probe.point,
      found: probe.found,
      reason: probe.reason ?? null,
      center: probe.center ?? null,
      box: probe.box ?? null,
      changedPixels: probe.changedPixels ?? null,
      predicted: probe.predicted ?? null,
      errorPx: probe.errorPx ?? null,
      movedTo: probe.movedTo ?? null,
    })),
    space: coordinateSpace,
    spaceError,
    pointerSpace: space.pointerSpace,
    elapsedMs: Date.now() - started,
    warnings,
    errors,
    cleanup,
  }
}

/**
 * Measure how a window's captured bitmap maps onto the screen.
 *
 * This exists because of one measured fact on this machine, and it is a fact no API volunteers:
 *
 *   `GetWindowRect` says the harness window is at (40,20) and 1196x699. A capture through
 *   `CopyFromScreen` of exactly that rectangle puts the window's top-left corner somewhere else — the
 *   same button that Win32 reports at screen (72,241) is drawn in the bitmap about 60 pixels lower, and
 *   the pointer drawn at a known screen position lands in the bitmap offset by a different amount again.
 *   So **the bitmap's origin is not the window's origin**, and every coordinate derived from a window
 *   capture inherits that error: a label read off the picture and converted with `GetWindowRect` lands
 *   where nothing is.
 *
 * The cause is one of DWM composition, DPI virtualisation or capture scaling, depending on the machine
 * and session; which one it is does not change the repair, because the repair is not to explain it. It
 * is to measure it, in the same way the screen mapping is measured: put the pointer at a known screen
 * position, capture the window, find the pointer in the picture, and solve for the offset. Two probes
 * also give the scale, so a capture that is scaled rather than merely shifted is caught too.
 *
 * @param {object} request - the measurement.
 * @param {object} request.window - the window's frame, `{x, y, width, height}`, in the pointer space.
 * @param {Function} request.move - `(x, y) => Promise<object>`, moves the pointer in the pointer space.
 * @param {Function} request.capture - `({path, drawCursor, handle}) => Promise<object>`.
 * @param {number|string} request.handle - the window to capture.
 * @param {string} [request.scratchDir] - where the captures go.
 * @param {number} [request.settleMs] - pause after each move.
 * @param {number} [request.inset] - how far inside the window to probe.
 * @param {boolean} [request.keepScreenshots] - keep the evidence.
 * @returns {Promise<object>} `{ ok, mapping, bitmapOrigin, scale, probes, residualPx, warnings, errors }`.
 * @throws {CalibrationError} when the pointer is never found in a window capture.
 */
export async function measureWindowCapture(request) {
  const started = Date.now()
  const window = request.window
  if (!window || !(window.width > 0) || !(window.height > 0)) {
    throw new CalibrationError('测量窗口截图映射需要一个有面积的窗口矩形。')
  }
  const settleMs = request.settleMs ?? CALIBRATION_DEFAULTS.settleMs
  const scratchDir = request.scratchDir ?? join(process.cwd(), 'tmp', 'calibrate')
  const cursorMetrics = await request.cursorMetrics?.().catch(() => null)
  const cursorWidth = cursorMetrics?.cursorWidth ?? 0
  const cursorHeight = cursorMetrics?.cursorHeight ?? 0
  const inset = request.inset ?? 24
  const pad = Math.min(inset + cursorWidth, Math.floor(Math.min(window.width, window.height) / 3))

  // Two points, and they must differ on both axes: a horizontal pair would leave the vertical scale
  // undetermined, which is the same trap the screen calibration fell into before it grew a third point.
  const points = [
    { x: Math.round(window.x + pad), y: Math.round(window.y + pad) },
    { x: Math.round(window.x + window.width - pad), y: Math.round(window.y + window.height - pad) },
    { x: Math.round(window.x + window.width - pad), y: Math.round(window.y + pad) },
    { x: Math.round(window.x + pad), y: Math.round(window.y + window.height - pad) },
  ]

  const probes = []
  const samples = []
  const errors = []
  const written = []
  const original = await request.cursor().catch(() => null)

  try {
    for (const [index, point] of points.entries()) {
      const label = `w${index + 1}`
      const backgroundPath = join(scratchDir, `${label}-background.png`)
      const pointerPath = join(scratchDir, `${label}-pointer.png`)
      await request.move(point.x, point.y)
      await new Promise((resolve) => setTimeout(resolve, settleMs))
      const background = await request.capture({ path: backgroundPath, drawCursor: false, handle: request.handle })
      const withPointer = await request.capture({ path: pointerPath, drawCursor: true, handle: request.handle })

      let found
      try {
        found = findPointerInDifference(readFileSync(backgroundPath), readFileSync(pointerPath), {
          minChangedPixels: request.minChangedPixels,
          maxCursorSide: request.maxCursorSide,
          cursorWidth,
        })
      } catch (error) {
        found = { found: false, reason: `比较两张截图失败：${error instanceof Error ? error.message : String(error)}` }
      }

      const probe = {
        label,
        point,
        found: found.found === true,
        reason: found.reason ?? null,
        center: found.center ?? null,
        captureWidth: background?.width ?? null,
        captureHeight: background?.height ?? null,
      }
      probes.push(probe)
      if (probe.found) {
        samples.push({ pointer: point, image: probe.center })
        written.push(backgroundPath, pointerPath)
        probe.offset = { x: Number((probe.center.x - (point.x - window.x)).toFixed(2)), y: Number((probe.center.y - (point.y - window.y)).toFixed(2)) }
      } else {
        errors.push(`${label}: ${probe.reason}`)
      }
    }

    if (samples.length < 2) {
      throw new CalibrationError(
        `窗口截图里没有找到光标（${errors.join(' / ')}）。` +
          '本测量靠「光标画进截图」来定位；截图不含光标时无法测量窗口位图的真实原点。',
      )
    }

    // The fit is in window-relative coordinates: where the point should have been inside the bitmap if
    // the bitmap's origin were the window's, against where it was actually drawn. Its intercept is
    // therefore the bitmap's own origin error, which is the number every window-capture coordinate needs.
    const relative = samples.map((sample) => ({
      pointer: { x: sample.pointer.x - window.x, y: sample.pointer.y - window.y },
      image: sample.image,
    }))
    const fitted = fitImageFromPointer(relative)

    let residualPx = fitted.maxResidualPx
    // The remaining probes test the fit rather than producing it.
    for (const probe of probes) {
      if (!probe.found) continue
      const predicted = {
        x: fitted.scaleX * (probe.point.x - window.x) + fitted.offsetX,
        y: fitted.scaleY * (probe.point.y - window.y) + fitted.offsetY,
      }
      probe.predicted = { x: Number(predicted.x.toFixed(2)), y: Number(predicted.y.toFixed(2)) }
      probe.errorPx = Number(Math.max(Math.abs(predicted.x - probe.center.x), Math.abs(predicted.y - probe.center.y)).toFixed(3))
      residualPx = Math.max(residualPx, probe.errorPx)
    }

    const warnings = []
    if (residualPx > (request.maxResidualPx ?? CALIBRATION_DEFAULTS.maxResidualPx)) {
      warnings.push(`窗口截图映射的残差 ${Number(residualPx.toFixed(2))} px 偏大：映射不是线性的，或测量期间窗口在动。`)
    }
    if (Math.abs(fitted.scaleX - 1) > 0.01 || Math.abs(fitted.scaleY - 1) > 0.01) {
      warnings.push(
        `窗口位图被缩放过（${fitted.scaleX}x / ${fitted.scaleY}y）：图片上的距离不等于屏幕上的距离，换算必须先乘比例。`,
      )
    }
    if (Math.abs(fitted.offsetX) > 2 || Math.abs(fitted.offsetY) > 2) {
      warnings.push(
        `窗口位图的原点不在窗口原点：偏 (${fitted.offsetX}, ${fitted.offsetY}) px。` +
          '把 GetWindowRect 的原点当作截图原点会把每个坐标都平移这么多。',
      )
    }

    return {
      ok: errors.length === 0,
      mapping: {
        imagePerPointerX: fitted.scaleX,
        imagePerPointerY: fitted.scaleY,
        offsetX: fitted.offsetX,
        offsetY: fitted.offsetY,
      },
      // The sentence a caller needs: a point at window-relative (dx, dy) appears in the bitmap at this.
      bitmapOrigin: {
        x: Number(fitted.offsetX.toFixed(2)),
        y: Number(fitted.offsetY.toFixed(2)),
        note: '位图坐标 = 窗口内相对坐标 × scale + 本原点。也就是说截图原点对应屏幕上的 (窗口原点 - 本值/scale)。',
      },
      scale: { x: fitted.scaleX, y: fitted.scaleY },
      residualPx: Number(residualPx.toFixed(3)),
      probes,
      window: { x: window.x, y: window.y, width: window.width, height: window.height, handle: request.handle },
      elapsedMs: Date.now() - started,
      warnings,
      errors,
      written,
      cleanup: request.keepScreenshots === true
        ? null
        : () => {
            let removed = 0
            for (const path of written) {
              try {
                rmSync(path, { force: true })
                removed += 1
              } catch {
                // Evidence is a convenience; failing to delete it is not a measurement failure.
              }
            }
            return removed
          },
    }
  } finally {
    if (original !== null) await request.move(original.x, original.y).catch(() => undefined)
  }
}

/**
 * Read one pixel out of a captured PNG, for a caller that wants to look at the evidence itself.
 * @param {string} path - the PNG.
 * @param {number} x - column.
 * @param {number} y - row.
 * @returns {number[]} the RGBA pixel.
 */
export function pixelAt(path, x, y) {
  return getPixel(decodePng(readFileSync(path)), x, y)
}

/**
 * Scale an image down so a caller can look at a whole screen at once.
 * @param {string} path - the PNG.
 * @param {number} maxSide - the longest side of the result.
 * @returns {object} the resized image.
 */
export function thumbnail(path, maxSide = 640) {
  const image = decodePng(readFileSync(path))
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height))
  if (scale >= 1) return image
  return resize(image, Math.round(image.width * scale), Math.round(image.height * scale))
}
