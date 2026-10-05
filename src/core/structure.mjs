/**
 * One structured answer about a screenshot: capture it, read it, and say where everything is.
 *
 * This is the layer between the pieces — `png.mjs` decodes, `vision.mjs` segments, `ocr.mjs` reads,
 * `detector.mjs` detects, `space.mjs` converts — and it exists because the order they run in and the
 * coordinate space they answer in are decisions that must be made in exactly one place.
 *
 * ## The coordinate rule
 *
 * Every box leaves this module in exactly two spaces, both named in the result:
 *
 *   `image`   pixels of the PNG, origin at the image's top-left. This is what OCR, the segmenter and
 *             the detector all work in natively, and it is the space a caller reasons about when it
 *             looks at the picture.
 *   `pointer` the space a click must be given in. This is where a screenshot and a click disagree on a
 *             scaled display, and the disagreement is not a rounding error: on this machine the image
 *             is 1408x715 while the physical screen is 1760x894, so an image coordinate reused as a
 *             click coordinate lands 25% too far right and down.
 *
 * Elements are returned in **image pixels**, with the conversion available on every one of them, rather
 * than pre-converted into pointer space. The reason is that a caller debuggging a mis-aim needs to see
 * both numbers and the factor between them; a list that had already been converted would leave it
 * comparing a coordinate against a screenshot with no way to tell which step moved it.
 *
 * @module computer-use/core/structure
 */
import { basename } from 'node:path'
import { readPngFile } from './png.mjs'
import { matchTemplate } from './match.mjs'
import { findLines } from './ocr.mjs'
import { buildElements, overlappingText, readLines as readOcrLines, segmentImage } from './vision.mjs'
import { describeCapture, imageRectToPointer, imageToPointer } from './space.mjs'
/** Raised when a screenshot cannot be structured, with the reason attached. */
export class StructureError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'StructureError'
  }
}

/**
 * Structure one screenshot that has already been captured.
 *
 * @param {object} request - the request.
 * @param {string} request.path - the PNG.
 * @param {{x: number, y: number, width: number, height: number}} request.captured - where those pixels are in the pointer space.
 * @param {import('./space.mjs').PixelSpace} request.space - the measured desktop model.
 * @param {object} [request.overrideSpace] - a calibrated capture descriptor to use instead of deriving
 *   one. It is only correct for the image size it was measured against, so a mismatch is refused rather
 *   than quietly applied.
 * @param {Function} [request.recognise] - the OCR entry point, `(path, options) => Promise<object>`.
 * @param {boolean} [request.text] - read text at all. Default true.
 * @param {boolean} [request.regions] - segment the picture. Default true.
 * @param {boolean} [request.detect] - run the detector when it is installed. Default true.
 * @param {Function} [request.detectImage] - the detector entry point, `(request) => Promise<object>`.
 * @param {boolean} [request.detectorAvailable] - whether a model and runtime were found. Default false.
 * @param {string} [request.language] - the OCR language name.
 * @param {number} [request.timeoutMs] - OCR patience.
 * @param {number} [request.maxElements] - cap on the returned list. Default 400.
 * @param {number} [request.minScore] - detector confidence floor.
 * @param {object} [request.thresholds] - classifier overrides.
 * @param {{name: string, path: string, minScore?: number, scales?: number|string|number[], maxMatches?: number, maskThreshold?: number}[]} [request.templates] -
 *   pictures to look for in the capture, by file. Each match becomes an element of its own, so the
 *   answer carries where they are in the same two spaces as everything else.
 * @param {string|string[]} [request.needles] - keep only the text lines that contain one of these. The
 *   rest of the reading is still used as cross-channel evidence, and the count of what was read is
 *   still reported, so a filter that matches nothing looks like a filter that matched nothing rather
 *   than like a screen with no text on it.
 * @param {string|string[]} [request.objects] - keep only the detector boxes whose label is one of these.
 * @param {string|string[]} [request.appearance] - keep only the segmented rectangles of these appearance
 *   classes, from {@link APPEARANCE_KINDS}.
 * @returns {Promise<object>} the structure, with `elements` in image pixels and a converter.
 * @throws {StructureError} when the file is not a readable PNG or the space is unusable.
 */
export async function structureCapture(request) {
  const started = Date.now()
  let image
  try {
    image = readPngFile(request.path)
  } catch (error) {
    throw new StructureError(
      `读不出这张截图的像素：${request.path}（${error instanceof Error ? error.message : String(error)}）。` +
        '结构化的每一步都以图片自己的像素为准，没有像素就没有可用的坐标。',
    )
  }

  let coordinateSpace
  try {
    const override = request.overrideSpace ?? null
    // A calibrated mapping is only valid for the desktop and the image size it was measured against. Both
    // are checked, because either can move on its own: a window can be resized (same desktop, different
    // image) and a display's scaling can change (different desktop, and an image that may happen to come
    // back the same size). Reusing a stale mapping is worse than not calibrating at all — it produces
    // confident, wrong coordinates.
    const usableOverride =
      override !== null
      && override.image.width === image.width
      && override.image.height === image.height
      && (request.overrideMatchesDesktop === undefined || request.overrideMatchesDesktop === true)

    if (usableOverride) {
      coordinateSpace = override
    } else {
      coordinateSpace = describeCapture({
        space: request.space,
        imageWidth: image.width,
        imageHeight: image.height,
        captured: request.captured,
      })
      if (override !== null) {
        request.onMismatch?.({
          expected: override.image,
          actual: { width: image.width, height: image.height },
          desktopChanged: request.overrideMatchesDesktop === false,
        })
      }
    }
  } catch (error) {
    throw new StructureError(
      `无法描述这次截图的坐标空间：${error instanceof Error ? error.message : String(error)}。` +
        '没有坐标空间，图片上的点就换算不成可点击的点。',
    )
  }

  const notes = []
  const faults = []

  /**
   * Every filter arrives as a string or a list of them, and an empty filter means "no filter" rather
   * than "match nothing": a caller that passes `[]` gets the whole screen, which is the only reading
   * that cannot silently produce an empty answer.
   */
  const asFilter = (value) => {
    const list = (Array.isArray(value) ? value : [value])
      .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      .map((entry) => entry.trim())
    return list.length > 0 ? list : null
  }
  const needles = asFilter(request.needles)
  const objectLabels = asFilter(request.objects)
  const appearance = asFilter(request.appearance)

  // Text first: it is the channel that has proved reliable, and it is what a caller is most likely to
  // act on, so a failure here must not be hidden behind a later success.
  let text = { lines: [], engine: null, fault: null, elapsedMs: 0 }
  if (request.text !== false && typeof request.recognise === 'function') {
    text = await readOcrLines({
      path: request.path,
      recognise: request.recognise,
      language: request.language,
      timeoutMs: request.timeoutMs,
    })
    if (text.fault !== null) faults.push({ stage: 'text', ...text.fault })
  }

  // What the reading is used for, and what the filter keeps, are deliberately two different lists. A
  // caller asking for one label still gets the icons on that row annotated with the other labels
  // around them, because that is the evidence the filter was meant to sharpen; dropping it would
  // make a narrower question produce a less answerable result.
  const readLines = text.lines
  const keptLines =
    needles === null
      ? readLines
      : readLines.filter((line) => findLines([line], needles).length > 0)

  let segmented = { elements: [], stats: null }
  if (request.regions !== false) {
    try {
      segmented = segmentImage({
        image,
        thresholds: request.thresholds,
        minRegionPixels: request.minRegionPixels,
        maxElements: request.maxElements,
      })
      if (segmented.elements.length === 0) {
        notes.push(
          '没有找到任何区域：这张图可能整幅同色（空白窗口、纯色面板），或者色差都小于区域生长的容差。',
        )
      }
    } catch (error) {
      faults.push({
        stage: 'regions',
        reason: error instanceof Error ? error.message : String(error),
        kind: 'segmentation',
        note: '分区失败，本次结构里只有文字与检测框。',
      })
    }
  }
  const keptRegions =
    appearance === null ? segmented.elements : segmented.elements.filter((region) => appearance.includes(region.kind))

  let objects = []
  let detection = null
  if (request.detect !== false && request.detectorAvailable === true && typeof request.detectImage === 'function') {
    try {
      const result = await request.detectImage({
        image,
        config: request.config,
        minScore: request.minScore,
      })
      objects = result.objects ?? []
      detection = {
        model: result.model,
        candidates: result.candidates,
        layout: result.layout,
        inferenceMs: result.inferenceMs,
        readSize: result.readSize,
        elapsedMs: result.elapsedMs,
      }
    } catch (error) {
      faults.push({
        stage: 'detect',
        reason: error instanceof Error ? error.message : String(error),
        kind: 'detector',
        note: '目标检测没跑起来，本次结构里没有检测框。区域与文字不受影响。',
      })
    }
  } else if (request.detect !== false && request.detectorAvailable !== true) {
    notes.push(
      '未运行目标检测：共享的 YOLOv8n 权重或 ONNX 运行时不在共享目录里（见 detectorStatus）。文字与区域不受影响。',
    )
  }
  const keptObjects =
    objectLabels === null
      ? objects
      : objects.filter((object) => objectLabels.some((label) => label.toLowerCase() === String(object.label).toLowerCase()))

  /*
   * Pictures the caller asked for by name.
   *
   * This runs after OCR and segmentation and before anything is joined, because a template match is a
   * fourth, independent opinion about the same pixels: the text reader says "there are glyphs here",
   * the segmenter says "there is a flat panel here", the detector says "this looks like a person",
   * and this says "this rectangle is the picture you handed me". They are kept as separate elements
   * rather than merged, and every match carries the template it came from and the score it scored.
   *
   * A template that cannot be read, or that has no shape to correlate, is reported against that one
   * template and does not stop the others: an unusable icon in a list of five is a fact about the
   * list, not a reason to fail the call.
   */
  const templates = []
  const templateMatches = []
  if (Array.isArray(request.templates) && request.templates.length > 0) {
    for (const entry of request.templates) {
      const startedAt = Date.now()
      const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : basename(String(entry.path))
      const summary = {
        name,
        path: entry.path,
        found: false,
        matchCount: 0,
        best: null,
        minScore: Number.isFinite(entry.minScore) ? Number(entry.minScore) : undefined,
        scales: Array.isArray(entry.scales) ? entry.scales : entry.scales ?? 1,
        faults: [],
        elapsedMs: 0,
      }
      let templateImage = null
      try {
        templateImage = readPngFile(entry.path)
      } catch (error) {
        const reason = `读不出模板图 ${entry.path}：${error instanceof Error ? error.message : String(error)}`
        summary.faults.push({ kind: 'template-unreadable', reason })
        summary.elapsedMs = Date.now() - startedAt
        templates.push(summary)
        continue
      }

      const result = matchTemplate(image, templateImage, {
        minScore: entry.minScore,
        maxMatches: entry.maxMatches,
        scales: entry.scales,
        maskThreshold: entry.maskThreshold,
      })
      for (const match of result.matches) {
        templateMatches.push({
          name,
          path: entry.path,
          x: match.pixel.x,
          y: match.pixel.y,
          width: match.width,
          height: match.height,
          center: match.center,
          score: match.score,
          difference: match.difference,
          scale: match.scale,
        })
      }
      summary.found = result.matches.length > 0
      summary.matchCount = result.matches.length
      summary.best = result.best === null ? null : { score: result.best.score, difference: result.best.difference, x: Math.round(result.best.x), y: Math.round(result.best.y) }
      summary.template = { width: templateImage.width, height: templateImage.height }
      summary.faults = result.faults
      summary.elapsedMs = Date.now() - startedAt
      templates.push(summary)
    }

    const matched = templateMatches.length
    if (matched === 0) {
      notes.push(
        '模板匹配没有命中：每个模板都给了 best（即使低于阈值）。分数接近阈值说明形状相似但渲染不同（缩放、主题、状态），' +
          '分数在 0.5 上下说明它根本不在这张图上；不要因为想让它命中就下调阈值到 0.7 以下。',
      )
    } else {
      notes.push(`模板匹配命中 ${matched} 处；元素里 kind 为 "image" 的就是它们，detail 带着模板名与分数。`)
    }
  }

  const built = buildElements({
    regions: keptRegions,
    lines: keptLines,
    objects: keptObjects,
    images: templateMatches,
    maxElements: request.maxElements,
    ocrEngine: text.engine,
  })

  // Both spaces are attached to every element. `pointer` is what a click needs; `screen` is where the
  // point lands on the desktop as the pointer space sees it, which is the number to compare against a
  // window rectangle or a harness log.
  //
  // `nearbyText` is the cross-channel line: for a template match, a detector box or a region, the words
  // written inside it. It is computed from everything that was READ, not from what the filters kept,
  // because the point of the annotation is to say what else is known about this rectangle — narrowing
  // the element list must not widen the blind spot.
  const withPointer = built.elements.map((element) => ({
    ...element,
    pointer: imageToPointer(coordinateSpace, element.center),
    boxPointer: imageRectToPointer(coordinateSpace, element.box),
    nearbyText: overlappingText(element.box, readLines).map((entry) => entry.text),
  }))

  const byKind = {}
  for (const element of withPointer) byKind[element.kind] = (byKind[element.kind] ?? 0) + 1

  // A filter that kept nothing is a result, not an error, and it has to be visible as one: the counts
  // below separate "the channel found nothing" from "the channel found things and the filter dropped
  // them", which are the same empty element list.
  if (needles !== null && keptLines.length === 0) {
    notes.push(
      `文字过滤没有命中：读到 ${readLines.length} 行，没有一行包含 ${needles.map((entry) => `"${entry}"`).join(' / ')}。` +
        '匹配忽略大小写与 CJK 之间的空格；读错字是小字与混排的常见结果，缩小 region 放大重读比换关键词更有用。',
    )
  }
  if (appearance !== null && keptRegions.length === 0 && segmented.elements.length > 0) {
    notes.push(
      `外观过滤没有命中：分区给出 ${segmented.elements.length} 个矩形，没有一个是 ${appearance.join(' / ')}。` +
        '可用类别：flat / dark / text / picture / texture。',
    )
  }
  if (objectLabels !== null && keptObjects.length === 0 && objects.length > 0) {
    notes.push(
      `检测类别过滤没有命中：检出 ${objects.length} 个目标（${[...new Set(objects.map((object) => object.label))].join(' / ')}），` +
        `没有一个是 ${objectLabels.join(' / ')}。`,
    )
  }

  return {
    image: { path: request.path, name: basename(request.path), width: image.width, height: image.height },
    space: {
      pointerSpace: coordinateSpace.pointerSpace,
      awareness: coordinateSpace.awareness,
      scaleX: coordinateSpace.scaleX,
      scaleY: coordinateSpace.scaleY,
      captured: coordinateSpace.captured,
      // `verified` and `residualPx` describe the descriptor actually used, not the one that was offered. When
      // a calibration is refused for this capture, the descriptor is the arithmetic one and it must not
      // inherit the calibration's provenance — that is exactly the confusion this whole check exists to stop.
      verified: coordinateSpace.verified,
      residualPx: coordinateSpace.residualPx,
      source: coordinateSpace.verified === true ? 'calibrated' : 'arithmetic',
      desktop: {
        physical: request.space?.physical ?? null,
        logical: request.space?.logical ?? null,
        physicalScaleX: request.space?.physicalScaleX ?? null,
        physicalScaleY: request.space?.physicalScaleY ?? null,
      },
      warnings: coordinateSpace.warnings,
    },
    elements: withPointer,
    counts: byKind,
    text: {
      engine: text.engine,
      // Read and kept are reported separately on purpose: a caller that asked for one label has to be
      // able to tell "the screen has no text" from "the screen has text and none of it is this".
      lineCount: text.lines.length,
      needles,
      kept: keptLines.length,
      elapsedMs: text.elapsedMs,
      fault: text.fault,
    },
    segmentation: segmented.stats === null ? null : { ...segmented.stats, appearance, total: segmented.elements.length, kept: keptRegions.length },
    detection: detection === null ? null : { ...detection, labels: objectLabels, detected: objects.length, kept: keptObjects.length },
    templates,
    faults,
    notes,
    elapsedMs: Date.now() - started,
  }
}
