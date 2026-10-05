/**
 * Finding a small picture inside a bigger one, and saying where it is.
 *
 * This module answers one question — "where in this capture does this template appear?" — with a
 * number that means something. It is pure: two decoded images in, a list of positions and scores
 * out. No file, no process, no screen.
 *
 * ## What the score is
 *
 * The score is the zero-mean normalised cross-correlation (ZNCC) of the template against the patch
 * of the search image it sits on, over 0..1 for the useful range:
 *
 *   1.0   every pixel agrees after brightness and contrast are removed
 *   0.9   the same picture rendered slightly differently — a different antialiasing, a compressed
 *         copy, a one-pixel-wide edge that fell differently
 *   0.7   recognisably the same shape with real differences
 *   0.0   unrelated; the two have nothing in common beyond their average colour
 *
 * Because the means are subtracted and the result is divided by both standard deviations, a
 * template still matches when the screen draws it lighter, darker, or with a different contrast —
 * a greyed-out toolbar icon matches its enabled twin. What it does NOT tolerate is a different
 * *shape*: a rotation, a mirror, a 25% resize or a recoloured glyph all move the score down, which
 * is why size is searched explicitly (`scales`) rather than hoped for.
 *
 * The template's transparent pixels are excluded from the match (see `maskThreshold`), so an icon
 * saved with an alpha channel is compared on the icon and not on the arbitrary backdrop behind it.
 *
 * ## Why a pyramid
 *
 * A full 1920x1080 capture against a 32x32 template is two billion multiply-adds if every position
 * is scored at full resolution — seconds to minutes in JavaScript, per template. So the search runs
 * coarse-to-fine instead: search and template are halved together until the template is a few
 * pixels across, every position at that level is scored, the best few dozen peaks are kept, and each
 * one is refined through the finer levels in a small window around its prediction. The final
 * positions and scores are computed on the original pixels, so the answer is exact even though the
 * search that found it was not.
 *
 * The pyramid is why the cost is dominated by the capture size rather than by the template: a
 * full-screen search with a 32x32 template evaluates tens of thousands of positions, not millions.
 *
 * @module computer-use/core/match
 */

/** Raised when a match cannot be attempted at all, with the reason attached. */
export class MatchError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'MatchError'
  }
}

/**
 * The default acceptance floor.
 *
 * Measured on this machine rather than chosen by taste. Against a real 1408x715 capture, with 28x28
 * templates cut out of it:
 *
 *   1.000   the crop found itself, at its own position, with a pixel difference of 0
 *   0.86-0.88 the same content put through a 125% or 80% rescale and searched back
 *   1.000   the same icon under an affine tint (a hover highlight blended towards a colour) — the
 *           normalisation removes it exactly, which is the point of subtracting both means
 *   0.49    the same icon with half of it covered by something else
 *   0.80    the worst coincidental score seen for a template that was on screen elsewhere
 *   < 0.7   unrelated 28x28 interface tiles, in the great majority of cases
 *
 * 0.85 sits above the coincidental band and below the rescaled band. The two are close, so the
 * floor is a decision the caller can overrule per template — and the best score seen is always
 * reported even when it falls below the floor, because "the best was 0.78" is the number that turns
 * a miss into a diagnosis.
 *
 * @type {number}
 */
export const DEFAULT_MIN_SCORE = 0.85

/** How many matches one template returns at most, unless asked otherwise. */
export const DEFAULT_MAX_MATCHES = 8

/** Peaks carried from one pyramid level to the next within one batch. Larger than maxMatches on
 * purpose: a coarse peak that is a few pixels out is still refined to the right place, but a peak
 * that was never kept cannot be recovered. */
const DEFAULT_CANDIDATES = 32

/** How many coarse peaks may be refined in total before a scale is declared a miss. */
const MAX_REFINED_CANDIDATES = 512

/**
 * Template alpha below which a pixel does not take part in the match.
 *
 * Not zero: a translucent edge pixel is a blend of the icon and whatever was behind it when it was
 * saved, and the thing behind it is exactly the arbitrary part this threshold exists to exclude.
 * @type {number}
 */
export const DEFAULT_MASK_THRESHOLD = 32

/**
 * The scales `scale: "auto"` tries, in the order they are attempted.
 *
 * 1 first because a template cropped from a capture of this same screen is already the right size,
 * and a caller who names one scale gets exactly one. The rest cover the ordinary ways a size
 * mismatch happens: the same interface at 100% and at 125% display scaling, a browser at 90% or
 * 110% zoom, and an icon saved at half or double size.
 * @type {readonly number[]}
 */
export const AUTO_SCALES = Object.freeze([1, 0.75, 1.25, 0.5, 1.5, 2])

/** How coarse the search may get: at most four halvings, so a 32x32 template bottoms out at 2x2. */
const MAX_LEVELS = 4

/** A template narrower or shorter than this at a level is too small to locate anything there. */
const MIN_TEMPLATE_SIDE = 6

/** Below this the coarse search is slower than the fine one it saves, so it is not worth halving. */
const MIN_SEARCH_SIDE = 24

/** A template whose luma standard deviation is below this has no shape to correlate. */
const MIN_TEMPLATE_CONTRAST = 6

/** The lowest score collected at the coarsest level: permissive, because refinement does the rejecting. */
const COARSE_FLOOR = 0.35

/** A safety valve on the coarsest sweep, so a pathological template cannot exhaust memory. */
const MAX_PEAKS = 50_000

/**
 * A single-channel image: one byte of luma per pixel, plus the alpha it came from when the source
 * had one.
 *
 * Luma rather than colour for two reasons: the correlation is three times cheaper, and matching a
 * shape does not need to know its hue — a blue icon and the same icon greyed out share their luma
 * structure, which is what the caller usually means by "find this button".
 *
 * @typedef {object} Plane
 * @property {number} width - pixels across.
 * @property {number} height - pixels down.
 * @property {Uint8Array} values - `width * height` luma samples, row-major.
 * @property {Uint8Array|null} alpha - the source's alpha, or null when it was fully opaque.
 */

/**
 * One template, resampled to one scale and reduced to what the hot loop needs.
 *
 * The values are pre-centred (`values - mean`) so the per-position sum of products *is* the
 * covariance: the loop that runs millions of times does three accumulations and no subtractions.
 *
 * @typedef {object} TemplateLevel
 * @property {number} width - template width at this level.
 * @property {number} height - template height at this level.
 * @property {number} n - how many template pixels take part in the match.
 * @property {number} mean - the mean luma of those pixels.
 * @property {number} variance - their summed squared deviation from the mean.
 * @property {Float32Array} centered - `values - mean`, one per pixel.
 * @property {Uint8Array|null} mask - 1 where the pixel takes part, 0 where alpha excluded it.
 */

/**
 * Read one RGBA image as a luma plane, keeping alpha only when the image is not fully opaque.
 *
 * Rec. 601 weights rather than a flat average: the search and the template go through the same
 * conversion, so the weights only decide how much a colour difference is worth, and human eyes
 * weight green the most. A flat average makes a red-on-blue icon look flatter than it is.
 *
 * @param {{width: number, height: number, data: Uint8Array|Buffer}} image - a decoded PNG.
 * @returns {Plane} the plane.
 * @throws {MatchError} when the image has no usable pixels.
 */
export function toPlane(image) {
  const width = Math.round(Number(image?.width))
  const height = Math.round(Number(image?.height))
  const data = image?.data
  if (!(width > 0) || !(height > 0) || data === undefined || data === null) {
    throw new MatchError(`需要一张有像素的图，收到 ${JSON.stringify({ width: image?.width, height: image?.height })}。`)
  }
  if (data.length < width * height * 4) {
    throw new MatchError(`图像数据不完整：${width}x${height} 需要 ${width * height * 4} 字节，只有 ${data.length} 字节。`)
  }

  const values = new Uint8Array(width * height)
  let opaque = true
  for (let index = 0; index < width * height; index += 1) {
    const offset = index * 4
    values[index] = Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2])
    if (data[offset + 3] < 255) opaque = false
  }

  if (opaque) return { width, height, values, alpha: null }
  const alpha = new Uint8Array(width * height)
  for (let index = 0; index < width * height; index += 1) alpha[index] = data[index * 4 + 3]
  return { width, height, values, alpha }
}

/**
 * Resample a plane to a new size: box average when shrinking, bilinear when growing.
 *
 * Averaging on the way down is what makes a coarse level mean anything — a single sampled pixel of
 * an antialiased edge is a coin flip, while the mean of the block it came from is the same picture
 * the eye sees. Interpolating on the way up is what lets a template recorded at one size be
 * compared against the same icon drawn at another: a renderer interpolates, so a nearest-neighbour
 * template would be compared block-for-block against a smooth edge and lose score for it.
 *
 * @param {Plane} plane - the source.
 * @param {number} width - target width.
 * @param {number} height - target height.
 * @returns {Plane} the resampled plane.
 * @throws {MatchError} when the target size is not positive.
 */
export function resamplePlane(plane, width, height) {
  const w = Math.round(Number(width))
  const h = Math.round(Number(height))
  if (!(w > 0) || !(h > 0)) throw new MatchError(`重采样尺寸无效：${width}x${height}。`)
  if (w === plane.width && h === plane.height) return plane

  const out = { width: w, height: h, values: new Uint8Array(w * h), alpha: plane.alpha === null ? null : new Uint8Array(w * h) }
  const scaleX = plane.width / w
  const scaleY = plane.height / h
  const shrinking = scaleX > 1 || scaleY > 1

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const target = y * w + x
      if (shrinking) {
        const left = Math.floor(x * scaleX)
        const top = Math.floor(y * scaleY)
        const right = Math.max(left + 1, Math.floor((x + 1) * scaleX))
        const bottom = Math.max(top + 1, Math.floor((y + 1) * scaleY))
        let sum = 0
        let sumAlpha = 0
        let count = 0
        for (let sy = top; sy < Math.min(bottom, plane.height); sy += 1) {
          for (let sx = left; sx < Math.min(right, plane.width); sx += 1) {
            const source = sy * plane.width + sx
            sum += plane.values[source]
            if (plane.alpha !== null) sumAlpha += plane.alpha[source]
            count += 1
          }
        }
        const divisor = count > 0 ? count : 1
        out.values[target] = Math.round(sum / divisor)
        if (out.alpha !== null) out.alpha[target] = Math.round(sumAlpha / divisor)
        continue
      }

      // Bilinear, with the sample point at the centre of the target pixel so a 1:1 resize is exact.
      const fx = Math.min(plane.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5))
      const fy = Math.min(plane.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5))
      const x0 = Math.floor(fx)
      const y0 = Math.floor(fy)
      const x1 = Math.min(plane.width - 1, x0 + 1)
      const y1 = Math.min(plane.height - 1, y0 + 1)
      const wx = fx - x0
      const wy = fy - y0
      const sample = (array, a, b) =>
        array[a] * (1 - wx) * (1 - wy) + array[b] * wx * (1 - wy) + array[a + plane.width] * (1 - wx) * wy + array[b + plane.width] * wx * wy
      const topLeft = y0 * plane.width + x0
      const topRight = y0 * plane.width + x1
      out.values[target] = Math.round(sample(plane.values, topLeft, topRight))
      if (out.alpha !== null) out.alpha[target] = Math.round(sample(plane.alpha, topLeft, topRight))
    }
  }
  return out
}

/**
 * Halve a plane by averaging each 2x2 block.
 *
 * An odd row or column at the edge is dropped rather than padded: padding would invent pixels, and
 * the peaks carried between levels are refined in a window, so a half-pixel of drift at a coarse
 * level costs nothing.
 *
 * @param {Plane} plane - the source.
 * @returns {Plane} the halved plane.
 */
export function halvePlane(plane) {
  const width = Math.max(1, Math.floor(plane.width / 2))
  const height = Math.max(1, Math.floor(plane.height / 2))
  const out = { width, height, values: new Uint8Array(width * height), alpha: plane.alpha === null ? null : new Uint8Array(width * height) }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const target = y * width + x
      const a = (y * 2) * plane.width + x * 2
      const b = a + 1
      const c = a + plane.width
      const d = c + 1
      out.values[target] = Math.round((plane.values[a] + plane.values[b] + plane.values[c] + plane.values[d]) / 4)
      if (out.alpha !== null) out.alpha[target] = Math.round((plane.alpha[a] + plane.alpha[b] + plane.alpha[c] + plane.alpha[d]) / 4)
    }
  }
  return out
}

/**
 * How many times search and template can be halved together before the template stops being a shape.
 *
 * Both are stopped for a reason. Too few levels and the full sweep is expensive; too many and the
 * template is four pixels of mush that correlates with everything, so the peaks carried forward are
 * noise and the refinement has nothing true to refine.
 *
 * @param {number} searchWidth - search image width.
 * @param {number} searchHeight - search image height.
 * @param {number} templateWidth - template width at scale 1.
 * @param {number} templateHeight - template height at scale 1.
 * @returns {number} the number of halvings, 0 for a full-resolution search.
 */
export function pyramidDepth(searchWidth, searchHeight, templateWidth, templateHeight) {
  let levels = 0
  while (levels < MAX_LEVELS) {
    const nextTemplate = Math.floor(Math.min(templateWidth, templateHeight) / 2 ** (levels + 1))
    const nextSearch = Math.floor(Math.min(searchWidth, searchHeight) / 2 ** (levels + 1))
    if (nextTemplate < MIN_TEMPLATE_SIDE || nextSearch < MIN_SEARCH_SIDE) break
    levels += 1
  }
  return levels
}

/**
 * Turn one plane into the pre-centred template a scoring loop can use.
 *
 * @param {Plane} plane - the template at one scale and one level.
 * @param {number} maskThreshold - alpha below which a pixel is excluded.
 * @returns {TemplateLevel|null} the level, or null when too little of the template survives.
 */
function prepareLevel(plane, maskThreshold) {
  const total = plane.width * plane.height
  const mask = plane.alpha === null ? null : new Uint8Array(total)
  let n = 0
  let sum = 0
  for (let index = 0; index < total; index += 1) {
    const included = plane.alpha === null || plane.alpha[index] >= maskThreshold
    if (!included) continue
    if (mask !== null) mask[index] = 1
    n += 1
    sum += plane.values[index]
  }
  if (n < 4) return null

  const mean = sum / n
  let variance = 0
  const centered = new Float32Array(total)
  for (let index = 0; index < total; index += 1) {
    if (mask !== null && mask[index] === 0) continue
    const value = plane.values[index] - mean
    centered[index] = value
    variance += value * value
  }
  return { width: plane.width, height: plane.height, n, mean, variance, centered, mask }
}

/**
 * Score one placement of a template level on a search plane.
 *
 * One pass over the template's pixels accumulates everything the score needs: the sum and the sum
 * of squares of the search patch (from which its variance follows), the sum of products with the
 * centred template (which is the covariance, because the template's own sum is zero by
 * construction), and the mean absolute pixel difference. The last one is not part of the score — it
 * is the raw, un-normalised distance between the two pictures, which tells a caller whether it is
 * looking at the same render (near 0) or at a recoloured cousin (large, with a good score).
 *
 * @param {Plane} search - the search plane.
 * @param {TemplateLevel} level - the template at the matching level.
 * @param {number} ox - placement x, top-left.
 * @param {number} oy - placement y, top-left.
 * @returns {{score: number, difference: number, n: number}} the score and the raw distance.
 */
function scoreAt(search, level, ox, oy) {
  const width = level.width
  const height = level.height
  const centered = level.centered
  const mask = level.mask
  const values = search.values
  let sumSearch = 0
  let sumSquares = 0
  let sumProduct = 0
  let difference = 0
  let index = 0

  for (let y = 0; y < height; y += 1) {
    let source = (oy + y) * search.width + ox
    for (let x = 0; x < width; x += 1, index += 1, source += 1) {
      if (mask !== null && mask[index] === 0) continue
      const sample = values[source]
      const deviation = centered[index]
      sumSearch += sample
      sumSquares += sample * sample
      sumProduct += deviation * sample
      difference += Math.abs(deviation + level.mean - sample)
    }
  }

  const n = level.n
  const varianceSearch = sumSquares - (sumSearch * sumSearch) / n
  const meanDifference = difference / n
  // A patch flatter than the template cannot correlate with it: dividing by its standard deviation
  // would either blow up or, worse, produce a confident score out of rounding noise.
  if (!(varianceSearch > 0) || !(level.variance > 0)) return { score: 0, difference: meanDifference, n }
  const score = sumProduct / Math.sqrt(varianceSearch * level.variance)
  return { score: Math.max(-1, Math.min(1, score)), difference: meanDifference, n }
}

/**
 * Keep the best peaks that are not just the same peak seen twice.
 *
 * Non-maximum suppression in Chebyshev distance: a candidate is dropped when an already accepted
 * one is within `radius` on both axes. The radius is proportional to the template because two
 * placements that differ by less than a third of the template are the same object found twice, not
 * two objects.
 *
 * @param {{x: number, y: number, score: number, difference: number}[]} peaks - candidates, any order.
 * @param {number} radius - how close two peaks may be before they count as one.
 * @param {number} cap - how many to keep.
 * @returns {object[]} the kept peaks, best first.
 */
function suppress(peaks, radius, cap) {
  const sorted = [...peaks].sort((a, b) => b.score - a.score)
  const kept = []
  for (const peak of sorted) {
    let clear = true
    for (const other of kept) {
      if (Math.abs(other.x - peak.x) <= radius && Math.abs(other.y - peak.y) <= radius) {
        clear = false
        break
      }
    }
    if (!clear) continue
    kept.push(peak)
    if (kept.length >= cap) break
  }
  return kept
}

/**
 * Score every placement at one level and keep the best separated peaks, best first.
 *
 * The suppression radius here is half the template, larger than the one used on the final list: at a
 * coarse level the same object produces a blob of peaks a few pixels wide, and a screen full of
 * repeated rows — a list, a task bar, a table — produces thousands more. Collapsing those into one
 * candidate each is what keeps a unique icon somewhere else on the screen from being crowded out of
 * the candidate list entirely, which is a failure that looks exactly like "not on screen".
 *
 * @param {Plane} search - the level's search plane.
 * @param {TemplateLevel} level - the level's template.
 * @param {number} floor - the lowest score worth collecting.
 * @param {number} radius - how close two peaks may be before they count as one.
 * @returns {{peaks: object[], positions: number, truncated: boolean}} the peaks, best first, and the work done.
 */
function sweep(search, level, floor, radius) {
  const maxX = search.width - level.width
  const maxY = search.height - level.height
  const peaks = []
  let positions = 0
  let truncated = false

  for (let oy = 0; oy <= maxY; oy += 1) {
    for (let ox = 0; ox <= maxX; ox += 1) {
      positions += 1
      const result = scoreAt(search, level, ox, oy)
      if (result.score < floor) continue
      if (peaks.length >= MAX_PEAKS) {
        truncated = true
        continue
      }
      peaks.push({ x: ox, y: oy, score: result.score, difference: result.difference })
    }
  }
  return { peaks: suppress(peaks, radius, MAX_PEAKS), positions, truncated }
}

/**
 * Refine one peak at the next finer level, looking in a small window around where it predicts.
 *
 * The window is ±2 pixels of the prediction. It has to be non-zero because halving rounds, and it
 * has to be small because the peak is already within a couple of coarse pixels of the answer; a wide
 * window would let a wrong-but-stronger neighbour capture the refinement.
 *
 * @param {Plane} search - the finer search plane.
 * @param {TemplateLevel} level - the finer template.
 * @param {object} peak - the coarse peak.
 * @param {number} radius - the half-width of the search window.
 * @returns {{peak: object|null, evaluated: number}} the best placement in the window, and the work done.
 */
function refine(search, level, peak, radius) {
  const predictedX = peak.x * 2
  const predictedY = peak.y * 2
  const maxX = search.width - level.width
  const maxY = search.height - level.height
  if (maxX < 0 || maxY < 0) return { peak: null, evaluated: 0 }

  let best = null
  let evaluated = 0
  for (let dy = -radius; dy <= radius; dy += 1) {
    const oy = predictedY + dy
    if (oy < 0 || oy > maxY) continue
    for (let dx = -radius; dx <= radius; dx += 1) {
      const ox = predictedX + dx
      if (ox < 0 || ox > maxX) continue
      evaluated += 1
      const result = scoreAt(search, level, ox, oy)
      if (best === null || result.score > best.score) {
        best = { x: ox, y: oy, score: result.score, difference: result.difference }
      }
    }
  }
  return { peak: best, evaluated }
}

/**
 * Estimate where the true peak lies between two whole pixels.
 *
 * The correlation surface around a real match is a smooth bump, so the three scores that straddle
 * it fit a parabola whose vertex is the sub-pixel position. This matters for a click even though a
 * pixel is small: the standard error of a whole-pixel peak is around half a pixel, and the error of
 * a parabola fit is a fraction of that, so a template match lands on the middle of an icon rather
 * than on the pixel next to it.
 *
 * @param {Plane} search - the search plane.
 * @param {TemplateLevel} level - the template.
 * @param {object} peak - the whole-pixel peak.
 * @returns {{x: number, y: number}} the refined position, in search pixels.
 */
function subPixel(search, level, peak) {
  const maxX = search.width - level.width
  const maxY = search.height - level.height
  const axis = (offsetX, offsetY) => {
    const x = peak.x + offsetX
    const y = peak.y + offsetY
    if (x < 0 || y < 0 || x > maxX || y > maxY) return null
    return scoreAt(search, level, x, y).score
  }

  const fit = (before, at, after) => {
    if (before === null || after === null) return 0
    const denominator = before - 2 * at + after
    if (!(denominator < 0)) return 0
    const delta = (0.5 * (before - after)) / denominator
    return Math.abs(delta) <= 0.5 ? delta : 0
  }

  return {
    x: peak.x + fit(axis(-1, 0), peak.score, axis(1, 0)),
    y: peak.y + fit(axis(0, -1), peak.score, axis(0, 1)),
  }
}

/**
 * Draw the matches onto a copy of the search image, so a person can look at the answer.
 *
 * Every conclusion this module reaches is a comparison of pixels, and a rectangle drawn on the
 * picture is the only form of that comparison a human can check at a glance: a score of 0.87 means
 * one thing when it is drawn around the icon the caller meant and quite another when it is drawn
 * around the row above it. The first match is drawn in red and the rest in amber, because the
 * ranking is what a click will use.
 *
 * @param {{width: number, height: number, data: Uint8Array|Buffer, bitDepth?: number, colorType?: number}} image - the search image.
 * @param {{x: number, y: number, width: number, height: number}[]} boxes - the boxes to outline, best first.
 * @param {object} [options] - `{ thickness }`. Default 2.
 * @returns {object} a new image; the input is not modified.
 */
export function annotateMatches(image, boxes, options = {}) {
  const thickness = Number.isFinite(options.thickness) ? Math.max(1, Math.round(options.thickness)) : 2
  const out = { width: image.width, height: image.height, data: Buffer.from(image.data), bitDepth: 8, colorType: 6 }
  boxes.forEach((box, index) => {
    const colour = index === 0 ? [255, 0, 0, 255] : [255, 165, 0, 255]
    const x = Math.round(box.x ?? box.pixel?.x ?? 0)
    const y = Math.round(box.y ?? box.pixel?.y ?? 0)
    const width = Math.round(box.width ?? 0)
    const height = Math.round(box.height ?? 0)
    for (let step = 0; step < thickness; step += 1) {
      rectangle(out, x - step, y - step, width + 2 * step, height + 2 * step, colour)
    }
    const centreX = x + Math.round(width / 2)
    const centreY = y + Math.round(height / 2)
    for (let step = -3; step <= 3; step += 1) {
      setImagePixel(out, centreX + step, centreY, colour)
      setImagePixel(out, centreX, centreY + step, colour)
    }
  })
  return out
}

/**
 * Outline one rectangle, clipped to the image.
 * @param {object} image - the image, modified in place.
 * @param {number} x - left.
 * @param {number} y - top.
 * @param {number} width - how wide.
 * @param {number} height - how tall.
 * @param {number[]} colour - the RGBA to write.
 * @returns {void}
 */
function rectangle(image, x, y, width, height, colour) {
  for (let column = x; column < x + width; column += 1) {
    setImagePixel(image, column, y, colour)
    setImagePixel(image, column, y + height, colour)
  }
  for (let row = y; row < y + height; row += 1) {
    setImagePixel(image, x, row, colour)
    setImagePixel(image, x + width, row, colour)
  }
}

/**
 * Write one pixel, ignoring anything outside the image.
 * @param {object} image - the image, modified in place.
 * @param {number} x - column.
 * @param {number} y - row.
 * @param {number[]} colour - the RGBA to write.
 * @returns {void}
 */
function setImagePixel(image, x, y, colour) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return
  const index = (y * image.width + x) * 4
  image.data[index] = colour[0]
  image.data[index + 1] = colour[1]
  image.data[index + 2] = colour[2]
  image.data[index + 3] = colour[3]
}

/**
 * Normalise what the caller asked to search over into a list of scale factors.
 *
 * @param {number|string|number[]|undefined} requested - a number, an array, or `"auto"`.
 * @returns {number[]} the scales, positive and deduplicated, in the order given.
 * @throws {MatchError} when the value is not a usable scale list.
 */
export function normaliseScales(requested) {
  if (requested === undefined || requested === null) return [1]
  const list = requested === 'auto' ? [...AUTO_SCALES] : Array.isArray(requested) ? requested : [requested]
  const scales = []
  for (const entry of list) {
    const scale = Number(entry)
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new MatchError(`scale 只能是正数、正数数组或 "auto"，收到 ${JSON.stringify(entry)}。`)
    }
    if (!scales.includes(scale)) scales.push(scale)
  }
  if (scales.length === 0) throw new MatchError('scale 列表是空的：至少要有一个缩放倍数。')
  return scales
}

/**
 * Find a template in a search image.
 *
 * @param {{width: number, height: number, data: Uint8Array|Buffer}} searchImage - the decoded capture.
 * @param {{width: number, height: number, data: Uint8Array|Buffer}} templateImage - the decoded template.
 * @param {object} [options] - the search.
 * @param {number} [options.minScore] - the acceptance floor. Default 0.8.
 * @param {number} [options.maxMatches] - how many positions to return at most. Default 8.
 * @param {number|string|number[]} [options.scales] - the template sizes to try, in multiples of its own
 *   size: a number, an array of numbers, or `"auto"` for {@link AUTO_SCALES}. Default 1.
 * @param {number} [options.maskThreshold] - template alpha below which a pixel is excluded. Default 32.
 * @param {number} [options.maxCandidates] - peaks carried between pyramid levels. Default 24.
 * @returns {{width: number, height: number, matches: object[], best: object|null, faults: object[], scales: number[], levels: number, positions: number, truncated: boolean, elapsedMs: number}} the result.
 *   `positions` is how many placements were scored, which is the cost of the search in the unit that
 *   decides it; `levels` is how many halvings the pyramid used; `truncated` is true when the coarse
 *   sweep hit its safety cap, so a lower-scoring match may not have been considered.
 * @throws {MatchError} when either image has no usable pixels, or a scale is unusable.
 */
export function matchTemplate(searchImage, templateImage, options = {}) {
  const started = Date.now()
  const search = toPlane(searchImage)
  const template = toPlane(templateImage)
  const minScore = Number.isFinite(options.minScore) ? Number(options.minScore) : DEFAULT_MIN_SCORE
  const maxMatches = Number.isFinite(options.maxMatches) ? Math.max(1, Math.round(options.maxMatches)) : DEFAULT_MAX_MATCHES
  const candidates = Number.isFinite(options.maxCandidates) ? Math.max(1, Math.round(options.maxCandidates)) : DEFAULT_CANDIDATES
  const maskThreshold = Number.isFinite(options.maskThreshold) ? Number(options.maskThreshold) : DEFAULT_MASK_THRESHOLD
  const scales = normaliseScales(options.scales)

  const faults = []
  const scored = []
  let levels = 0
  let positions = 0
  let truncated = false

  for (const scale of scales) {
    const width = Math.max(1, Math.round(template.width * scale))
    const height = Math.max(1, Math.round(template.height * scale))
    if (width > search.width || height > search.height) {
      faults.push({
        kind: 'template-larger',
        scale,
        reason: `scale ${scale} 下模板是 ${width}x${height}，比搜索图 ${search.width}x${search.height} 还大。`,
      })
      continue
    }

    const scaled = scale === 1 ? template : resamplePlane(template, width, height)
    const native = prepareLevel(scaled, maskThreshold)
    if (native === null) {
      faults.push({
        kind: 'template-empty',
        scale,
        reason: `scale ${scale} 下模板几乎没有不透明像素（alpha 阈值 ${maskThreshold}），没有可比的内容。`,
      })
      continue
    }
    const contrast = Math.sqrt(native.variance / native.n)
    if (!(contrast >= MIN_TEMPLATE_CONTRAST)) {
      faults.push({
        kind: 'template-flat',
        scale,
        reason:
          `scale ${scale} 下模板的亮度标准差只有 ${contrast.toFixed(1)}（低于 ${MIN_TEMPLATE_CONTRAST}）：` +
          '这是一块近乎纯色的图，相关系数没有意义。要定位纯色块请用区域分区，而不是模板匹配。',
      })
      continue
    }

    // Search and template are halved together, level for level, so that a placement at level k and a
    // placement at level k-1 describe the same rectangle of the same picture.
    const depth = pyramidDepth(search.width, search.height, native.width, native.height)
    levels = Math.max(levels, depth)
    const searchLevels = [search]
    const templatePlanes = [scaled]
    for (let index = 0; index < depth; index += 1) {
      searchLevels.push(halvePlane(searchLevels[index]))
      templatePlanes.push(halvePlane(templatePlanes[index]))
    }
    const templateLevels = templatePlanes.map((plane) => prepareLevel(plane, maskThreshold))
    // A template that was mostly one flat colour can lose all its contrast on the way down; the
    // coarsest level that still has a shape is where the sweep starts.
    let usable = depth
    while (usable > 0 && templateLevels[usable] === null) usable -= 1

    const coarseLevel = templateLevels[usable]
    const coarse = sweep(
      searchLevels[usable],
      coarseLevel,
      COARSE_FLOOR,
      Math.max(1, Math.min(coarseLevel.width, coarseLevel.height) / 2),
    )
    positions += coarse.positions
    truncated = truncated || coarse.truncated

    // The coarse list is walked in batches, and the walk stops as soon as a batch produced a match.
    // This is what makes the common case cheap without making the hard case wrong: a distinctive icon
    // is found in the first batch of a few dozen candidates, while a screen whose signal is buried
    // under a screenful of repeated rows keeps going — bounded by the budget below — instead of
    // returning "not found" for something that is plainly there.
    let cursor = 0
    while (cursor < coarse.peaks.length && cursor < MAX_REFINED_CANDIDATES) {
      let peaks = coarse.peaks.slice(cursor, cursor + candidates)
      cursor += peaks.length
      for (let current = usable - 1; current >= 0; current -= 1) {
        const refined = []
        for (const peak of peaks) {
          const step = refine(searchLevels[current], templateLevels[current], peak, 2)
          positions += step.evaluated
          if (step.peak !== null) refined.push(step.peak)
        }
        peaks = suppress(
          refined,
          Math.max(1, Math.min(templateLevels[current].width, templateLevels[current].height) / 4),
          candidates,
        )
      }
      for (const peak of peaks) {
        const point = subPixel(search, native, peak)
        scored.push({
          x: point.x,
          y: point.y,
          pixel: { x: peak.x, y: peak.y },
          width: native.width,
          height: native.height,
          center: { x: Math.round(peak.x + native.width / 2), y: Math.round(peak.y + native.height / 2) },
          score: peak.score,
          difference: peak.difference,
          scale,
        })
      }
      if (peaks.some((peak) => peak.score >= minScore)) break
    }
  }

  // One object can be found at two neighbouring scales; when it is, the better score is the answer.
  const ordered = suppress(scored, Math.max(2, Math.min(template.width, template.height) / 4), Math.max(maxMatches, scored.length))
  const matches = ordered.filter((entry) => entry.score >= minScore).slice(0, maxMatches)

  // The best placement seen at all, kept even when it never reached the floor: "the best was 0.61"
  // is what turns a miss into a diagnosis, and once the candidate is dropped there is no way back.
  let best = null
  for (const entry of scored) {
    if (best === null || entry.score > best.score) best = entry
  }

  return {
    width: search.width,
    height: search.height,
    matches,
    best,
    faults,
    scales,
    levels,
    positions,
    truncated,
    elapsedMs: Date.now() - started,
  }
}
