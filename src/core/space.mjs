/**
 * Which coordinate space a number is in, and how to move a point between them.
 *
 * This module exists because of one measured fact about this machine, and one that is true of every
 * mixed-DPI Windows desktop:
 *
 *   A DPI-unaware process is shown a 1408x715 desktop and reports the pointer at (870,410). A
 *   per-monitor-aware process, on the same screen at the same moment, is shown 1760x894 and reports
 *   the same pointer at (1088,513).
 *
 * Both numbers are correct. They are answers to different questions, and the question is decided by
 * the DPI awareness of the process that asked — not by anything in the request. So a screenshot and
 * a click can each be in "pixels" and still disagree by a factor of 1.25, and nothing in either
 * number says which space it came from. That is the failure this module is built to make
 * impossible: not by fixing a scale factor, but by naming the space and converting explicitly.
 *
 * Four spaces exist, and every coordinate in this plugin belongs to exactly one of them:
 *
 *   image    Pixels of a captured PNG. Origin at the image's top-left corner. This is where OCR
 *            and a detector report, and it is what a caller looks at.
 *   physical The desktop in real device pixels: 1760x894 here. GetSystemMetrics reports this only
 *            to a DPI-aware process, and CopyFromScreen captures it only for one. It is the truth,
 *            and it is the space SendInput does NOT consume.
 *   logical  The desktop as a DPI-unaware process perceives it: physical divided by the per-monitor
 *            scale, 1408x715 here. Window rectangles and the foreground window come back in it.
 *   pointer  The space the coordinate handed to a click must be in. On this machine that is
 *            `logical` — the helper is unaware — and the whole point of measuring rather than
 *            assuming is that this must be established per machine, per helper, per launch.
 *
 * `image -> pointer` is therefore a scale and an origin, and nothing else:
 *
 *   pointerX = capture.originX + (imageX - capture.imageX) / capture.scaleX
 *
 * The scale is not 1 whenever the capture is bigger than the space the pointer lives in, which is
 * exactly the case here: an aware capture (1760 wide) into an unaware pointer space (1408 wide) is
 * a scale of 1.25. Reusing an image coordinate as a click coordinate lands 25% too far right and
 * down — the click is delivered, the application receives it, and it hits something else.
 *
 * The scales are derived only from measured sizes. {@link buildPixelSpace} takes the raw report of
 * an OS probe and produces the ratios; it is pure, so the arithmetic that decides where a click goes
 * can be tested against the values observed on a real machine rather than against itself.
 *
 * @module computer-use/core/space
 */

/** The spaces a coordinate can be in. @type {Readonly<Record<string, string>>} */
export const SPACES = Object.freeze({
  image: 'image',
  physical: 'physical',
  logical: 'logical',
  pointer: 'pointer',
})

/** Raised when a coordinate cannot be converted, with the reason attached. */
export class SpaceError extends Error {
  /**
   * @param {string} message - what is wrong and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'SpaceError'
  }
}

/**
 * A point, as this module reads and writes it.
 * @typedef {{x: number, y: number}} Point
 */

/**
 * A rectangle. `{x, y}` is the top-left corner, and width/height are positive.
 * @typedef {{x: number, y: number, width: number, height: number}} Rect
 */

/**
 * One rectangular region of the virtual desktop, described in both physical and logical pixels.
 *
 * The two sizes are what make the per-monitor scale measurable rather than assumed: a 1920-wide
 * monitor reported as 1536 wide to an unaware process is at 125%, whatever the DPI API says.
 *
 * @typedef {object} Region
 * @property {string} [device] - the device name, for example `\\.\DISPLAY1`.
 * @property {boolean} [primary] - whether this is the primary display.
 * @property {Rect} physical - the region in physical pixels, including its origin.
 * @property {Rect} logical - the same region as a DPI-unaware process is shown it.
 * @property {number|null} [dpi] - the monitor's effective DPI, when the OS reported one.
 */

/**
 * Everything the OS said, before any arithmetic.
 *
 * @typedef {object} SpaceFacts
 * @property {string} [awareness] - `unaware`, `system`, `per-monitor`, or `per-monitor-v2`.
 * @property {number} [awarenessCode] - the numeric awareness the thread reported.
 * @property {Rect} physical - the virtual desktop's bounds in physical pixels.
 * @property {Rect} logical - the virtual desktop's bounds as an unaware process sees them.
 * @property {number|null} [systemDpi] - the system DPI, 96 at 100%.
 * @property {number|null} [logicalDpi] - the DPI the logical space is drawn at; 96 when unaware.
 * @property {Region[]} [monitors] - the displays, when they were enumerated.
 */

/**
 * The object every conversion in this module works through.
 *
 * @typedef {object} PixelSpace
 * @property {Rect} physical - the virtual desktop in physical pixels.
 * @property {Rect} logical - the virtual desktop in logical pixels.
 * @property {number} physicalScaleX - physical pixels per logical pixel, horizontally.
 * @property {number} physicalScaleY - physical pixels per logical pixel, vertically.
 * @property {number} physicalDpi - the DPI the physical space is drawn at (120 here).
 * @property {number} logicalDpi - the DPI the logical space is drawn at (96 here).
 * @property {string} pointerSpace - which of {@link SPACES} a click coordinate must be in.
 * @property {string} awareness - the awareness the facts were measured under.
 * @property {Region[]} monitors - the displays, each with its own scale.
 * @property {boolean} mixedScale - true when the displays disagree, so one global scale is wrong.
 * @property {string[]} warnings - everything worth telling a caller, in plain language.
 */

/**
 * A capture and where its pixels sit, so that an image coordinate can become a click.
 *
 * @typedef {object} CoordinateSpace
 * @property {Rect} image - the PNG's own bounds: `{x:0, y:0, width, height}` at capture time.
 * @property {Rect} captured - the region of the *pointer* space that was captured.
 * @property {number} scaleX - pointer pixels per image pixel, horizontally.
 * @property {number} scaleY - pointer pixels per image pixel, vertically.
 * @property {string} pointerSpace - the space every converted point is in.
 * @property {string} awareness - the awareness the capture was taken under.
 * @property {boolean} verified - true when this came from a measurement, not from arithmetic.
 * @property {number|null} residualPx - the measurement's worst error, when it was measured.
 * @property {string[]} warnings - anything a caller should know before trusting a converted point.
 */

/** The DPI Windows uses as 100%, so that a scale factor is `dpi / 96`. */
export const BASE_DPI = 96

/**
 * Round a number to a fixed number of decimals, tolerating anything that is not one.
 * @param {unknown} value - the number.
 * @param {number} [places] - decimals to keep.
 * @returns {number} the rounded value, or 0.
 */
function round(value, places = 6) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  const factor = 10 ** places
  return Math.round(number * factor) / factor
}

/**
 * Coerce a rectangle, filling anything missing with zero.
 * @param {Partial<Rect>|null|undefined} rect - the rectangle.
 * @returns {Rect} a rectangle with numeric fields.
 */
function rect(rect) {
  return {
    x: round(rect?.x ?? 0),
    y: round(rect?.y ?? 0),
    width: Math.max(0, round(rect?.width ?? 0)),
    height: Math.max(0, round(rect?.height ?? 0)),
  }
}

/**
 * The largest sensible scale, as a guard against nonsense arithmetic.
 *
 * Windows supports up to 500% for a display, so 5 is the ceiling any real desktop reaches, and a
 * value above it means one of the two sizes was wrong rather than that the screen is enormous.
 */
export const MAX_SCALE = 8

/**
 * Derive the space model from what the operating system reported.
 *
 * The two scales are computed from measured sizes rather than from DPI values, because the sizes
 * are what the pixels actually are: `physical.width / logical.width` is the horizontal factor a
 * real image is bigger than a real click space, containing every effect — the monitor's own scale,
 * the desktop's virtualisation, and any rounding Windows applied along the way. The DPI numbers are
 * carried alongside so a caller can see when the two disagree, which is itself a diagnosis.
 *
 * A single global scale is only correct for a desktop whose displays all share one scale. When they
 * do not, the horizontal and vertical ratios are still the best available global answer, and
 * `mixedScale` is set with a warning, because a caller that needs exactness must then work
 * per-monitor via {@link imageToPointerRegion}.
 *
 * @param {SpaceFacts} facts - the raw OS report.
 * @returns {PixelSpace} the derived model.
 * @throws {SpaceError} when the facts are too incomplete to derive anything usable.
 */
export function buildPixelSpace(facts = {}) {
  const physical = rect(facts.physical)
  const logical = rect(facts.logical)
  const warnings = []

  if (physical.width <= 0 || physical.height <= 0) {
    throw new SpaceError('坐标空间缺少物理桌面尺寸：无法从空的事实里推出比例。')
  }
  if (logical.width <= 0 || logical.height <= 0) {
    // An aware process is its own logical space: suspecting otherwise would invent a scale factor
    // out of a missing measurement.
    logical.width = physical.width
    logical.height = physical.height
    logical.x = physical.x
    logical.y = physical.y
    warnings.push('没有拿到逻辑桌面尺寸，已按「与物理一致」处理：此进程是 DPI 感知的。')
  }

  const scaleX = physical.width / logical.width
  const scaleY = physical.height / logical.height

  if (scaleX > MAX_SCALE || scaleY > MAX_SCALE) {
    throw new SpaceError(
      `推出的缩放比不合理（x=${round(scaleX, 3)}, y=${round(scaleY, 3)}）：` +
        `物理 ${physical.width}x${physical.height} 与逻辑 ${logical.width}x${logical.height} 不可能是同一块桌面。`,
    )
  }

  const physicalDpi = Number.isFinite(facts.systemDpi) && facts.systemDpi > 0 ? facts.systemDpi : BASE_DPI * scaleX
  const logicalDpi = Number.isFinite(facts.logicalDpi) && facts.logicalDpi > 0 ? facts.logicalDpi : BASE_DPI
  const monitors = Array.isArray(facts.monitors) ? facts.monitors.map(describeRegion) : []
  const scales = new Set(monitors.filter((entry) => entry.scaleX > 0).map((entry) => entry.scaleX))
  const mixedScale = scales.size > 1
  if (mixedScale) {
    warnings.push(
      `多显示器缩放不一致（${[...scales].sort((a, b) => a - b).map((value) => `${round(value, 3)}x`).join(' / ')}）：` +
        '单一全局比例对这些屏幕只有一块是对的，跨屏坐标要用 imageToPointerRegion 按屏换算。',
    )
  }

  // A DPI-aware process is shown physical pixels, so its pointer space IS the physical space. An
  // unaware one is shown logical pixels and every Win32 call it makes answers in them. Deriving the
  // pointer space from the awareness rather than assuming it is the whole point: `unaware` is the
  // state every helper process here starts in, and it is not the state a caller would guess.
  const aware = typeof facts.awareness === 'string' && facts.awareness !== '' && facts.awareness !== 'unaware'
  const pointerSpace = aware ? SPACES.physical : SPACES.logical

  // The display's scale is a property of the display, not of the process looking at it: 120 DPI means the
  // panel draws 1.25 physical pixels per logical one whether or not this process can see it. It is
  // reported separately from `physicalScaleX` for exactly that reason -- physicalScaleX is the ratio
  // between two sizes this process measured, and for an aware process that ratio is 1 because it only
  // ever sees one space. Only an aware process can read the display's DPI at all, though: an unaware one
  // is told 96 by every API, so there it is null rather than a confident 1.
  const displayScale = aware ? round(physicalDpi / BASE_DPI, 4) : null

  if (!aware && !(round(scaleX, 4) === 1 && round(scaleY, 4) === 1)) {
    warnings.push(
      `捕获进程是 DPI 未感知的：截图最大只有 ${logical.width}x${logical.height}，` +
        `而屏幕实际是 ${physical.width}x${physical.height}（${round(scaleX, 3)}x）。` +
        '要拿到物理像素的截图（小字更清楚、检测更准），捕获时需要 DPI 感知。',
    )
  }

  return {
    physical,
    logical,
    physicalScaleX: round(scaleX),
    physicalScaleY: round(scaleY),
    physicalDpi: round(physicalDpi, 2),
    // Null for an aware process rather than 96: in that process there is no logical space to have a DPI,
    // and reporting 96 next to a physical DPI of 120 described a space that nothing was in. Callers that
    // need the display's ratio want `displayScale`; callers that need to know which space the pointer is
    // in want `pointerSpace`.
    logicalDpi: aware ? null : round(logicalDpi, 2),
    displayScale,
    pointerSpace,
    awareness: typeof facts.awareness === 'string' && facts.awareness !== '' ? facts.awareness : 'unknown',
    monitors,
    mixedScale,
    // A short, stable name for the desktop this model describes. It exists for one question: has the screen
    // changed since something was measured against it? A calibration is a measurement of a particular
    // desktop at a particular scale, and reusing it after the scale moves is worse than having none —
    // a stale mapping produces confident, wrong coordinates. See {@link sameDesktop}.
    desktopFingerprint: desktopFingerprint(physical, logical, scaleX, scaleY),
    warnings,
  }
}

/**
 * A stable identity for one desktop geometry.
 *
 * Built from the sizes and the scale rather than from the DPI alone: a display can be reconfigured so that
 * its DPI value stays the same while its pixel size changes, and it is the pixels that a coordinate is
 * measured in.
 *
 * @param {Rect} physical - the virtual desktop in physical pixels.
 * @param {Rect} logical - the same desktop in logical pixels.
 * @param {number} scaleX - physical pixels per logical pixel.
 * @param {number} scaleY - the same vertically.
 * @returns {string} the fingerprint.
 */
function desktopFingerprint(physical, logical, scaleX, scaleY) {
  return [
    `${physical.x},${physical.y},${physical.width}x${physical.height}`,
    `${logical.x},${logical.y},${logical.width}x${logical.height}`,
    `${round(scaleX, 4)}/${round(scaleY, 4)}`,
  ].join('|')
}

/**
 * Are two space models describing the same desktop at the same scale?
 *
 * The question a caller has to ask before reusing anything measured against a screen — a calibrated mapping,
 * a recorded coordinate, a cached window position. Comparing image sizes alone is not enough: a scale change
 * that happens alongside a resolution change can leave an image the same size while every coordinate in it
 * means something different.
 *
 * @param {PixelSpace|null|undefined} a - the space something was measured against.
 * @param {PixelSpace|null|undefined} b - the space now.
 * @returns {{same: boolean, changed: string[]}} the verdict and what moved.
 */
export function sameDesktop(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return { same: false, changed: ['one of the two spaces is missing'] }
  }
  const changed = []
  if (a.desktopFingerprint !== b.desktopFingerprint) {
    if (a.physical.width !== b.physical.width || a.physical.height !== b.physical.height) {
      changed.push(`physical ${a.physical.width}x${a.physical.height} -> ${b.physical.width}x${b.physical.height}`)
    }
    if (a.logical.width !== b.logical.width || a.logical.height !== b.logical.height) {
      changed.push(`logical ${a.logical.width}x${a.logical.height} -> ${b.logical.width}x${b.logical.height}`)
    }
    if (Math.abs(a.physicalScaleX - b.physicalScaleX) > 1e-6 || Math.abs(a.physicalScaleY - b.physicalScaleY) > 1e-6) {
      changed.push(`scale ${a.physicalScaleX}x${a.physicalScaleY} -> ${b.physicalScaleX}x${b.physicalScaleY}`)
    }
    if (changed.length === 0) changed.push('the desktop rectangle moved')
  }
  return { same: changed.length === 0, changed }
}

/**
 * Turn one region fact into a region with its own scale.
 * @param {Partial<Region>} region - the raw region.
 * @returns {Region & {scaleX: number, scaleY: number}} the region, with scales.
 */
function describeRegion(region) {
  const physical = rect(region?.physical)
  const logical = rect(region?.logical ?? region?.physical)
  const scaleX = logical.width > 0 ? physical.width / logical.width : 1
  const scaleY = logical.height > 0 ? physical.height / logical.height : 1
  return {
    device: typeof region?.device === 'string' ? region.device : null,
    primary: region?.primary === true,
    physical,
    logical,
    dpi: Number.isFinite(region?.dpi) ? round(region.dpi, 2) : null,
    scaleX: round(scaleX),
    scaleY: round(scaleY),
  }
}

/**
 * Parse the helper's monitor list into descriptors this model takes.
 *
 * The helper reports the rectangle `EnumDisplayMonitors` gave it, and which space that rectangle is in
 * depends on the helper's DPI awareness — so the conversion has to depend on it too:
 *
 * - an **aware** helper is shown physical pixels, so the rectangle *is* the monitor's physical rectangle.
 *   Multiplying it by `dpi/96` regardless turned this machine's 1920x1130 monitor into 2400x1413;
 * - an **unaware** helper is shown the scaled rectangle, and there the multiplication is what recovers
 *   the physical size.
 *
 * The monitor's own `logical` rectangle is, by definition, what an unaware process would be shown, so for
 * an aware helper it is derived from the display's own DPI. That derivation is checked rather than
 * assumed: here it lands on 1536x904, which is exactly what this monitor reported while the helper was
 * still unaware.
 *
 * @param {object} raw - from the helper's `space` action.
 * @returns {Array<object>} one `{ primary, logical, physical, dpi }` per display.
 */
export function monitorsFromReport(raw) {
  const aware = typeof raw?.awareness === 'string' && raw.awareness !== '' && raw.awareness !== 'unaware'
  const monitors = []
  for (const entry of raw?.monitors ?? []) {
    let parsed = entry
    if (typeof entry === 'string') {
      try {
        parsed = JSON.parse(entry)
      } catch {
        continue
      }
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const dpi = Number(parsed.dpi) > 0 ? Number(parsed.dpi) : null
    const displayScale = dpi === null ? null : dpi / BASE_DPI
    const seen = {
      x: parsed.logicalX ?? 0,
      y: parsed.logicalY ?? 0,
      width: parsed.logicalWidth ?? 0,
      height: parsed.logicalHeight ?? 0,
    }
    const physical = aware || displayScale === null || displayScale <= 0
      ? { ...seen }
      : {
          x: Math.round(seen.x * displayScale),
          y: Math.round(seen.y * displayScale),
          width: Math.round(seen.width * displayScale),
          height: Math.round(seen.height * displayScale),
        }
    const logical = aware && displayScale !== null && displayScale > 0
      ? {
          x: Math.round(physical.x / displayScale),
          y: Math.round(physical.y / displayScale),
          width: Math.round(physical.width / displayScale),
          height: Math.round(physical.height / displayScale),
        }
      : { ...seen }
    monitors.push({ primary: parsed.primary === true, logical, physical, dpi })
  }
  return monitors
}

/**
 * Describe one capture: the space its pixels are in, and how to get out of it.
 *
 * `captured` is given in the **pointer** space, because that is the space every Win32 call the
 * capture was made through answered in. A caller that captured a region at `x,y,w,h` gets exactly
 * the descriptor for it, and the image's own origin is always `(0,0)` — OCR reports in the image's
 * pixels, and mixing an image coordinate with a capture origin is the same class of mistake as
 * mixing a client coordinate with a screen coordinate. {@link imageToPointer} does the one addition
 * that is correct, and it does it once.
 *
 * @param {object} request - the capture.
 * @param {PixelSpace} request.space - the measured desktop model.
 * @param {number} request.imageWidth - the PNG's width in pixels.
 * @param {number} request.imageHeight - the PNG's height in pixels.
 * @param {Rect} request.captured - the region captured, in the pointer space.
 * @param {string} [request.capturedSpace] - which space `captured` is in, when it is not the pointer space.
 * @param {boolean} [request.verified] - whether a measurement confirmed the mapping.
 * @param {number|null} [request.residualPx] - the measurement's worst error in image pixels.
 * @returns {CoordinateSpace} the descriptor.
 * @throws {SpaceError} when the sizes cannot describe a capture.
 */
export function describeCapture(request = {}) {
  const space = request.space
  if (!space || typeof space !== 'object') throw new SpaceError('describeCapture 需要 space（来自 buildPixelSpace 的模型）。')
  const imageWidth = Math.round(Number(request.imageWidth))
  const imageHeight = Math.round(Number(request.imageHeight))
  if (!(imageWidth > 0) || !(imageHeight > 0)) {
    throw new SpaceError(`describeCapture 需要正的图片尺寸，收到 ${request.imageWidth}x${request.imageHeight}。`)
  }

  const captured = rect(request.captured)
  const warnings = []
  let scaleX = 1
  let scaleY = 1

  if (captured.width > 0 && captured.height > 0) {
    // Pointer pixels per image pixel. Both axes are computed and kept separate rather than averaged:
    // a capture that is not the region it claims to be shows up as a mismatch, and hiding it in an
    // average would turn a diagnosis into a small permanent error.
    scaleX = captured.width / imageWidth
    scaleY = captured.height / imageHeight
    if (Math.abs(scaleX - scaleY) / Math.max(scaleX, scaleY) > 0.01) {
      warnings.push(
        `捕获区域与图片尺寸的长宽比不一致（区域 ${captured.width}x${captured.height}，图片 ${imageWidth}x${imageHeight}）：` +
          '换算出的点会带方向性偏差，先确认截图没有被缩放或裁剪过。',
      )
    }
  } else {
    warnings.push('没有给出捕获区域，已按 1:1 处理：只有在截图与指针空间同尺度时这才是对的。')
  }

  return {
    image: { x: 0, y: 0, width: imageWidth, height: imageHeight },
    captured,
    capturedSpace: request.capturedSpace ?? space.pointerSpace,
    scaleX: round(scaleX),
    scaleY: round(scaleY),
    pointerSpace: space.pointerSpace,
    awareness: space.awareness,
    verified: request.verified === true,
    residualPx: Number.isFinite(request.residualPx) ? round(request.residualPx, 3) : null,
    warnings,
  }
}

/**
 * Convert a point from an image's pixels into the space a click must be given in.
 *
 * This is the function the whole module exists for. A wrong answer here is invisible at runtime: the
 * click is delivered, the application receives it, and it lands somewhere else — which is why the
 * arithmetic is this small and this tested.
 *
 * @param {CoordinateSpace} coordinateSpace - the capture descriptor.
 * @param {Point} point - a point in image pixels.
 * @returns {Point & {space: string}} the point in the pointer space, rounded to whole pixels.
 * @throws {SpaceError} when the descriptor is unusable.
 */
export function imageToPointer(coordinateSpace, point) {
  assertSpace(coordinateSpace)
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw new SpaceError(`imageToPointer 需要数字的 x 与 y，收到 ${JSON.stringify(point)}。`)
  }
  return {
    x: Math.round(coordinateSpace.captured.x + point.x / coordinateSpace.scaleX),
    y: Math.round(coordinateSpace.captured.y + point.y / coordinateSpace.scaleY),
    space: coordinateSpace.pointerSpace,
  }
}

/**
 * Convert a point in the pointer space back into image pixels.
 *
 * The exact inverse of {@link imageToPointer}, which is what lets a caller check a click: where the
 * pointer was told to go, drawn back onto the picture it was aimed at.
 *
 * @param {CoordinateSpace} coordinateSpace - the capture descriptor.
 * @param {Point} point - a point in the pointer space.
 * @returns {Point & {space: string}} the point in image pixels.
 * @throws {SpaceError} when the descriptor is unusable.
 */
export function pointerToImage(coordinateSpace, point) {
  assertSpace(coordinateSpace)
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw new SpaceError(`pointerToImage 需要数字的 x 与 y，收到 ${JSON.stringify(point)}。`)
  }
  return {
    x: Math.round((point.x - coordinateSpace.captured.x) * coordinateSpace.scaleX),
    y: Math.round((point.y - coordinateSpace.captured.y) * coordinateSpace.scaleY),
    space: SPACES.image,
  }
}

/**
 * Convert a rectangle from image pixels into the pointer space.
 * @param {CoordinateSpace} coordinateSpace - the capture descriptor.
 * @param {Rect} box - the rectangle in image pixels.
 * @returns {Rect & {space: string}} the rectangle in the pointer space.
 */
export function imageRectToPointer(coordinateSpace, box) {
  const topLeft = imageToPointer(coordinateSpace, { x: box.x, y: box.y })
  const bottomRight = imageToPointer(coordinateSpace, { x: box.x + box.width, y: box.y + box.height })
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: Math.max(0, bottomRight.x - topLeft.x),
    height: Math.max(0, bottomRight.y - topLeft.y),
    space: topLeft.space,
  }
}

/**
 * Convert a point between the physical and logical desktops.
 *
 * Needed on its own because a window rectangle comes from the logical desktop while a screenshot may
 * be physical, and comparing them without converting is how a correct window ends up looking wrong.
 *
 * @param {PixelSpace} space - the desktop model.
 * @param {Point} point - a point in `from`.
 * @param {'physical'|'logical'} from - the space the point is in.
 * @returns {Point & {space: string}} the point in the other space.
 * @throws {SpaceError} when the space is not one of the two.
 */
export function convertDesktopPoint(space, point, from) {
  if (!space || typeof space !== 'object') throw new SpaceError('convertDesktopPoint 需要 space。')
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw new SpaceError(`convertDesktopPoint 需要数字的 x 与 y，收到 ${JSON.stringify(point)}。`)
  }
  if (from === SPACES.physical) {
    return {
      x: Math.round(space.logical.x + (point.x - space.physical.x) / space.physicalScaleX),
      y: Math.round(space.logical.y + (point.y - space.physical.y) / space.physicalScaleY),
      space: SPACES.logical,
    }
  }
  if (from === SPACES.logical) {
    return {
      x: Math.round(space.physical.x + (point.x - space.logical.x) * space.physicalScaleX),
      y: Math.round(space.physical.y + (point.y - space.logical.y) * space.physicalScaleY),
      space: SPACES.physical,
    }
  }
  throw new SpaceError(`convertDesktopPoint 的 from 只能是 physical 或 logical，收到 ${JSON.stringify(from)}。`)
}

/**
 * Convert an image point using the scale of the monitor it falls on.
 *
 * On a desktop whose displays share one scale this is identical to {@link imageToPointer}. It
 * differs when they do not, and it is the only conversion that is correct then: a point 100 pixels
 * into a 200%-scaled monitor and a point 100 pixels into a 100%-scaled one are 50 and 100 logical
 * pixels from each monitor's own edge respectively.
 *
 * @param {CoordinateSpace} coordinateSpace - the capture descriptor.
 * @param {PixelSpace} space - the desktop model, for its monitor list.
 * @param {Point} point - a point in image pixels.
 * @returns {Point & {space: string, region: Region|null}} the point, and the monitor it used.
 * @throws {SpaceError} when the descriptor is unusable.
 */
export function imageToPointerRegion(coordinateSpace, space, point) {
  const flat = imageToPointer(coordinateSpace, point)
  const monitors = Array.isArray(space?.monitors) ? space.monitors : []
  if (monitors.length <= 1) return { ...flat, region: monitors[0] ?? null }

  for (const region of monitors) {
    // The test is made in the pointer space, because that is where the converted point lives; the
    // region's own logical rectangle is that same space.
    const inside =
      flat.x >= region.logical.x - 1 &&
      flat.x < region.logical.x + region.logical.width + 1 &&
      flat.y >= region.logical.y - 1 &&
      flat.y < region.logical.y + region.logical.height + 1
    if (!inside) continue
    return {
      x: Math.round(region.logical.x + (flat.x - region.logical.x) * (region.scaleX / coordinateSpace.scaleX)),
      y: Math.round(region.logical.y + (flat.y - region.logical.y) * (region.scaleY / coordinateSpace.scaleY)),
      space: coordinateSpace.pointerSpace,
      region,
    }
  }
  return { ...flat, region: null }
}

/**
 * Assert that a descriptor is usable, naming what is missing rather than failing later.
 * @param {CoordinateSpace} coordinateSpace - the descriptor.
 * @returns {void}
 * @throws {SpaceError} when a field a conversion needs is absent or zero.
 */
function assertSpace(coordinateSpace) {
  if (!coordinateSpace || typeof coordinateSpace !== 'object') {
    throw new SpaceError('需要一个坐标空间描述（来自 describeCapture）。')
  }
  if (!(coordinateSpace.scaleX > 0) || !(coordinateSpace.scaleY > 0)) {
    throw new SpaceError(
      `坐标空间的缩放比无效（scaleX=${coordinateSpace.scaleX}, scaleY=${coordinateSpace.scaleY}）：` +
        '没有比例就无法把图片上的点换算成可点击的点。',
    )
  }
  if (!coordinateSpace.captured || !Number.isFinite(coordinateSpace.captured.x)) {
    throw new SpaceError('坐标空间缺少 captured（捕获区域在点击空间中的位置）。')
  }
}

/**
 * Solve the affine mapping from measured correspondences, by least squares.
 *
 * This is the calibrated path, and the reason it exists is that arithmetic is not always enough. A
 * capture can be resampled (a virtual display, a capture card, a screen recorder's own scaler) in
 * ways no DPI API reports, and the only honest way to know where an image coordinate lands is to
 * move the pointer there and look at the picture. Each correspondence pairs a **pointer-space
 * point** with the **image pixel** where the pointer was seen.
 *
 * The model is `image = a * pointer + b`, solved independently per axis. Two correspondences are the
 * minimum for a line; a third turns the fit into a test, which is what `maxResidualPx` measures.
 *
 * @param {{pointer: Point, image: Point}[]} samples - at least two correspondences.
 * @returns {{scaleX: number, scaleY: number, offsetX: number, offsetY: number, maxResidualPx: number, samples: number, space: 'image'}}
 *   the mapping, as image = scale * pointer + offset.
 * @throws {SpaceError} when there are too few usable samples.
 */
export function fitImageFromPointer(samples) {
  const usable = (Array.isArray(samples) ? samples : []).filter(
    (entry) =>
      Number.isFinite(entry?.pointer?.x) &&
      Number.isFinite(entry?.pointer?.y) &&
      Number.isFinite(entry?.image?.x) &&
      Number.isFinite(entry?.image?.y),
  )
  if (usable.length < 2) {
    throw new SpaceError(`标定至少需要 2 组对应点，收到 ${usable.length} 组有效点。`)
  }

  // A line has to have a direction to be fitted: two points that share an x, or share a y, define no
  // slope on that axis at all. Saying so here is worth the branch, because the alternative is a least
  // squares with a zero denominator and a slope of Infinity, which then propagates into a click
  // coordinate and looks like a targeting fault rather than a calibration one.
  const spread = (pick) => Math.max(...usable.map((entry) => pick(entry.pointer))) - Math.min(...usable.map((entry) => pick(entry.pointer)))
  if (spread((point) => point.x) < 2) {
    throw new SpaceError('标定点在横轴上没有拉开距离（相差不到 2 像素）：无法解出横向比例。指针至少要测两个不同的 x。')
  }
  if (spread((point) => point.y) < 2) {
    throw new SpaceError('标定点在纵轴上没有拉开距离（相差不到 2 像素）：无法解出纵向比例。指针至少要测两个不同的 y。')
  }

  const fit = (pick) => {
    let sumN = 0
    let sumP = 0
    let sumPP = 0
    let sumNP = 0
    for (const entry of usable) {
      const n = pick(entry.image)
      const p = pick(entry.pointer)
      sumN += n
      sumP += p
      sumPP += p * p
      sumNP += n * p
    }
    const count = usable.length
    const denominator = count * sumPP - sumP * sumP
    // A degenerate set — every probe on one axis, so the pointer never moved vertically — has no
    // slope to find. Guessing 1 would hide the fact that the calibration did not happen.
    if (Math.abs(denominator) < 1e-9) {
      throw new SpaceError('标定点在某一轴上没有拉开距离：指针至少要在两个不同位置各测一次。')
    }
    const scale = (count * sumNP - sumP * sumN) / denominator
    const offset = (sumN - scale * sumP) / count
    return { scale, offset }
  }

  const horizontal = fit((point) => point.x)
  const vertical = fit((point) => point.y)

  let maxResidualPx = 0
  for (const entry of usable) {
    const predictedX = horizontal.scale * entry.pointer.x + horizontal.offset
    const predictedY = vertical.scale * entry.pointer.y + vertical.offset
    maxResidualPx = Math.max(
      maxResidualPx,
      Math.abs(predictedX - entry.image.x),
      Math.abs(predictedY - entry.image.y),
    )
  }

  return {
    scaleX: round(horizontal.scale),
    scaleY: round(vertical.scale),
    offsetX: round(horizontal.offset),
    offsetY: round(vertical.offset),
    maxResidualPx: round(maxResidualPx, 3),
    samples: usable.length,
    space: SPACES.image,
  }
}

/**
 * Turn a measured mapping into a capture descriptor.
 *
 * The fitted form is `image = scale * pointer + offset`, while a {@link CoordinateSpace} converts
 * the other way, so the fit is inverted here once and every later conversion stays in the tested
 * `imageToPointer` path rather than in a second implementation of the same arithmetic.
 *
 * @param {object} request - the fit and its context.
 * @param {object} request.mapping - the result of {@link fitImageFromPointer}.
 * @param {number} request.imageWidth - the PNG's width.
 * @param {number} request.imageHeight - its height.
 * @param {PixelSpace} request.space - the desktop model.
 * @returns {CoordinateSpace} the descriptor, marked `verified`.
 * @throws {SpaceError} when the fit has no usable slope.
 */
export function spaceFromMapping(request = {}) {
  const mapping = request.mapping
  if (!mapping || !(mapping.scaleX > 0) || !(mapping.scaleY > 0)) {
    throw new SpaceError(`标定结果不可用：scaleX=${mapping?.scaleX}, scaleY=${mapping?.scaleY}。`)
  }
  const space = request.space ?? null
  const imageWidth = Math.round(Number(request.imageWidth))
  const imageHeight = Math.round(Number(request.imageHeight))

  // image = s * pointer + o  =>  pointer = (image - o) / s
  const captured = {
    x: -mapping.offsetX / mapping.scaleX,
    y: -mapping.offsetY / mapping.scaleY,
    width: imageWidth / mapping.scaleX,
    height: imageHeight / mapping.scaleY,
  }

  const base = space
    ? describeCapture({ space, imageWidth, imageHeight, captured, verified: true, residualPx: mapping.maxResidualPx })
    : {
        image: { x: 0, y: 0, width: imageWidth, height: imageHeight },
        captured: rect(captured),
        capturedSpace: SPACES.pointer,
        scaleX: round(1 / mapping.scaleX),
        scaleY: round(1 / mapping.scaleY),
        pointerSpace: SPACES.pointer,
        awareness: 'unknown',
        verified: true,
        residualPx: Number.isFinite(mapping.maxResidualPx) ? round(mapping.maxResidualPx, 3) : null,
        warnings: [],
      }

  const warnings = [...base.warnings]
  if (Number.isFinite(mapping.maxResidualPx) && mapping.maxResidualPx > 3) {
    warnings.push(
      `标定残差 ${round(mapping.maxResidualPx, 2)} px 偏大：映射不是线性的，或者标定期间画面在变。` +
        '换算出的点击坐标可信度下降，先确认桌面静止再重标。',
    )
  }
  if (base.verified === true && Number.isFinite(base.residualPx)) {
    warnings.push(`映射来自实测：${mapping.samples} 组对应点，最大残差 ${base.residualPx} px。`)
  }
  return { ...base, warnings }
}

/**
 * The points to probe when calibrating, laid out inside a rectangle.
 *
 * Four corners and the centre, and the count is not decorative — it is the minimum that makes the fit
 * well posed. Two points that share a y coordinate define a horizontal line: they say a great deal about
 * the horizontal mapping and **nothing at all** about the vertical one, and an earlier two-probe layout
 * using two top corners failed exactly that way, with a least-squares denominator of zero. Four corners
 * give each axis two distinct values, so both slopes are determined, and the centre is then a fifth
 * correspondence the fit was not built from — which is what turns the residual into a real test rather
 * than a restatement.
 *
 * The inset has to account for the pointer's own bitmap: the cursor is drawn from its tip, so a tip 20
 * pixels from the right edge has half its sprite off the screen, and the clipped sprite's centroid is
 * not the point that was aimed at. `cursorWidth` and `cursorHeight` are therefore added to the inset.
 *
 * @param {Rect} area - the region to probe within, in pointer-space pixels.
 * @param {number} [inset] - how far inside the edges to stay, before the cursor's own size.
 * @param {number} [cursorWidth] - the cursor bitmap's width.
 * @param {number} [cursorHeight] - its height.
 * @returns {{x: number, y: number}[]} the probe points: the four corners, then the centre.
 */
export function probePoints(area, inset = 24, cursorWidth = 0, cursorHeight = 0) {
  const box = {
    x: area.x,
    y: area.y,
    width: Math.max(1, area.width),
    height: Math.max(1, area.height),
  }
  // A quarter of the shorter side is the ceiling, so the four corners stay distinct on a small region
  // rather than collapsing onto each other.
  const ceiling = Math.max(0, Math.min(box.width, box.height) / 4)
  const padX = Math.min(inset + Math.max(0, cursorWidth), Math.max(0, box.width / 3), Math.max(10, ceiling))
  const padY = Math.min(inset + Math.max(0, cursorHeight), Math.max(0, box.height / 3), Math.max(10, ceiling))
  const left = Math.round(box.x + padX)
  const right = Math.round(box.x + box.width - padX)
  const top = Math.round(box.y + padY)
  const bottom = Math.round(box.y + box.height - padY)
  const middleX = Math.round((left + right) / 2)
  const middleY = Math.round((top + bottom) / 2)
  if (left === right || top === bottom) {
    // Too small to probe at all: the centre alone is still a correspondence, and a caller that gets one
    // point is told the scale is assumed rather than measured.
    return [{ x: middleX, y: middleY }]
  }
  return [
    { x: left, y: top },
    { x: right, y: bottom },
    { x: right, y: top },
    { x: left, y: bottom },
    { x: middleX, y: middleY },
  ]
}
