/**
 * Turning a screenshot into structure: the rectangles a screen is made of, what they look like, and
 * whatever text sits on them.
 *
 * A screenshot enters as pixels and leaves as a list of elements with boxes, so that "click the 确定
 * button" becomes a coordinate that came from the picture rather than from a remembered number. Three
 * kinds of evidence are combined, and the order they are applied in is deliberate:
 *
 *   1. **Regions** — the picture is grown from scratch into maximal areas of near-constant colour,
 *      and each region yields the largest axis-aligned rectangle inside it. That is what a screen
 *      *is*: flat rectangles of one colour, butted against each other. It needs no model, no weights
 *      and no network, and its answers are the same on every machine and every run, which is what
 *      makes it testable and what makes a click reproducible.
 *   2. **Appearance** — each rectangle is measured: mean colour, how uniform it is, its edge density,
 *      how dark it is. From those numbers it is called flat, text, picture, texture or dark. This is
 *      a description of appearance, not a claim about purpose; the word "button" does not appear,
 *      because nothing here can see one.
 *   3. **Text** — the shared OCR engine's lines are attached to the rectangle that contains them,
 *      turning "a 78x20 rectangle with edges" into "a 78x20 rectangle that says 开始演示".
 *
 * An **optional fourth** joins in when a detector is installed: the shared YOLOv8n says what parts of
 * the picture are photographs of objects — a person, a laptop, a tv. On a desktop screenshot that is
 * mostly the same rectangles the segmenter already found, annotated with a noun instead of an
 * appearance, which is exactly what it is useful for. It is an annotation layer and never the source
 * of a click coordinate on its own, because a detector's boxes are loose, and a click aimed at a
 * loose box lands on whatever is inside it.
 *
 * ## How regions are grown, and why not by colour matching
 *
 * The obvious approach — quantise the picture, then find the connected components of each colour — does
 * not survive contact with a real screenshot. A glyph's edge is a gradient from the text colour to the
 * background, so **no palette keeps a letter whole**: at a coarse step the whole window becomes one
 * "nearly white" component with the text lost inside the largest inscribed rectangle, and at a fine
 * step every antialiased band becomes a region of its own and a four-character label arrives as
 * fifteen rectangles. Both failures were measured on this machine's own screenshot before the
 * approach below replaced them.
 *
 * What works instead is a **local** test. A pixel joins a region when it is within
 * {@link LOCAL_DELTA} of the pixel the region grew from — not of the region's first pixel, and not of
 * its mean. Anti-aliasing is a staircase of small steps, so a walk climbs it and reaches the other
 * side with the letter intact; a real edge is a jump, so the walk stops there. The consequence that
 * makes this worth the trouble: a window's client area comes back as **one region**, with its text and
 * its controls punched out of it — because the walk could not enter them — and the elements are simply
 * the other regions. Nothing has to be subtracted from a background, which is where the colour-based
 * version kept going wrong.
 *
 * Everything pure lives here and is exported: the region walk, the inscribed-rectangle search, the
 * measurements, the classifier, the text and detector attachments. The orchestration — decode a file,
 * call OCR, call the detector, convert into the pointer's coordinate space — lives in the tool action,
 * so that this module can be tested on a synthetic image with no screen, no engine and no model.
 *
 * @module computer-use/core/vision
 */

/** Raised when a picture cannot be structured, with the reason attached. */
export class VisionError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'VisionError'
  }
}

/**
 * The colour distance, per channel, at which two neighbouring pixels are different things.
 *
 * 8 of 255, measured against real antialiasing rather than chosen: a glyph edge steps by roughly 30–60
 * counts between the text colour and the background over two or three pixels, so a per-step limit of 8
 * is walked through, while the jump onto an adjacent control is far larger than 8 in one step and is
 * not. Raising it merges a control into the panel it sits on; lowering it splits one control at its own
 * highlight.
 */
export const LOCAL_DELTA = 8

/**
 * The luma below which a pixel counts as dark, for the `dark` class and for text-over-dark contrast.
 * 96 is a third of the range: darker than a mid-grey toolbar, lighter than the near-black a dialog's
 * title bar uses.
 */
export const DARK_LUMA = 96

/**
 * The luma difference between neighbouring pixels that counts as an edge.
 *
 * 24 of 255. Lower would make every gradient and every anti-aliased glyph a field of edges; higher
 * would miss the one-pixel border a Windows button draws around itself, which is the single most
 * useful edge on a desktop screenshot.
 */
export const EDGE_DELTA = 24

/**
 * One rectangle of the screen, with what it looks like and what is written on it.
 *
 * `x/y/width/height` are in **image pixels** — the caller converts them into the pointer space with
 * `space.mjs`, and the split is deliberate: this module never learns about DPI, monitors or scaling,
 * and the conversion is tested on its own.
 *
 * @typedef {object} Element
 * @property {number} id - a stable index within one result, in reading order.
 * @property {{x: number, y: number, width: number, height: number}} box - the rectangle, in image pixels.
 * @property {{x: number, y: number}} center - its centre, the point a click aims at.
 * @property {string} kind - `flat`, `text`, `picture`, `texture` or `dark`.
 * @property {number} score - how well the numbers support `kind`, 0..1.
 * @property {[number, number, number]} color - the mean colour of the rectangle.
 * @property {number} solidity - the fraction of the box filled by its own region, 0..1.
 * @property {number} uniformity - the fraction of the box within a small distance of its mean colour, 0..1.
 * @property {number} edgeDensity - the fraction of neighbouring pixels that differ in luma.
 * @property {number} darkness - the fraction of pixels below the dark-luma threshold.
 * @property {number} area - the box's pixel area.
 * @property {number} inscribedRatio - how much of the region the reported rectangle covers, 0..1.
 * @property {{count: number, truncated: boolean, largest: number}} excluded - the islands of this region that the rectangle does not cover.
 * @property {string|null} text - the text on this rectangle, when OCR found any.
 * @property {number|null} textScore - that reading's confidence.
 * @property {number[]} inside - element ids fully contained in this one.
 * @property {string|null} detector - the detected class this box matches, when a detector ran.
 * @property {number|null} detectorScore - that detection's score.
 */

/**
 * A pixel's integer luma, from the RGB channels, using the ITU-R BT.601 weights.
 * @param {number} r - red.
 * @param {number} g - green.
 * @param {number} b - blue.
 * @returns {number} luma, 0..255.
 */
export function luma(r, g, b) {
  return (77 * r + 150 * g + 29 * b) >> 8
}

/**
 * Describe a set of pixel indices as a bounding box and an area.
 * @param {number[]} members - the pixel indices.
 * @param {number} width - the image width.
 * @param {number} height - its height, used only for the initial bounds.
 * @returns {{pixels: number[], count: number, bounds: {x: number, y: number, width: number, height: number}, area: number}} the component.
 */
export function describeComponent(members, width, height) {
  let minX = width
  let minY = height === 0 ? width * width : height
  let maxX = -1
  let maxY = -1
  for (const index of members) {
    const x = index % width
    const y = (index - x) / width
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  if (maxX < 0) return { pixels: members, count: members.length, bounds: { x: 0, y: 0, width: 0, height: 0 }, area: 0 }
  const bounds = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
  return { pixels: members, count: members.length, bounds, area: bounds.width * bounds.height }
}

/**
 * Grow regions from scratch, one pixel at a time, by local colour similarity.
 *
 * Each unclaimed pixel starts a region that grows four-connected while the next pixel is within
 * {@link LOCAL_DELTA} of the pixel it grew from. Anchoring the test on the neighbour rather than on
 * the region's first pixel is what keeps a region from drifting across a slow gradient into an
 * unrelated area: a shadow that fades over two hundred pixels is one region, and the black text at the
 * end of the fade is a different one, because somewhere along the way a single step exceeded the
 * tolerance.
 *
 * The regions this produces are disjoint and cover the image exactly, which is what makes "what is at
 * this point" a question with one answer, and what lets an element's rectangle be reported without
 * any risk of it overlapping a different element's.
 *
 * @param {{width: number, height: number, data: Buffer}} image - the decoded image.
 * @param {object} [options] - `{ delta, minPixels, maxRegions }`.
 * @returns {{regions: object[], stats: object}} the regions, largest first.
 */
export function growRegions(image, options = {}) {
  const delta = Number.isFinite(options.delta) ? options.delta : LOCAL_DELTA
  const minPixels = Number.isFinite(options.minPixels) ? options.minPixels : 16
  const { width, height, data } = image
  const labels = new Int32Array(width * height).fill(-1)
  const all = []
  const stack = new Int32Array(width * height)

  for (let start = 0; start < width * height; start += 1) {
    if (labels[start] !== -1) continue
    const label = all.length
    const members = []
    let top = 0
    stack[top++] = start
    labels[start] = label
    while (top > 0) {
      const index = stack[--top]
      members.push(index)
      const offset = index * 4
      const r = data[offset]
      const g = data[offset + 1]
      const b = data[offset + 2]
      const x = index % width
      const y = (index - x) / width
      if (x > 0) push(index - 1, r, g, b)
      if (x < width - 1) push(index + 1, r, g, b)
      if (y > 0) push(index - width, r, g, b)
      if (y < height - 1) push(index + width, r, g, b)
    }

    const described = describeComponent(members, width, height)
    let sumR = 0
    let sumG = 0
    let sumB = 0
    for (const index of members) {
      sumR += data[index * 4]
      sumG += data[index * 4 + 1]
      sumB += data[index * 4 + 2]
    }
    const count = Math.max(1, members.length)
    all.push({
      ...described,
      label,
      mean: [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)],
    })

    /**
     * Claim a neighbour when it is close enough to the pixel being grown from.
     * @param {number} index - the neighbour's index.
     * @param {number} r - the current pixel's red.
     * @param {number} g - its green.
     * @param {number} b - its blue.
     * @returns {void}
     */
    function push(index, r, g, b) {
      if (labels[index] !== -1) return
      const offset = index * 4
      if (Math.abs(data[offset] - r) > delta) return
      if (Math.abs(data[offset + 1] - g) > delta) return
      if (Math.abs(data[offset + 2] - b) > delta) return
      labels[index] = label
      stack[top++] = index
    }
  }

  const kept = all.filter((region) => region.count >= minPixels)
  const sizes = kept.map((region) => region.count).sort((a, b) => b - a)
  return {
    regions: kept.sort((a, b) => b.count - a.count),
    stats: {
      delta,
      minPixels,
      total: all.length,
      kept: kept.length,
      dropped: all.length - kept.length,
      largest: sizes[0] ?? 0,
      median: sizes.length > 0 ? sizes[Math.floor(sizes.length / 2)] : 0,
    },
  }
}

/**
 * The largest all-true rectangle in a binary mask, by the histogram method.
 *
 * A region's bounding box is rarely the control: a window's client area is one region whose pixels go
 * around everything drawn on it, so its bounding box is the window and its largest rectangle is the
 * window minus the content. The largest inscribed rectangle is the honest answer to "what is this
 * region, as a rectangle" — it is inside the shape, so a click aimed at its centre is inside the shape
 * too.
 *
 * The mask is row-major, one byte per pixel; column heights are carried across rows and each row is
 * walked once, so the cost is linear in the mask rather than quadratic in its side.
 *
 * @param {Uint8Array} mask - 1 for a member pixel, 0 otherwise.
 * @param {number} width - the mask's width.
 * @param {number} height - its height.
 * @returns {{x: number, y: number, width: number, height: number, area: number}|null} the rectangle, or null when the mask is empty.
 */
export function largestRectangle(mask, width, height) {
  const heights = new Int32Array(width)
  let best = null

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      heights[x] = mask[y * width + x] === 1 ? heights[x] + 1 : 0
    }
    // Largest rectangle in a histogram, with an explicit stack rather than recursion: a column can be
    // thousands of pixels tall and the recursion would be as deep as the picture.
    const stack = []
    for (let x = 0; x <= width; x += 1) {
      const current = x === width ? 0 : heights[x]
      let start = x
      while (stack.length > 0 && stack[stack.length - 1].height >= current) {
        const top = stack.pop()
        const area = top.height * (x - top.start)
        if (best === null || area > best.area) {
          best = { x: top.start, y: y - top.height + 1, width: x - top.start, height: top.height, area }
        }
        start = top.start
      }
      if (current > 0) stack.push({ start, height: current })
    }
  }
  return best
}

/**
 * The inscribed rectangle of a region, in image coordinates.
 *
 * The mask is the region's actual pixels inside its own bounding box, not the box filled in: a
 * region's bounding box is very often not a rectangle at all, and filling the box in would report a
 * rectangle the picture does not contain, which puts a click on a pixel that belongs to something
 * else.
 *
 * @param {{pixels: number[], count: number, bounds: {x: number, y: number, width: number, height: number}}} region - the region.
 * @param {number} imageWidth - the image's width, for indexing.
 * @returns {{box: {x: number, y: number, width: number, height: number}, coverage: number}|null} the rectangle and the fraction of the region it covers.
 */
export function inscribedRectangle(region, imageWidth) {
  const bounds = region.bounds
  if (bounds.width <= 0 || bounds.height <= 0) return null
  const mask = new Uint8Array(bounds.width * bounds.height)
  for (const index of region.pixels) {
    const x = index % imageWidth
    const y = (index - x) / imageWidth
    mask[(y - bounds.y) * bounds.width + (x - bounds.x)] = 1
  }
  const found = largestRectangle(mask, bounds.width, bounds.height)
  if (found === null) return null
  return {
    box: { x: bounds.x + found.x, y: bounds.y + found.y, width: found.width, height: found.height },
    coverage: region.count > 0 ? found.area / region.count : 0,
  }
}

/**
 * Measure the appearance of one rectangle.
 *
 * Every number here answers a question that can be asked of pixels alone: what colour is it, how much
 * of it is that colour, how much of it is edges, how much of it is dark, and how much of the box does
 * its own region actually fill. Nothing is inferred about what the rectangle *is for*.
 *
 * `uniformity` is measured against the rectangle's own mean colour rather than against a palette: with
 * regions grown locally there is no palette to compare with, and the mean is the honest reference —
 * "how much of this box is the colour this box mostly is".
 *
 * @param {{width: number, height: number, data: Buffer}} image - the image.
 * @param {{x: number, y: number, width: number, height: number}} box - the rectangle.
 * @param {number[]} mean - the region's mean colour, for `uniformity`.
 * @param {number} [regionPixels] - how many pixels the region has, for `solidity`.
 * @param {number} [tolerance] - per-channel distance within which a pixel counts as the mean colour. Default {@link LOCAL_DELTA}.
 * @returns {object} the measurements.
 */
export function measureElement(image, box, mean, regionPixels = 0, tolerance = LOCAL_DELTA) {
  const { width, height, data } = image
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let uniform = 0
  let dark = 0
  let edges = 0
  let comparisons = 0

  const lumas = new Uint8Array(box.width * box.height)
  const x0 = Math.max(0, box.x)
  const y0 = Math.max(0, box.y)
  const x1 = Math.min(width, box.x + box.width)
  const y1 = Math.min(height, box.y + box.height)

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const index = y * width + x
      const offset = index * 4
      const r = data[offset]
      const g = data[offset + 1]
      const b = data[offset + 2]
      sumR += r
      sumG += g
      sumB += b
      const value = luma(r, g, b)
      lumas[(y - y0) * box.width + (x - x0)] = value
      if (lumas[(y - y0) * box.width + (x - x0)] < DARK_LUMA) dark += 1
      if (
        Math.abs(r - mean[0]) <= tolerance &&
        Math.abs(g - mean[1]) <= tolerance &&
        Math.abs(b - mean[2]) <= tolerance
      ) {
        uniform += 1
      }
    }
  }

  const clippedWidth = Math.max(1, x1 - x0)
  const clippedHeight = Math.max(1, y1 - y0)
  for (let y = 0; y < clippedHeight; y += 1) {
    for (let x = 0; x < clippedWidth; x += 1) {
      const value = lumas[y * box.width + x]
      // Edges are counted against the neighbour to the right and below, so each pair is compared once.
      if (x + 1 < clippedWidth) {
        comparisons += 1
        if (Math.abs(value - lumas[y * box.width + x + 1]) >= EDGE_DELTA) edges += 1
      }
      if (y + 1 < clippedHeight) {
        comparisons += 1
        if (Math.abs(value - lumas[(y + 1) * box.width + x]) >= EDGE_DELTA) edges += 1
      }
    }
  }

  const sampled = clippedWidth * clippedHeight
  return {
    color: [Math.round(sumR / sampled), Math.round(sumG / sampled), Math.round(sumB / sampled)],
    uniformity: uniform / sampled,
    darkness: dark / sampled,
    edgeDensity: comparisons > 0 ? edges / comparisons : 0,
    solidity: box.width * box.height > 0 ? Math.min(1, regionPixels / (box.width * box.height)) : 0,
  }
}

/**
 * Name the appearance of a measured rectangle.
 *
 * The thresholds are the ones that came out right on this machine's screenshots, and they are the part
 * of this module most likely to need adjusting for a different visual theme — which is why they are
 * arguments rather than constants buried in the comparison. The classes are appearance, not purpose:
 * `text` means "this rectangle is mostly glyph-like edges", and a rectangle holding the word "确定" is
 * still `text` whether it is painted on a button or on a page.
 *
 * @param {object} measurements - from {@link measureElement}.
 * @param {object} [thresholds] - overrides.
 * @param {number} [thresholds.flatUniformity] - uniformity above which a rectangle is flat. Default 0.75.
 * @param {number} [thresholds.textEdgeDensity] - edge density above which it is text. Default 0.1.
 * @param {number} [thresholds.pictureEdgeDensity] - edge density below which a non-uniform rectangle is still flat-ish. Default 0.04.
 * @param {number} [thresholds.darkness] - darkness above which a flat rectangle is called dark. Default 0.6.
 * @returns {{kind: string, score: number, reason: string}} the class and how strongly it is supported.
 */
export function classifyElement(measurements, thresholds = {}) {
  // A caller that passes null — which a config with no overrides legitimately produces — must get the
  // defaults rather than a crash: `thresholds.flatUniformity` on null is a TypeError, and it surfaced as
  // "segmentation produced nothing" because the action catches segmentation failures by design.
  const limits = thresholds !== null && typeof thresholds === 'object' ? thresholds : {}
  const flatUniformity = limits.flatUniformity ?? 0.75
  const textEdgeDensity = limits.textEdgeDensity ?? 0.1
  const pictureEdgeDensity = limits.pictureEdgeDensity ?? 0.04
  const darkThreshold = limits.darkness ?? 0.6
  const { uniformity, edgeDensity, darkness, solidity } = measurements

  if (edgeDensity >= textEdgeDensity) {
    // A rectangle this busy is either glyphs or a photograph. Solidity separates them: text sits on a
    // backdrop the walk could partly enter, so its region fills much of the box; a photograph's region
    // is ragged and does not.
    const kind = solidity >= 0.25 ? 'text' : 'picture'
    return {
      kind,
      score: Number(Math.min(1, edgeDensity / textEdgeDensity / 2).toFixed(3)),
      reason: `边缘密度 ${edgeDensity.toFixed(3)} ≥ ${textEdgeDensity}，填充率 ${solidity.toFixed(3)}`,
    }
  }
  if (uniformity >= flatUniformity && edgeDensity < pictureEdgeDensity) {
    const kind = darkness >= darkThreshold ? 'dark' : 'flat'
    return {
      kind,
      score: Number(Math.min(1, uniformity).toFixed(3)),
      reason: `均匀度 ${uniformity.toFixed(3)} ≥ ${flatUniformity} 且边缘密度 ${edgeDensity.toFixed(3)} < ${pictureEdgeDensity}：整块同色`,
    }
  }
  return {
    kind: 'texture',
    score: 0.5,
    reason: `均匀度 ${uniformity.toFixed(3)}、边缘密度 ${edgeDensity.toFixed(3)}：既不是纯色也不是字形`,
  }
}

/**
 * The appearance classes {@link classifyElement} can return.
 *
 * Exported because a caller that wants to keep only some of the segmented rectangles has to name them,
 * and a list spelled out a second time in a schema is a list that drifts. "text" here means the
 * rectangle is full of glyph-like edges, not that it carries a string.
 * @type {readonly string[]}
 */
export const APPEARANCE_KINDS = Object.freeze(['flat', 'dark', 'text', 'picture', 'texture'])

/**
 * How much two rectangles overlap, as the intersection over the smaller one's area.
 *
 * "Over the smaller" rather than over the union, because the question this answers is whether one
 * thing sits on another: a small label is entirely on a large button, and the union would call that a
 * 5% overlap while the honest answer is 100%. Dividing by the smaller box also makes the measure
 * symmetric, so neither rectangle has to be named the container.
 *
 * @param {{x: number, y: number, width: number, height: number}} a - the first rectangle.
 * @param {{x: number, y: number, width: number, height: number}} b - the second.
 * @returns {number} 0 when they are apart, 1 when one covers the other.
 */
export function overlapRatio(a, b) {
  if (!a || !b) return 0
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  if (width <= 0 || height <= 0) return 0
  const smaller = Math.min(a.width * a.height, b.width * b.height)
  if (!(smaller > 0)) return 0
  return Math.min(1, (width * height) / smaller)
}

/**
 * The text of every recognised line that shares space with a rectangle.
 *
 * This is the cross-channel answer a single channel cannot give: a template match is a rectangle of
 * pixels, and knowing that "保存" is written inside it is what separates a 0.87 that is the right
 * button from a 0.87 that is a lookalike. It reports; it does not vote — the caller still decides
 * whether the text it found is the text it wanted.
 *
 * @param {{x: number, y: number, width: number, height: number}} box - the rectangle, in image pixels.
 * @param {{text: string, x: number, y: number, width: number, height: number, score?: number|null}[]} lines - recognised lines, same space.
 * @param {number} [minOverlap] - the smallest {@link overlapRatio} that counts. Default 0.5.
 * @returns {{text: string, score: number|null, overlap: number, box: {x: number, y: number, width: number, height: number}}[]} the lines, most overlapping first.
 */
export function overlappingText(box, lines, minOverlap = 0.5) {
  if (!box || !Array.isArray(lines)) return []
  const found = []
  for (const line of lines) {
    const other = { x: line.x, y: line.y, width: line.width, height: line.height }
    const overlap = overlapRatio(box, other)
    if (overlap < minOverlap) continue
    found.push({
      text: line.text,
      score: line.score ?? null,
      overlap: Number(overlap.toFixed(3)),
      box: other,
    })
  }
  return found.sort((left, right) => right.overlap - left.overlap || left.box.y - right.box.y || left.box.x - right.box.x)
}

/**
 * The pieces of a region that its inscribed rectangle does not cover.
 *
 * A region is very often a backdrop *around* its content rather than a solid block: the walk cannot cross a
 * colour jump, so a window's client area comes back as the area around everything drawn on it, and its
 * largest rectangle is that area minus the content. This function reports the leftover pieces, and the
 * number and size of them is the diagnostic that says how much of a region a caller's rectangle actually
 * accounts for — which is the difference between "a panel" and "a panel with a form on it".
 *
 * @param {{pixels: number[], count: number, bounds: {x: number, y: number, width: number, height: number}}} region - the region.
 * @param {number} imageWidth - the image's width, for indexing.
 * @param {{x: number, y: number, width: number, height: number}} rectangle - the reported rectangle.
 * @param {number} [maxIslands] - stop counting after this many.
 * @returns {{count: number, truncated: boolean, largest: number, pixels: number, islands: {x: number, y: number, width: number, height: number, pixels: number}[]}} the islands, largest first, in image coordinates.
 */
export function regionIslands(region, imageWidth, rectangle, maxIslands = 16) {
  const box = rectangle ?? inscribedRectangle(region, imageWidth)?.box
  if (box === undefined || box === null) return { count: 0, truncated: false, largest: 0, pixels: 0, islands: [] }

  // The mask is the region's pixels that lie outside the rectangle, and each connected component of it is one
  // island. Building it as "outside the rectangle" rather than as "the region" is what makes the count
  // meaningful: the largest component inside the rectangle is the rectangle, and it is not an island.
  const left = region.bounds.x
  const top = region.bounds.y
  const width = region.bounds.width
  const height = region.bounds.height
  const mask = new Uint8Array(width * height)
  let outside = 0
  for (const index of region.pixels) {
    const x = index % imageWidth
    const y = (index - x) / imageWidth
    if (x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height) continue
    mask[(y - top) * width + (x - left)] = 1
    outside += 1
  }
  if (outside === 0) return { count: 0, truncated: false, largest: 0, pixels: 0, islands: [] }

  const seen = new Uint8Array(mask.length)
  const islands = []
  // Declared outside the walk so the neighbour helper closes over it, and cleared per island: a helper that
  // closed over a loop-scoped `queue` would reference a binding that does not exist yet the first time it ran.
  const queue = []

  /**
   * Claim one neighbour of an island.
   * @param {number} index - the neighbour's index in the mask.
   * @returns {void}
   */
  const take = (index) => {
    if (seen[index] === 1 || mask[index] === 0) return
    seen[index] = 1
    queue.push(index)
  }

  for (let start = 0; start < mask.length; start += 1) {
    if (mask[start] === 0 || seen[start] === 1) continue
    let pixels = 0
    let minX = width
    let minY = height
    let maxX = -1
    let maxY = -1
    queue.length = 0
    queue.push(start)
    seen[start] = 1
    while (queue.length > 0) {
      const index = queue.pop()
      pixels += 1
      const x = index % width
      const y = (index - x) / width
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (x > 0) take(index - 1)
      if (x < width - 1) take(index + 1)
      if (y > 0) take(index - width)
      if (y < height - 1) take(index + width)
    }
    islands.push({ x: left + minX, y: top + minY, width: maxX - minX + 1, height: maxY - minY + 1, pixels })
  }

  const sorted = islands.sort((a, b) => b.pixels - a.pixels)
  return {
    count: sorted.length,
    truncated: sorted.length > maxIslands,
    largest: sorted[0]?.pixels ?? 0,
    pixels: outside,
    islands: sorted.slice(0, maxIslands),
  }
}

/**
 * Pick the rectangles worth reporting out of all the regions.
 *
 * A screen is a tree of nested rectangles, and the regions are its leaves: the page, the panel, the
 * toolbar, the button and the label are all separate regions, and reporting all of them buries the one
 * a caller wants. Nesting is resolved by keeping only the rectangles that are not inside another
 * rectangle of the **same colour** — a button inside a white panel is a different colour and survives;
 * the panel's own border strip is the same white and does not.
 *
 * @param {object[]} elements - candidate rectangles, each with `box`, `area` and `color`.
 * @param {number} [colorTolerance] - per-channel difference within which two colours are the same. Default 8.
 * @param {number} [coverage] - fraction of the smaller rectangle that must be inside the larger. Default 0.9.
 * @returns {object[]} the survivors, largest first.
 */
export function pruneNested(elements, colorTolerance = 8, coverage = 0.9) {
  const sorted = [...elements].sort((a, b) => b.area - a.area)
  const kept = []
  for (const element of sorted) {
    const covered = kept.some((outer) => {
      if (!outer.color.every((value, index) => Math.abs(value - element.color[index]) <= colorTolerance)) return false
      const x1 = Math.max(element.box.x, outer.box.x)
      const y1 = Math.max(element.box.y, outer.box.y)
      const x2 = Math.min(element.box.x + element.box.width, outer.box.x + outer.box.width)
      const y2 = Math.min(element.box.y + element.box.height, outer.box.y + outer.box.height)
      const overlap = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
      return overlap >= coverage * Math.max(1, element.area)
    })
    if (!covered) kept.push(element)
  }
  return kept
}

/**
 * Segment a decoded image into candidate rectangles.
 *
 * The whole classical half of the structure in one function: grow the regions, take each one's largest
 * inscribed rectangle, measure it, classify it, record what it excludes, and drop the rectangles that
 * are slivers of their own region — a letter stroke, a border segment, a shadow, none of which has a
 * centre anybody meant to aim at.
 *
 * The result is deliberately **not filtered by size or position**. A full-screen panel is reported,
 * because it is genuinely a thing on the screen and a caller may want to click its centre; ranking is
 * left to the caller, which is the only party that knows what it is looking for. What is filtered is
 * what cannot be true: slivers of a region, and duplicates.
 *
 * @param {object} request - the segmentation.
 * @param {{width: number, height: number, data: Buffer}} request.image - the decoded image.
 * @param {number} [request.minWidth] - smallest rectangle to report. Default 8.
 * @param {number} [request.minHeight] - its height. Default 6.
 * @param {number} [request.maxElements] - stop after this many. Default 400.
 * @param {number} [request.delta] - the local colour tolerance. Default {@link LOCAL_DELTA}.
 * @param {number} [request.minRegionPixels] - smallest region worth a rectangle. Default 16.
 * @param {number} [request.minInscribedRatio] - how much of its region a rectangle must cover. Default 0.5.
 * @param {object} [request.thresholds] - classifier overrides.
 * @param {boolean} [request.withFullScreen] - keep a rectangle covering the whole image. Default false.
 * @param {boolean} [request.withIslands] - record what each rectangle excludes. Default true.
 * @returns {{elements: object[], stats: object}} the rectangles and what happened.
 */
export function segmentImage(request) {
  const image = request.image
  const minWidth = request.minWidth ?? 8
  const minHeight = request.minHeight ?? 6
  const maxElements = request.maxElements ?? 400
  const started = Date.now()

  const grown = growRegions(image, {
    delta: request.delta ?? LOCAL_DELTA,
    // 64 rather than 16: on a real screen most regions are the antialiased halo around a single glyph,
    // and since text is the OCR channel's job, a region only has to be big enough to be a surface.
    minPixels: request.minRegionPixels ?? 64,
  })
  // Only the biggest regions are worth an inscribed-rectangle search. The histogram of region sizes on
  // a real screenshot is brutal — the largest region is hundreds of thousands of pixels and the median
  // is twenty — because most regions are the antialiased band around one glyph. Running the search on
  // all of them costs seconds and produces rectangles that the filters below throw away anyway, so the
  // walk stops once it has enough material for `maxElements` survivors of a sensible size.
  const searchBudget = Math.max(64, maxElements * 4)
  const searchable = []
  let searched = 0
  for (const region of grown.regions) {
    if (searched >= searchBudget) break
    searched += 1
    searchable.push(region)
  }

  const candidates = []
  for (const region of searchable) {
    const inscribed = inscribedRectangle(region, image.width)
    if (inscribed === null) continue
    if (!request.withFullScreen && inscribed.box.width >= image.width && inscribed.box.height >= image.height) continue
    if (inscribed.box.width < minWidth || inscribed.box.height < minHeight) continue
    const measurements = measureElement(image, inscribed.box, region.mean, region.count, request.delta ?? LOCAL_DELTA)
    const classification = classifyElement(measurements, request.thresholds)
    const islands =
      request.withIslands === false
        ? { count: 0, truncated: false, largest: 0, pixels: 0, islands: [] }
        : regionIslands(region, image.width, inscribed.box)
    candidates.push({
      id: -1,
      box: inscribed.box,
      center: {
        x: Math.round(inscribed.box.x + inscribed.box.width / 2),
        y: Math.round(inscribed.box.y + inscribed.box.height / 2),
      },
      kind: classification.kind,
      score: classification.score,
      reason: classification.reason,
      color: measurements.color,
      solidity: Number(measurements.solidity.toFixed(3)),
      uniformity: Number(measurements.uniformity.toFixed(3)),
      edgeDensity: Number(measurements.edgeDensity.toFixed(3)),
      darkness: Number(measurements.darkness.toFixed(3)),
      area: inscribed.box.width * inscribed.box.height,
      regionPixels: region.count,
      inscribedRatio: Number(inscribed.coverage.toFixed(3)),
      excluded: { count: islands.count, truncated: islands.truncated, largest: islands.largest },
      text: null,
      textScore: null,
      inside: [],
      detector: null,
      detectorScore: null,
    })
  }

  const minRatio = Number.isFinite(request.minInscribedRatio) ? request.minInscribedRatio : 0.4
  const solid = candidates.filter((element) => element.inscribedRatio >= minRatio && element.area >= (request.minArea ?? 100))
  const nested = pruneNested(solid)
  const kept = nested
    .sort((a, b) => b.area - a.area)
    .slice(0, maxElements)
    // Reading order, which is what a caller looks at and what makes an id reproducible: top to bottom,
    // then left to right.
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    .map((element, index) => ({ ...element, id: index }))

  return {
    elements: kept,
    stats: {
      imageWidth: image.width,
      imageHeight: image.height,
      growth: grown.stats,
      searched,
      candidates: candidates.length,
      slivers: candidates.length - solid.length,
      nestedDropped: solid.length - nested.length,
      truncated: nested.length > kept.length ? nested.length - kept.length : 0,
      elapsedMs: Date.now() - started,
    },
  }
}

/**
 * Map OCR lines onto the rectangles that contain them.
 *
 * Containment rather than overlap: a label belongs to the control it sits inside, and an OCR box that
 * straddles two rectangles is describing both of them badly. The smallest containing rectangle wins,
 * because a screen is nested — a dialog contains a panel contains a button — and the innermost box is
 * the one a caller means.
 *
 * @param {object[]} lines - OCR lines with `{ text, score, x, y, width, height }` in image pixels.
 * @param {{id: number, box: {x: number, y: number, width: number, height: number}}[]} elements - the rectangles.
 * @returns {{attached: Map<number, object[]>, unclaimed: object[]}} the lines per element, and the ones on no element.
 */
export function attachText(lines, elements) {
  const attached = new Map()
  const unclaimed = []
  for (const line of lines) {
    let best = null
    let bestArea = Infinity
    for (const element of elements) {
      const box = element.box
      if (
        line.x >= box.x &&
        line.y >= box.y &&
        line.x + line.width <= box.x + box.width &&
        line.y + line.height <= box.y + box.height
      ) {
        const area = box.width * box.height
        if (area < bestArea) {
          bestArea = area
          best = element
        }
      }
    }
    if (best === null) {
      unclaimed.push(line)
      continue
    }
    const list = attached.get(best.id) ?? []
    list.push(line)
    attached.set(best.id, list)
  }
  return { attached, unclaimed }
}

/**
 * Attach detector boxes to the rectangles they best match.
 *
 * A class is attached when the detector's box overlaps the rectangle enough to be about the same
 * thing, measured as the intersection over the **detector's own area** rather than over the union. The
 * asymmetry is the point: a detector box for "laptop" is the whole laptop including its screen bezel
 * and keyboard, while the segmenter's rectangle may be just the screen, and IoU would then score a
 * correct match as a miss. What is wanted is "most of this detection is that rectangle".
 *
 * @param {{label: string, score: number, box: {x: number, y: number, width: number, height: number}}[]} objects - detections.
 * @param {{id: number, box: {x: number, y: number, width: number, height: number}}[]} elements - the rectangles.
 * @param {number} [minCoverage] - how much of a detection must fall inside a rectangle. Default 0.5.
 * @returns {Map<number, object>} element id to `{ label, score, coverage }`.
 */
export function attachDetector(objects, elements, minCoverage = 0.5) {
  const attached = new Map()
  for (const object of objects ?? []) {
    const area = Math.max(1, object.box.width * object.box.height)
    let best = null
    let bestOverlap = 0
    for (const element of elements) {
      const x1 = Math.max(object.box.x, element.box.x)
      const y1 = Math.max(object.box.y, element.box.y)
      const x2 = Math.min(object.box.x + object.box.width, element.box.x + element.box.width)
      const y2 = Math.min(object.box.y + object.box.height, element.box.y + element.box.height)
      const overlap = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
      if (overlap / area > bestOverlap) {
        bestOverlap = overlap / area
        best = element
      }
    }
    if (best === null || bestOverlap < minCoverage) continue
    const existing = attached.get(best.id)
    // The best-scoring detection wins a rectangle: one box can pick up both "laptop" and "tv", and
    // reporting the more confident noun is more useful than reporting the first one seen.
    if (existing === undefined || object.score > existing.score) {
      attached.set(best.id, { label: object.label, score: object.score, coverage: Number(bestOverlap.toFixed(3)) })
    }
  }
  return attached
}

/**
 * Build the element list a caller acts on: OCR lines, regions, and detections, joined into one list.
 *
 * Three sources of evidence, and they are **not** treated as equally reliable, because measurement on a
 * real screenshot says they are not:
 *
 *   `text`   an OCR line with its own box. Reliable: the shared engine reads `完全权限` at 0.99
 *            confidence on this screen, and a box with characters in it is a thing a caller can name.
 *            This is the primary channel.
 *   `region` a maximal near-constant-colour area's largest inscribed rectangle. Reliable about *flat
 *            things* and unreliable about text: the region walk merges a light backdrop with the glyphs
 *            it surrounds, so a label usually arrives as one hole-riddled region rather than as a box.
 *            Regions are therefore the channel for panels, toolbars and empty space, and they say so
 *            by their kind.
 *   `object` a detector box. Reliable about *objects*, loose about edges — never the sole reason to
 *            click somewhere.
 *
 * Keeping them as separate entries rather than merging them into one box per thing is a decision, not
 * an oversight. Merging an OCR line into the region containing it produces one rectangle with two
 * sources of provenance and no way for a caller to tell which one set the edges; linking them lets a
 * caller use the region to understand the layout and the text to decide what to click.
 *
 * The link is {@link Element.region}: the id of the smallest region that contains this element's box,
 * or null. It is what turns "a rectangle that says 确定" into "a rectangle that says 确定, and it is
 * the third button inside the dialog at (120,300) 640x420".
 *
 * @param {object} request - the pieces.
 * @param {object[]} request.regions - from {@link segmentImage}, with `id` already assigned.
 * @param {object[]} [request.lines] - OCR lines in image pixels.
 * @param {object[]} [request.objects] - detector boxes in image pixels.
 * @param {object[]} [request.images] - template matches in image pixels, each with the name of the
 *   template it came from and the score it scored.
 * @param {number} [request.maxElements] - stop after this many. Default 400.
 * @returns {{elements: object[], stats: object}} the joined list, in reading order with ids reset.
 */
export function buildElements(request) {
  const regions = Array.isArray(request.regions) ? request.regions : []
  const lines = Array.isArray(request.lines) ? request.lines : []
  const objects = Array.isArray(request.objects) ? request.objects : []
  const images = Array.isArray(request.images) ? request.images : []
  const maxElements = request.maxElements ?? 400

  /** The smallest region whose box contains a rectangle entirely. */
  const regionFor = (box) => {
    let best = null
    let bestArea = Infinity
    for (const region of regions) {
      const outer = region.box
      if (
        box.x >= outer.x &&
        box.y >= outer.y &&
        box.x + box.width <= outer.x + outer.width &&
        box.y + box.height <= outer.y + outer.height
      ) {
        const area = outer.width * outer.height
        if (area < bestArea) {
          bestArea = area
          best = region
        }
      }
    }
    return best
  }

  const elements = []
  for (const region of regions) {
    elements.push({
      kind: 'region',
      source: `region:${region.kind}`,
      box: region.box,
      center: region.center,
      text: null,
      textScore: null,
      color: region.color,
      score: region.score,
      appearance: region.kind,
      region: null,
      detector: region.detector ?? null,
      detectorScore: region.detectorScore ?? null,
      detail: {
        inscribedRatio: region.inscribedRatio,
        excluded: region.excluded,
        uniformity: region.uniformity,
        edgeDensity: region.edgeDensity,
        darkness: region.darkness,
        reason: region.reason,
      },
    })
  }
  for (const line of lines) {
    const region = regionFor(line)
    elements.push({
      kind: 'text',
      source: 'ocr',
      box: { x: line.x, y: line.y, width: line.width, height: line.height },
      center: { x: Math.round(line.x + line.width / 2), y: Math.round(line.y + line.height / 2) },
      text: line.text,
      textScore: line.score ?? null,
      color: null,
      score: line.score ?? null,
      appearance: 'text',
      region: region === null ? null : region.id,
      detector: null,
      detectorScore: null,
      detail: { fromEngine: request.ocrEngine ?? null },
    })
  }
  for (const object of objects) {
    const region = regionFor(object.box)
    elements.push({
      kind: 'object',
      source: `detector:${object.label}`,
      box: object.box,
      center: object.center,
      text: null,
      textScore: null,
      color: null,
      score: object.score,
      appearance: 'picture',
      region: region === null ? null : region.id,
      detector: object.label,
      detectorScore: object.score,
      detail: { coverage: object.coverage ?? null, labelZh: object.labels_zh ?? null },
    })
  }
  for (const image of images) {
    const region = regionFor({ x: image.x, y: image.y, width: image.width, height: image.height })
    elements.push({
      kind: 'image',
      source: `template:${image.name}`,
      box: { x: image.x, y: image.y, width: image.width, height: image.height },
      center: { x: image.center?.x ?? image.x + Math.round(image.width / 2), y: image.center?.y ?? image.y + Math.round(image.height / 2) },
      text: null,
      textScore: null,
      color: null,
      score: image.score,
      appearance: 'picture',
      region: region === null ? null : region.id,
      detector: null,
      detectorScore: null,
      detail: {
        template: image.name,
        path: image.path ?? null,
        scale: image.scale ?? 1,
        difference: image.difference ?? null,
        method: 'zncc',
      },
    })
  }

  const byBox = (a, b) => a.box.y - b.box.y || a.box.x - b.box.x
  // Regions first in the sort so that, at the same coordinate, the container is described before its
  // contents — which is how a person reads a screen.
  const ordered = elements
    .sort((a, b) => byBox(a, b) || (a.kind === 'region' ? -1 : b.kind === 'region' ? 1 : 0))
    .slice(0, maxElements)
    .map((element, index) => ({ ...element, id: index }))

  // Nesting is recorded after slicing, so `inside` always refers to an element the caller can see.
  const inside = new Map(ordered.map((element) => [element.id, []]))
  for (const element of ordered) {
    for (const other of ordered) {
      if (other.id === element.id) continue
      if (
        other.box.x >= element.box.x &&
        other.box.y >= element.box.y &&
        other.box.x + other.box.width <= element.box.x + element.box.width &&
        other.box.y + other.box.height <= element.box.y + element.box.height &&
        (other.box.width < element.box.width || other.box.height < element.box.height)
      ) {
        inside.get(element.id).push(other.id)
      }
    }
  }

  return {
    elements: ordered.map((element) => ({ ...element, inside: inside.get(element.id) ?? [] })),
    stats: {
      regions: regions.length,
      lines: lines.length,
      objects: objects.length,
      images: images.length,
      emitted: ordered.length,
      truncated: elements.length > ordered.length,
    },
  }
}

/**
 * Read lines off an image with the shared engine, in image coordinates.
 *
 * The engine is given the file unchanged, so its boxes are already in the image's pixels; this wrapper
 * exists to give the caller one shape regardless of which engine answered and to keep the engine's own
 * error out of the segmentation path, where it would be reported as a segmentation failure.
 *
 * The recogniser is injected rather than imported, so this module stays free of the process and file
 * machinery in `ocr.mjs` and can be tested without one.
 *
 * @param {object} options - the read.
 * @param {string} options.path - the image file.
 * @param {Function} options.recognise - the recogniser, `(path, options) => Promise<object>`.
 * @param {string} [options.language] - the language name.
 * @param {number} [options.timeoutMs] - patience.
 * @returns {Promise<{lines: object[], engine: string|null, fault: object|null, elapsedMs: number}>} the lines and how they were read.
 */
export async function readLines({ path, recognise, language, timeoutMs }) {
  try {
    const result = await recognise(path, { engine: 'auto', scale: 1, language, timeoutMs })
    return {
      lines: (result.lines ?? []).map((line) => ({
        text: line.text,
        score: line.score ?? null,
        x: Math.round(line.x),
        y: Math.round(line.y),
        width: Math.round(line.width),
        height: Math.round(line.height),
      })),
      engine: result.engine ?? null,
      fault: result.fault ?? null,
      elapsedMs: result.elapsedMs ?? 0,
    }
  } catch (error) {
    return {
      lines: [],
      engine: null,
      fault: {
        reason: error instanceof Error ? error.message : String(error),
        kind: 'ocr',
        note: 'OCR 失败，本次结构里没有文字。',
      },
      elapsedMs: 0,
    }
  }
}
