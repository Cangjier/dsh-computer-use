/**
 * The notification area, driven the way a person drives it: look at it, point at it, click it, and
 * read what it says back off the pixels.
 *
 * ## Why this is not an accessibility query
 *
 * Windows exposes the tray through UI Automation, and on the machine this was written against that
 * path is empty: no tray icon is pinned to the bar, the icons live in the overflow flyout, the flyout
 * is not a window until the chevron is clicked, and the notification area reports **zero** UIA
 * children. So the icons are found the way a person finds them — segment the picture into drawn
 * shapes, hover one, read the tooltip — and the menu is read the same way, by diffing the screen
 * before and after the right-click and reading the new region with OCR.
 *
 * ## The two things that are not vision, and why
 *
 * **Where the tray is** and **whether a menu is open** come from the shell's own windows: the class
 * names `Shell_TrayWnd`, `TrayNotifyWnd`, `NotifyIconOverflowWindow`, and `#32768` for a Win32 popup.
 * Those are geometry, not identity — they say where to look, never which icon is which or what a menu
 * item says. Finding the taskbar by segmenting the bottom of the screen instead would be a second,
 * weaker guess at a fact the shell states exactly, and its failure mode is a click at a random place
 * on the screen edge.
 *
 * ## The coordinate rule
 *
 * Every call here pins the helper's DPI awareness to `permonitorv2`, so one space covers everything:
 * captured pixels, `SetCursorPos`, and the shell's window rectangles. That is not cosmetic. Measured
 * on this machine (2560x1600 physical at 200% scaling), an **unaware** helper reports a 1280x800
 * screen, copies physical pixels from (0,0) regardless, and moves the pointer in logical coordinates
 * — so a screenshot and a click disagree by a factor of two with nothing in either number saying so.
 * Pinning the awareness is what makes "the icon at (2106,1486) in the picture" the same point the
 * pointer is sent to. {@link trayLayout} reports `physical: false` when the pin was refused, because
 * then every number here means something else.
 *
 * ## Every claim is a measurement
 *
 * A menu is not assumed to have opened: the screen is captured before and after the right-click and
 * the difference is what says a menu appeared, where it is, and how big. A tooltip is not assumed
 * either — the same before/after diff around the pointer is what proves one showed up, and the region
 * that changed is what gets recognised. When neither changed, the answer is "nothing appeared", which
 * is a fact about this moment rather than a silent success.
 *
 * @module computer-use/core/tray
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { desktop, screenshot, windows as listWindows } from './automation.mjs'
import { differenceClusters } from './calibrate.mjs'
import { PLUGIN_ROOT } from './home.mjs'
import { normaliseText, recogniseImage } from './ocr.mjs'
import { changedBounds, crop, difference, readPngFile, writePngFile } from './png.mjs'
import { LOCAL_DELTA, growRegions, luma } from './vision.mjs'

/**
 * The one coordinate space every tray call runs in.
 *
 * Named as a constant rather than written at each call site because it is a decision, not a default:
 * the tray lives at the edge of the screen where the difference between the physical and the scaled
 * desktop is a whole taskbar's worth of pixels.
 */
export const TRAY_DPI = 'permonitorv2'

/** The awareness names that mean "this process sees physical pixels". */
export const PER_MONITOR_AWARENESS = Object.freeze(['per-monitor', 'per-monitor-v2'])

/** Default scratch directory for the captures these actions take and keep as evidence. */
export const TRAY_SCRATCH_DIR = join(PLUGIN_ROOT, 'tmp', 'tray')

/** Default settle times, all measured on this machine rather than guessed. */
export const TRAY_TIMINGS = Object.freeze({
  /** After clicking the chevron: the flyout animates in. */
  revealMs: 500,
  /** After moving onto an icon: Windows' own tooltip delay plus its fade. */
  tooltipMs: 700,
  /** After the right-click: a menu is built and painted. */
  menuMs: 450,
  /** After parking the pointer: how long a tooltip from the previous hover takes to go away. */
  fadeMs: 450,
  /** After choosing an item: the menu closes and the command starts. Electron's own menu needs the
   * longer end of this, because choosing an item also activates the application window underneath. */
  chooseMs: 600,
  /** After Escape: the menu is torn down. */
  escapeMs: 200,
  /** Between two captures of the same region, so nothing is caught mid-paint. */
  settleMs: 60,
})

/** Raised when the tray cannot be reached, with what was tried and what would fix it. */
export class TrayError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'TrayError'
  }
}

/** Pause, so a capture is not taken while the shell is still painting. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------------------------
// Pure geometry. No desktop, no files: these are the parts a test can pin down.
// ---------------------------------------------------------------------------------------------

/**
 * Is this DPI awareness one in which the helper sees physical pixels?
 * @param {unknown} awareness - the helper's own name for its awareness.
 * @returns {boolean} true for `per-monitor` and `per-monitor-v2`.
 */
export function isPerMonitorAwareness(awareness) {
  return typeof awareness === 'string' && PER_MONITOR_AWARENESS.includes(awareness)
}

/**
 * A rectangle, or null. Accepts the shell report's object form and rejects the degenerate ones.
 *
 * A zero-area rectangle is treated as "no rectangle" rather than as a position at the origin: the
 * tray's pinned-icons toolbar genuinely measures 0x0 when nothing is pinned, and reading that as a
 * position would put an icon at the top-left of the screen.
 *
 * @param {unknown} value - `{x,y,width,height}` or null.
 * @returns {{x: number, y: number, width: number, height: number}|null} the rectangle.
 */
export function normaliseRect(value) {
  if (value === null || typeof value !== 'object') return null
  const x = Number(value.x)
  const y = Number(value.y)
  const width = Number(value.width)
  const height = Number(value.height)
  if (![x, y, width, height].every((number) => Number.isFinite(number))) return null
  if (width <= 0 || height <= 0) return null
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
}

/**
 * The area of a rectangle, or zero for none.
 * @param {{width: number, height: number}|null} rect - the rectangle.
 * @returns {number} its area in square pixels.
 */
export function rectArea(rect) {
  return rect === null || rect === undefined ? 0 : rect.width * rect.height
}

/**
 * Grow a rectangle on every side.
 * @param {{x: number, y: number, width: number, height: number}} rect - the rectangle.
 * @param {number|{x: number, y: number}} by - pixels to add, or separate x/y amounts.
 * @returns {{x: number, y: number, width: number, height: number}} the grown rectangle.
 */
export function expandRect(rect, by) {
  const amount = typeof by === 'number' ? { x: by, y: by } : { x: by?.x ?? 0, y: by?.y ?? 0 }
  return {
    x: rect.x - amount.x,
    y: rect.y - amount.y,
    width: rect.width + amount.x * 2,
    height: rect.height + amount.y * 2,
  }
}

/**
 * Keep a rectangle inside the screen.
 *
 * Needed because a probe around a tray icon runs off the edge by construction: the tray IS the edge,
 * and a capture whose rectangle leaves the desktop either fails or comes back padded with black.
 *
 * @param {{x: number, y: number, width: number, height: number}} rect - the rectangle.
 * @param {{width: number, height: number}} screen - the desktop size.
 * @returns {{x: number, y: number, width: number, height: number}} the clipped rectangle.
 */
export function clampRect(rect, screen) {
  const left = Math.round(rect.x)
  const top = Math.round(rect.y)
  const right = Math.round(rect.x + rect.width)
  const bottom = Math.round(rect.y + rect.height)
  // The width follows from the clipped edges rather than being carried over: a probe whose rectangle
  // starts off-screen keeps the part that is on it. Clamping only the origin would stretch the
  // rectangle by however much was cut off — and for a capture that means copying pixels that were
  // never part of the intended region.
  const x = Math.max(0, Math.min(left, Math.max(0, screen.width - 1)))
  const y = Math.max(0, Math.min(top, Math.max(0, screen.height - 1)))
  const width = Math.max(1, Math.min(right, screen.width) - x)
  const height = Math.max(1, Math.min(bottom, screen.height) - y)
  return { x, y, width, height }
}

/**
 * The smallest rectangle containing all of the given ones.
 * @param {({x: number, y: number, width: number, height: number}|null)[]} rects - the rectangles.
 * @returns {{x: number, y: number, width: number, height: number}|null} the union, or null when there is none.
 */
export function unionRects(rects) {
  const list = (Array.isArray(rects) ? rects : []).map(normaliseRect).filter((rect) => rect !== null)
  if (list.length === 0) return null
  const left = Math.min(...list.map((rect) => rect.x))
  const top = Math.min(...list.map((rect) => rect.y))
  const right = Math.max(...list.map((rect) => rect.x + rect.width))
  const bottom = Math.max(...list.map((rect) => rect.y + rect.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/**
 * The centre of a rectangle, rounded.
 * @param {{x: number, y: number, width: number, height: number}} rect - the rectangle.
 * @returns {{x: number, y: number}} its centre.
 */
export function rectCentre(rect) {
  return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
}

/**
 * Do two rectangles overlap once both are grown by a gap?
 * @param {{x: number, y: number, width: number, height: number}} a - the first.
 * @param {{x: number, y: number, width: number, height: number}} b - the second.
 * @param {number} gap - how far apart they may be and still count as neighbours.
 * @returns {boolean} true when they touch.
 */
export function rectsWithin(a, b, gap) {
  return (
    a.x - gap < b.x + b.width
    && b.x - gap < a.x + a.width
    && a.y - gap < b.y + b.height
    && b.y - gap < a.y + a.height
  )
}

/**
 * The window entry for one child of the notification area, or null.
 * @param {unknown} value - a raw child entry from the shell report.
 * @returns {{handle: number, class: string, visible: boolean, rect: object|null}|null} the entry.
 */
function childEntry(value) {
  if (value === null || typeof value !== 'object') return null
  return {
    handle: Number(value.handle ?? 0),
    class: typeof value.class === 'string' ? value.class : '',
    visible: value.visible === true,
    rect: normaliseRect(value.rect),
  }
}

/**
 * The chevron that unfolds the hidden icons.
 *
 * It is the notification area's own `Button` child. Matched by class rather than by position because
 * position is not stable across themes and layouts, and matched as an exact class because the bar also
 * carries `TrayButton` (the notification centre) — a substring test would pick the wrong one. When
 * several plain buttons exist, the leftmost wins, which is where the chevron sits.
 *
 * @param {object[]} children - the notification area's children.
 * @returns {{handle: number, class: string, visible: boolean, rect: object|null}|null} the chevron, or null.
 */
export function pickChevron(children) {
  const buttons = (Array.isArray(children) ? children : [])
    .map(childEntry)
    .filter((child) => child !== null && child.class === 'Button' && child.rect !== null)
  if (buttons.length === 0) return null
  return buttons.sort((left, right) => left.rect.x - right.rect.x)[0]
}

/**
 * The child of the notification area with a given class.
 * @param {object[]} children - the children.
 * @param {string} className - the window class to find.
 * @returns {{handle: number, class: string, visible: boolean, rect: object|null}|null} the child, or null.
 */
export function pickChild(children, className) {
  const found = (Array.isArray(children) ? children : [])
    .map(childEntry)
    .find((child) => child !== null && child.class === className && child.rect !== null)
  return found ?? null
}

/**
 * Turn the helper's `shell` report into the layout every action here works from.
 *
 * The report is taken apart rather than trusted: each window is normalised, the chevron and the
 * pinned-icons toolbar are identified by class, and the two facts a caller must not have to derive
 * again — whether the icons are hidden behind the chevron, and whether the helper actually got into
 * physical pixels — are stated outright.
 *
 * @param {object} report - the parsed result of `desktop.ps1 -Action shell`.
 * @returns {object} the layout, with `warnings` for anything that does not add up.
 */
export function trayLayout(report = {}) {
  const warnings = []
  const awareness = typeof report.awareness === 'string' ? report.awareness : null
  const physical = isPerMonitorAwareness(awareness)
  if (!physical) {
    warnings.push(
      `桌面助手没能进入 per-monitor 空间（awareness=${JSON.stringify(awareness)}, applied=${JSON.stringify(report.applied ?? null)}）：`
        + '此时它复制的像素是物理像素，而它报告的窗口矩形是缩放后的逻辑坐标，两者相差显示缩放倍数，本动作不能安全地把图片坐标当点击坐标用。',
    )
  }

  const raw = (value) => {
    if (value === null || typeof value !== 'object') return null
    return {
      handle: Number(value.handle ?? 0),
      class: typeof value.class === 'string' ? value.class : '',
      visible: value.visible === true,
      pid: Number(value.pid ?? 0),
      rect: normaliseRect(value.rect),
    }
  }

  const taskbar = raw(report.taskbar)
  const notifyArea = raw(report.notifyArea)
  const overflow = raw(report.overflow)
  const popup = raw(report.popup)
  const children = (Array.isArray(report.notifyAreaChildren) ? report.notifyAreaChildren : [])
    .map(childEntry)
    .filter((child) => child !== null)
  const overflowChildren = (Array.isArray(report.overflowChildren) ? report.overflowChildren : [])
    .map(childEntry)
    .filter((child) => child !== null)

  const chevronChild = pickChevron(children)
  const pinned = pickChild(children, 'ToolbarWindow32')
  const pager = pickChild(children, 'SysPager')

  if (taskbar === null) warnings.push('找不到任务栏窗口（Shell_TrayWnd）：这台机器上可能没有经典的任务栏，或者 shell 没有在跑。')
  if (taskbar !== null && taskbar.visible !== true) warnings.push('任务栏窗口存在但不可见。')
  if (notifyArea === null) warnings.push('找不到通知区域（TrayNotifyWnd）。')
  if (chevronChild === null) warnings.push('通知区域里没有 Button 子窗口，因此没有可点的「展开隐藏图标」按钮；隐藏图标无法被展开。')

  const screen = normaliseRect({
    x: 0,
    y: 0,
    width: report.screen?.width ?? report.virtual?.width,
    height: report.screen?.height ?? report.virtual?.height,
  })
  if (screen === null) warnings.push('这个报告里没有屏幕尺寸，任何捕获区域的裁剪都无法进行。')

  return {
    ok: report.ok === true,
    physical,
    awareness,
    requested: report.requested ?? null,
    applied: report.applied ?? null,
    screen,
    virtual: normaliseRect({
      x: report.virtual?.x ?? 0,
      y: report.virtual?.y ?? 0,
      width: report.virtual?.width,
      height: report.virtual?.height,
    }),
    autoHide: report.autoHide === 1,
    alwaysOnTop: report.alwaysOnTop === true,
    taskbar,
    notifyArea,
    children,
    overflowChildren,
    chevron: chevronChild === null ? null : { handle: chevronChild.handle, rect: chevronChild.rect, point: rectCentre(chevronChild.rect) },
    pinned,
    pager,
    /** The flyout holding the hidden icons, and whether it is open right now. */
    overflow: overflow === null ? null : { ...overflow, open: overflow.visible === true },
    overflowOpen: overflow !== null && overflow.visible === true,
    /** The Win32 popup menu that is open, if any. Its class is `#32768`, which is an atom, not a name. */
    popup: popup === null ? null : { ...popup, open: popup.visible === true },
    warnings,
  }
}

/**
 * Where the pinned, always-visible tray icons are.
 *
 * The notification area also contains the clock, the IME indicator and the notification-centre
 * button; segmenting the whole strip would treat the clock digits as icons and hover them. The parts
 * that hold icons are the pager, the pinned-icons toolbar and the chevron, so those are what this
 * returns — and the whole strip only when none of them has an area.
 *
 * @param {object} layout - from {@link trayLayout}.
 * @returns {object|null} the region in pointer-space pixels.
 */
export function visibleIconRegion(layout) {
  const parts = [layout?.pager?.rect, layout?.pinned?.rect, layout?.chevron?.rect].filter(Boolean)
  const union = unionRects(parts)
  if (union !== null) return union
  return layout?.notifyArea?.rect ?? null
}

/**
 * Where the hidden-icons flyout is, or will be.
 *
 * The overflow window keeps its rectangle even while it is hidden, so the region is known before the
 * chevron is clicked — which is what allows a before/after capture of exactly the right place. When it
 * has never been shown there is no rectangle to use, and the fallback is the strip above the
 * notification area, which is where every version of this flyout appears.
 *
 * @param {object} layout - from {@link trayLayout}.
 * @returns {object|null} the region in pointer-space pixels.
 */
export function flyoutRegion(layout) {
  const rect = layout?.overflow?.rect
  if (normaliseRect(rect) !== null) return rect
  const area = layout?.notifyArea?.rect
  if (area === null || area === undefined) return null
  return { x: Math.max(0, area.x - 80), y: Math.max(0, area.y - 420), width: area.width + 80, height: 420 }
}

/**
 * The drawn shapes in a tray capture: connected components that are not the backdrop.
 *
 * This walks the pixels with the same local-similarity grower the rest of the plugin uses, then
 * describes each component by its **bounding box** rather than by the largest rectangle inscribed in
 * it. That difference is the whole reason this function exists. `segmentImage` reports inscribed
 * rectangles because its subject is panels, panels, and the surfaces between them — a rectangle
 * inscribed in a solid area is a good description of a panel. A tray icon is the opposite kind of
 * shape: thin strokes, an outline, a little coloured art. Measured on this machine's hidden-icons
 * flyout (136x136, four icons), the inscribed-rectangle pass produced **five** candidate rectangles
 * for the whole picture and discarded four of them as slivers, while the bounding boxes of the same
 * regions describe all four icons exactly. So the walk is reused and the rectangle search is not.
 *
 * Three things are dropped, each for a measured reason:
 *
 *   - the largest component, which is the bar or the flyout's own background;
 *   - any component the same colour as that background, because those are the holes inside an icon
 *     (the white cross of a shield, the gap in a glyph) rather than things to point at;
 *   - anything wider or taller than half the picture, which catches a second backdrop such as the
 *     hairline rule that separates two rows of icons.
 *
 * @param {{width: number, height: number, data: Buffer}} image - the decoded capture.
 * @param {object} [options] - tuning.
 * @param {number} [options.delta] - local colour tolerance. Default {@link LOCAL_DELTA}.
 * @param {number} [options.minPixels] - smallest component worth reporting. Default 12.
 * @param {number} [options.backdropTolerance] - how close to the backdrop still counts as it. Default 8.
 * @param {number} [options.maxSide] - largest side a blob may have. Default half the picture.
 * @returns {{blobs: object[], backdrop: object|null, stats: object}} the blobs, the backdrop, and the walk's own statistics.
 */
export function trayBlobs(image, options = {}) {
  const grown = growRegions(image, {
    delta: options.delta ?? LOCAL_DELTA,
    minPixels: options.minPixels ?? 12,
  })
  const regions = [...grown.regions].sort((left, right) => right.count - left.count)
  if (regions.length === 0) return { blobs: [], backdrop: null, stats: grown.stats }

  const backdrop = regions[0]
  const asColour = (mean) => [0, 1, 2].map((index) => Math.round(Number(mean?.[index] ?? 0)))
  const tolerance = options.backdropTolerance ?? 8
  const resemblesBackdrop = (mean) => {
    const colour = asColour(mean)
    return colour.every((value, index) => Math.abs(value - asColour(backdrop.mean)[index]) <= tolerance)
  }
  const maxSide = options.maxSide ?? Math.max(12, Math.round(Math.min(image.width, image.height) * 0.5))

  const blobs = []
  for (const region of regions) {
    if (region === backdrop) continue
    const box = region.bounds
    if (box.width < 1 || box.height < 1) continue
    if (box.width > maxSide || box.height > maxSide) continue
    if (resemblesBackdrop(region.mean)) continue
    const colour = asColour(region.mean)
    blobs.push({
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
      pixels: region.count,
      colour,
      luma: Math.round(luma(colour[0], colour[1], colour[2])),
    })
  }

  return {
    blobs,
    backdrop: { pixels: backdrop.count, colour: asColour(backdrop.mean), box: backdrop.bounds },
    stats: grown.stats,
  }
}

/**
 * Group boxes into icon-sized candidates.
 *
 * One icon is usually several components — an outer ring, a highlight, a shadow, each stroke of a
 * glyph — because a region walk cannot cross a colour jump. So the candidates are the *clusters*: a
 * candidate is any set of boxes closer together than a gap. The gap is small on purpose, in pixels
 * rather than in cell widths, because the space between two icon cells is wide (68 pixels on this
 * machine) while the pieces of one glyph are nearly touching.
 *
 * @param {{box: object}[]} items - boxes, or anything carrying one.
 * @param {object} [options] - tuning.
 * @param {number} [options.minSide] - smallest candidate side. Default 4.
 * @param {number} [options.maxSide] - largest, for a caller that knows the cell size.
 * @param {number} [options.mergeGap] - pixels two boxes may be apart and still merge. Default 8.
 * @param {object} [options.region] - the searched region, used to discard a box that covers it.
 * @param {number} [options.coveredRatio] - area above which a box counts as backdrop. Default 0.6.
 * @returns {{id: number, box: object, centre: {x: number, y: number}, members: number, pixels: number}[]} the candidates, in reading order.
 */
export function clusterIconBoxes(items, options = {}) {
  const minSide = options.minSide ?? 4
  const maxSide = options.maxSide ?? null
  const mergeGap = options.mergeGap ?? 8
  const coveredRatio = options.coveredRatio ?? 0.6
  const regionArea = rectArea(normaliseRect(options.region))

  const kept = []
  for (const item of Array.isArray(items) ? items : []) {
    const box = normaliseRect(item?.box)
    if (box === null) continue
    if (box.width < minSide || box.height < minSide) continue
    if (maxSide !== null && (box.width > maxSide || box.height > maxSide)) continue
    if (regionArea > 0 && rectArea(box) >= regionArea * coveredRatio) continue
    kept.push({ box, pixels: Number(item.pixels ?? 0) })
  }

  // Greedy single-link clustering. Quadratic in the number of boxes, which the caller bounds.
  const groups = []
  for (const item of kept) {
    const touching = groups.filter((group) => group.boxes.some((box) => rectsWithin(box, item.box, mergeGap)))
    if (touching.length === 0) {
      groups.push({ boxes: [item.box], pixels: item.pixels })
      continue
    }
    const [first, ...rest] = touching
    first.boxes.push(item.box)
    first.pixels += item.pixels
    for (const other of rest) {
      first.boxes.push(...other.boxes)
      first.pixels += other.pixels
      groups.splice(groups.indexOf(other), 1)
    }
  }

  return groups
    .map((group) => ({ box: unionRects(group.boxes), members: group.boxes.length, pixels: group.pixels }))
    .filter((group) => group.box !== null)
    .sort((left, right) => left.box.y - right.box.y || left.box.x - right.box.x)
    .map((group, index) => ({
      id: index,
      box: group.box,
      centre: rectCentre(group.box),
      members: group.members,
      pixels: group.pixels,
    }))
}

/**
 * A copy of a difference field with one rectangle flattened to zero.
 *
 * This is how a change is told apart from a distraction. Hovering an icon changes two things: the
 * tooltip appears *and* the icon under the pointer lights up. Right-clicking does the same, and a
 * right-click also presses the button. Masking the icon's own cell leaves only the thing that
 * appeared somewhere else — which is the tooltip, or the menu.
 *
 * @param {{width: number, height: number, values: Uint8Array|number[]}} field - the field.
 * @param {{x: number, y: number, width: number, height: number}|null} box - the rectangle to zero.
 * @returns {object} a new field.
 */
export function maskRect(field, box) {
  if (box === null || box === undefined) return field
  const values = Uint8Array.from(field.values)
  const left = Math.max(0, Math.floor(box.x))
  const top = Math.max(0, Math.floor(box.y))
  const right = Math.min(field.width, Math.ceil(box.x + box.width))
  const bottom = Math.min(field.height, Math.ceil(box.y + box.height))
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) values[y * field.width + x] = 0
  }
  return { ...field, values }
}

/**
 * The one region that appeared, out of everything that changed.
 *
 * Connected components are not enough on their own. A menu painted over a similar background changes
 * only its glyphs, so its items arrive as several small clusters with gaps between them; a menu over a
 * contrasting background changes as one solid block. Both are the same menu, so nearby clusters are
 * merged and the heaviest group wins. Distractions — a clock digit ticking, a caret blinking — are
 * small, far away, and lose.
 *
 * @param {{width: number, height: number, values: Uint8Array|number[]}} field - a difference field.
 * @param {object} [options] - tuning.
 * @param {number} [options.threshold] - smallest per-pixel change that counts. Default 16.
 * @param {number} [options.mergeGap] - pixels two clusters may be apart and still merge. Default 24.
 * @param {number} [options.minPixels] - clusters smaller than this are noise. Default 12.
 * @returns {{box: object, pixels: number, weight: number, clusters: number, sources: object[]}|null} the region, or null when nothing appeared.
 */
export function pickChange(field, options = {}) {
  const threshold = options.threshold ?? 16
  const mergeGap = options.mergeGap ?? 24
  const minPixels = options.minPixels ?? 12

  const clusters = differenceClusters(field, threshold).filter((cluster) => cluster.pixels >= minPixels)
  if (clusters.length === 0) return null

  const groups = []
  for (const cluster of clusters) {
    const touching = groups.filter((group) => group.clusters.some((other) => rectsWithin(other.box, cluster.box, mergeGap)))
    if (touching.length === 0) {
      groups.push({ clusters: [cluster] })
      continue
    }
    const [first, ...rest] = touching
    first.clusters.push(cluster)
    for (const other of rest) {
      first.clusters.push(...other.clusters)
      groups.splice(groups.indexOf(other), 1)
    }
  }

  const scored = groups
    .map((group) => ({
      box: unionRects(group.clusters.map((cluster) => cluster.box)),
      pixels: group.clusters.reduce((sum, cluster) => sum + cluster.pixels, 0),
      weight: group.clusters.reduce((sum, cluster) => sum + cluster.weight, 0),
      clusters: group.clusters.length,
      sources: group.clusters.map((cluster) => cluster.box),
    }))
    .filter((group) => group.box !== null)
    .sort((left, right) => right.weight - left.weight)

  return scored[0] ?? null
}

/**
 * The screen rectangle a difference field's coordinates refer to.
 *
 * A capture's own report is authoritative: the helper says which rectangle it copied, and the image
 * that came back has its own size. When those disagree the capture was resampled, and every
 * coordinate derived from the picture is then wrong by that factor — so the disagreement is returned
 * as a warning rather than quietly absorbed.
 *
 * @param {{x: number, y: number, width: number, height: number}} shot - the capture result.
 * @param {{width: number, height: number}} image - the decoded image.
 * @returns {{region: object, warning: string|null}} the region the image covers, and any warning.
 */
export function captureRegion(shot, image) {
  const region = normaliseRect({ x: shot.x, y: shot.y, width: image.width, height: image.height })
  if (region === null) throw new TrayError(`截图 ${shot.path} 没有可用的尺寸，无法把图片坐标换算成屏幕坐标。`)
  if (Number(shot.width) !== image.width || Number(shot.height) !== image.height) {
    return {
      region,
      warning:
        `捕获被缩放：请求的是 ${shot.width}x${shot.height}，图片是 ${image.width}x${image.height}。`
        + '图片坐标与屏幕坐标不再一一对应，任何来自这张图的点都不能直接点击。',
    }
  }
  return { region, warning: null }
}

// ---------------------------------------------------------------------------------------------
// Desktop-facing steps.
// ---------------------------------------------------------------------------------------------

/**
 * Read the tray's geometry from the shell.
 * @param {object} [options] - `{ timeoutMs }`.
 * @returns {Promise<object>} the layout, from {@link trayLayout}.
 */
export async function shellLayout(options = {}) {
  const report = await desktop('shell', {}, { dpi: TRAY_DPI, timeoutMs: options.timeoutMs })
  return trayLayout(report)
}

/**
 * Take a capture of a screen rectangle and decode it.
 * @param {string} path - where to write the PNG.
 * @param {{x: number, y: number, width: number, height: number}} region - the rectangle.
 * @param {object} [options] - `{ timeoutMs }`.
 * @returns {Promise<{path: string, region: object, image: object, warning: string|null}>} the capture.
 */
async function capture(path, region, options = {}) {
  const shot = await screenshot(path, { region, dpi: TRAY_DPI, timeoutMs: options.timeoutMs })
  const image = readPngFile(shot.path)
  const { region: covered, warning } = captureRegion(shot, image)
  return { path: shot.path, region: covered, image, warning }
}

/** A scratch path under the tray directory. */
function scratchPath(directory, name) {
  const dir = directory ?? TRAY_SCRATCH_DIR
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(dir, `${name}-${stamp}.png`)
}

/**
 * Click the chevron and prove the flyout opened.
 *
 * "Prove" is literal: the region the flyout occupies is captured before and after, and the change that
 * appears there is the evidence. The chevron's own cell is masked out first, because it lights up when
 * pressed and that is not the flyout.
 *
 * @param {object} layout - from {@link trayLayout}.
 * @param {object} [options] - `{ scratchDir, timeoutMs }`.
 * @returns {Promise<object>} whether it opened, what changed, and the layout afterwards.
 */
export async function revealOverflow(layout, options = {}) {
  if (layout.overflowOpen) return { opened: true, alreadyOpen: true, change: null, changed: false }
  if (layout.chevron === null) {
    throw new TrayError(
      '展开隐藏图标需要通知区域里的 Button 子窗口（Shell_TrayWnd → TrayNotifyWnd → Button），但这个窗口不在：'
        + '这台机器上要么没有可展开的隐藏图标区，要么任务栏不是经典实现。',
    )
  }
  const flyout = flyoutRegion(layout)
  const region = clampRect(
    expandRect(unionRects([flyout, layout.chevron.rect]), 24),
    layout.screen ?? { width: 4096, height: 4096 },
  )
  const before = await capture(scratchPath(options.scratchDir, 'reveal-before'), region, options)
  const clickChevron = async () => {
    await desktop('move', { X: layout.chevron.point.x, Y: layout.chevron.point.y, Duration: 0.05 }, { dpi: TRAY_DPI })
    await desktop('click', { Button: 'left', Count: 1 }, { dpi: TRAY_DPI })
    await sleep(options.revealMs ?? TRAY_TIMINGS.revealMs)
  }

  await clickChevron()
  let after = await capture(scratchPath(options.scratchDir, 'reveal-after'), region, options)
  let after_layout = await shellLayout(options)
  let attempts = 1
  // The chevron is a TOGGLE, so a click can close a flyout that was already open — which happens when
  // the state read here is behind the screen. Clicking once more converges either way: if it was open it
  // is now closed and this opens it, and if it was closed and the first click worked, the reading above
  // would have said so. Measured on this machine, a search that skipped this step reported "the hidden
  // icons are not open, so I did not search them" and failed to find an icon that was there.
  if (!after_layout.overflowOpen) {
    attempts = 2
    await clickChevron()
    after = await capture(scratchPath(options.scratchDir, 'reveal-after-2'), region, options)
    after_layout = await shellLayout(options)
  }

  const mask = {
    x: layout.chevron.rect.x - region.x,
    y: layout.chevron.rect.y - region.y,
    width: layout.chevron.rect.width,
    height: layout.chevron.rect.height,
  }
  const change = pickChange(maskRect(difference(before.image, after.image), mask), { minPixels: 24 })
  return {
    opened: after_layout.overflowOpen === true,
    alreadyOpen: false,
    attempts,
    changed: change !== null,
    change,
    before: before.path,
    after: after.path,
    warnings: [before.warning, after.warning].filter(Boolean),
    layout: after_layout,
  }
}

/**
 * A neutral spot on the taskbar to leave the pointer on while a tooltip fades.
 *
 * Tooltips outlive the hover that caused them by a moment, and that moment is a trap: if the next
 * icon's baseline capture is taken while the previous icon's tooltip is still painted, the difference
 * that follows is *tooltip against tooltip*, not the appearance of one. Measured here, that is exactly
 * how three of four icons came back unnamed — the fourth read as `E 6`, the wreckage of two tooltips
 * subtracted from each other. Parking on the empty middle of the bar is enough: the tooltip belongs to
 * the control that was hovered, so leaving that control dismisses it.
 *
 * @param {object} layout - from {@link trayLayout}.
 * @returns {{x: number, y: number}|null} the parking point, or null when the bar is unknown.
 */
export function parkPoint(layout) {
  const bar = layout?.taskbar?.rect
  if (bar !== null && bar !== undefined) {
    return { x: Math.round(bar.x + bar.width * 0.35), y: Math.round(bar.y + bar.height / 2) }
  }
  const screen = layout?.screen
  return screen === null || screen === undefined ? null : { x: Math.round(screen.width / 2), y: Math.round(screen.height / 2) }
}

/**
 * Is a changed region close enough to the pointer to be that hover's tooltip?
 *
 * A tooltip is placed at the pointer — above it for a bar at the bottom of the screen — so the distance
 * is a real discriminator, not a heuristic. It is needed because the probe region is generous by
 * necessity (a tooltip's width is not known in advance) and therefore reaches the clock: measured here,
 * hovering the chevron, which has no tooltip at all, produced a change 240 pixels away as the minute
 * digit turned over, and the chevron came back named `>46`. A name that is confidently wrong is worse
 * than no name, which is the whole reason the tooltip is read from a diff in the first place.
 *
 * @param {{box: {x: number, y: number, width: number, height: number}}|null} change - from {@link pickChange}.
 * @param {{x: number, y: number}} point - the hovered point, in the same coordinates as the change box.
 * @param {number} [maxDistance] - how far away it may be and still count. Default 200.
 * @returns {boolean} true when the change is close enough.
 */
export function changeNearPoint(change, point, maxDistance = 200) {
  if (change === null || change === undefined) return false
  const box = change.box
  const dx = Math.max(box.x - point.x, 0, point.x - (box.x + box.width))
  const dy = Math.max(box.y - point.y, 0, point.y - (box.y + box.height))
  return Math.hypot(dx, dy) <= maxDistance
}

/**
 * Hover one point and read whatever tooltip appears.
 *
 * The tooltip is not assumed to be there and its position is not assumed either: the probe region
 * around the pointer is captured before the move and after it, and the region that changed is what
 * gets cropped and recognised. A hover that produces nothing returns `text: null` with the reason,
 * which is a fact worth having — an icon with no tooltip is not an icon the name can be matched
 * against.
 *
 * The pointer is parked and the previous tooltip allowed to fade before the baseline is taken, for the
 * reason given in {@link parkPoint}.
 *
 * @param {{x: number, y: number}} point - where to hover, in pointer-space pixels.
 * @param {object} request - `{ screen, layout, scratchDir, language, scale, timeoutMs, tooltipMs, probe }`.
 * @returns {Promise<object>} the text, its box, and the evidence.
 */
export async function readTooltip(point, request = {}) {
  const screen = request.screen ?? { width: 4096, height: 4096 }
  const probe = request.probe ?? { width: 720, height: 300 }
  // A tooltip is placed on the side with room: above for a tray at the bottom of the screen, below for
  // a tray at the top. Guessing one and being wrong costs a whole hover.
  const below = request.trayAtTop === true
  const region = clampRect(
    {
      x: point.x - probe.width / 2,
      y: below ? point.y + 24 : point.y - probe.height - 24,
      width: probe.width,
      height: probe.height,
    },
    screen,
  )

  const park = request.park ?? parkPoint(request.layout)
  if (park !== null && (Math.abs(park.x - point.x) > 2 || Math.abs(park.y - point.y) > 2)) {
    await desktop('move', { X: park.x, Y: park.y, Duration: 0.02 }, { dpi: TRAY_DPI })
    await sleep(request.fadeMs ?? TRAY_TIMINGS.fadeMs)
  }

  const before = await capture(scratchPath(request.scratchDir, 'tip-before'), region, request)
  await desktop('move', { X: point.x, Y: point.y, Duration: 0.05 }, { dpi: TRAY_DPI })
  await sleep(request.tooltipMs ?? TRAY_TIMINGS.tooltipMs)
  const after = await capture(scratchPath(request.scratchDir, 'tip-after'), region, request)

  const mask = {
    x: point.x - region.x - (request.cellPad ?? 40),
    y: point.y - region.y - (request.cellPad ?? 40),
    width: (request.cellPad ?? 40) * 2,
    height: (request.cellPad ?? 40) * 2,
  }
  const change = pickChange(maskRect(difference(before.image, after.image), mask), { minPixels: 16, mergeGap: 24 })
  if (change === null) {
    return {
      text: null,
      change: null,
      reason: '悬停之后画面没有出现新内容：这个位置没有 tooltip（或者它在探针区域之外）。',
      before: before.path,
      after: after.path,
    }
  }
  // Something changed, but not necessarily here. A tooltip is drawn at the pointer; a clock digit
  // turning over is drawn wherever the clock is.
  if (!changeNearPoint(change, { x: point.x - region.x, y: point.y - region.y }, request.maxTipDistance ?? 200)) {
    return {
      text: null,
      change,
      reason:
        `悬停之后只有一块远离指针的区域变了（${JSON.stringify(change.box)}，探针区域原点 ${region.x},${region.y}）：`
        + '这不是这个位置的 tooltip，多半是屏幕上别的东西自己在动（时钟、光标、动画）。',
      before: before.path,
      after: after.path,
    }
  }

  // And it has to have been the hover that put it there. Leaving the control is the discriminating
  // experiment: a tooltip is dismissed when the pointer leaves, while an application repainting its own
  // window — a streaming status line, a progress bar — carries on. Measured here, the tray sits directly
  // under a live chat window, and without this check the chevron and the speaker came back named after
  // whatever the application happened to be drawing at that moment.
  const parkAgain = park ?? parkPoint(request.layout)
  if (parkAgain !== null) {
    await desktop('move', { X: parkAgain.x, Y: parkAgain.y, Duration: 0.02 }, { dpi: TRAY_DPI })
    await sleep(request.fadeMs ?? TRAY_TIMINGS.fadeMs)
    const gone = await capture(scratchPath(request.scratchDir, 'tip-gone'), region, request)
    const appeared = boxChange(difference(before.image, after.image), change.box)
    const remained = boxChange(difference(before.image, gone.image), change.box)
    if (appeared > 0 && remained > appeared / 3) {
      return {
        text: null,
        change,
        confirmed: false,
        reason:
          '探针区域里确实出现了新内容，但指针离开之后它并没有回到原样：那不是这次悬停的 tooltip，'
          + '而是屏幕上有东西自己在刷新（托盘正下方正好是一个在输出的应用窗口时会这样）。',
        before: before.path,
        after: after.path,
        gone: gone.path,
      }
    }
  }

  const cropPath = scratchPath(request.scratchDir, 'tip')
  writePngFile(cropPath, crop(after.image, change.box))
  const reading = await recogniseImage(cropPath, {
    scale: request.scale ?? 'auto',
    language: request.language,
    timeoutMs: request.timeoutMs,
  })
  const text = (reading.lines ?? []).map((line) => line.text).join(' ').trim()
  return {
    text: text === '' ? null : text,
    change,
    confirmed: true,
    lines: reading.lines ?? [],
    engine: reading.engine ?? null,
    shot: cropPath,
    before: before.path,
    after: after.path,
    warnings: [before.warning, after.warning].filter(Boolean),
  }
}

/**
 * Name an icon by the menu it opens.
 *
 * The tooltip is the cheap channel and it is not always there. Measured on this machine's hidden-icons
 * flyout, two of the four icons have a tooltip and two do not — including the one this whole feature
 * exists for, DeepSeek Harness's own tray icon, whose tooltip is empty. Its *menu*, though, says
 * `打开 DeepSeek Harness` and `退出 DeepSeek Harness`, which names it exactly.
 *
 * So this right-clicks the icon, reads the menu, and presses Escape — the name is wanted, not the
 * menu. What comes back is the item texts, kept as a list *and* as one searchable string, because
 * there is no reliable way to extract "the application's name" from an arbitrary menu and inventing
 * one would be a guess. A caller searching for `DeepSeek` matches the joined text.
 *
 * @param {{x: number, y: number}} point - the icon, in pointer-space pixels.
 * @param {object} request - as for {@link openTrayMenu}, plus `{ layout }`.
 * @returns {Promise<object>} the item texts, whether a menu opened, and whether it was closed again.
 */
export async function readIconMenuName(point, request) {
  const menu = await openTrayMenu({ ...request, point, withEvidence: true })
  const items = (menu.items ?? []).map((item) => item.text)
  await desktop('key', { Text: '{ESC}' }, { dpi: TRAY_DPI })
  await sleep(request.escapeMs ?? TRAY_TIMINGS.escapeMs)
  const closed = menu.evidence === undefined
    ? { closed: null, method: 'none', note: '没有菜单的证据，无从判断它有没有关掉。' }
    : await verifyMenuClosed(menu.evidence, request)
  return {
    menuItems: items,
    menuText: items.join(' ').trim(),
    menuOpened: menu.opened === true,
    menuClosed: closed.closed,
    menuClosedBy: closed.method,
    boxSource: menu.boxSource ?? null,
    shot: menu.shot ?? null,
    reason: menu.reason ?? null,
    warnings: menu.warnings ?? [],
  }
}

/**
 * The total amount of change inside one rectangle of a difference field.
 * @param {{width: number, height: number, values: Uint8Array|number[]}} field - the field.
 * @param {{x: number, y: number, width: number, height: number}} box - the rectangle.
 * @returns {number} the summed change.
 */
export function boxChange(field, box) {
  const left = Math.max(0, Math.floor(box.x))
  const top = Math.max(0, Math.floor(box.y))
  const right = Math.min(field.width, Math.ceil(box.x + box.width))
  const bottom = Math.min(field.height, Math.ceil(box.y + box.height))
  let sum = 0
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) sum += field.values[y * field.width + x]
  }
  return sum
}

/**
 * Did the menu that was open actually go away?
 *
 * The Win32 answer — "is there a visible `#32768` window" — does not generalise. Measured here, the
 * DeepSeek Harness tray menu is **not** a Win32 menu: it is Electron's own menu, painted in a
 * `Chrome_WidgetWin_1` window (446x290 at 2056,1268 on this machine), and no amount of enumerating
 * `#32768` will ever see it. So the check is visual and uses captures that were already taken: the
 * region the menu occupies is captured again, and it counts as closed when it has gone back to looking
 * like it did *before* the menu opened.
 *
 * The comparison is confined to the menu's own box, which matters more than it sounds. Comparing the
 * whole probe region counts every unrelated repaint in it — and choosing a menu item usually activates
 * the application, which repaints. Measured here, that inflated the verdict to 0.376 of the menu's own
 * signature and reported a menu as still open after it had gone. Inside the box, the same moment reads
 * as closed.
 *
 * @param {object} evidence - from {@link openTrayMenu} with `withEvidence: true`.
 * @param {object} [request] - `{ scratchDir, timeoutMs }`.
 * @returns {Promise<{closed: boolean|null, method: string, difference: number|null, note: string|null, shot: string}>} the verdict.
 */
export async function verifyMenuClosed(evidence, request = {}) {
  if (evidence === null || evidence === undefined) {
    return { closed: null, method: 'none', difference: null, note: '没有证据。', shot: null }
  }
  const now = await capture(scratchPath(request.scratchDir, 'menu-verify'), evidence.region, request)
  const menuAmount = boxChange(difference(evidence.before, evidence.open), evidence.box)
  const afterAmount = boxChange(difference(evidence.before, now.image), evidence.box)
  // A third of the menu's own signature is the threshold: enough to tell "gone" from "still there"
  // without demanding a pixel-perfect return to the previous frame, which nothing on a live desktop
  // ever gives.
  const closed = menuAmount === 0 ? null : afterAmount < menuAmount / 3
  return {
    closed,
    method: 'diff',
    difference: Number((menuAmount === 0 ? 0 : afterAmount / menuAmount).toFixed(3)),
    note: closed === null ? '菜单占的像素没有变化，无法比较。' : null,
    shot: now.path,
  }
}

/**
 * Right-click an icon and choose one of the items on the menu it opens.
 *
 * Refusal is the default when the item is not there: the candidates are returned and the menu is
 * dismissed, because a click on a guessed position inside a menu that belongs to somebody else's
 * application is worse than no click at all. When the item is found, the click is verified by the same
 * before/after comparison that found the menu, so "the menu closed" is measured rather than assumed.
 *
 * @param {object} request - the request.
 * @param {{x: number, y: number}} request.point - the icon, in pointer-space pixels.
 * @param {object} request.layout - from {@link trayLayout}.
 * @param {string} request.item - the menu item to choose.
 * @param {string} [request.match] - `contains` (default) or `exact`.
 * @returns {Promise<object>} what was chosen, or why nothing was.
 */
export async function invokeTrayMenuItem(request) {
  const wanted = typeof request.item === 'string' ? request.item.trim() : ''
  if (wanted === '') throw new TrayError('invoke 需要 item：要选的菜单项文字（可以先点开菜单读出来）。')

  // The window listing is taken BEFORE the menu is opened, because the confirmation this flow has to
  // answer is recognised as a window that was not there before.
  const windowsBefore = request.confirm === false ? null : await listWindows({ dpi: TRAY_DPI })

  const menu = await openTrayMenu({ ...request, point: request.point, withEvidence: true })
  if (!menu.opened) {
    return { clicked: false, reason: menu.reason, candidates: [], menu: summariseMenu(menu) }
  }

  const key = normaliseText(wanted)
  const exact = request.match === 'exact'
  const matches = menu.items.filter((item) => {
    const text = normaliseText(item.text)
    return exact ? text === key : text.includes(key)
  })

  if (matches.length === 0) {
    await desktop('key', { Text: '{ESC}' }, { dpi: TRAY_DPI })
    await sleep(request.escapeMs ?? TRAY_TIMINGS.escapeMs)
    return {
      clicked: false,
      reason: `菜单里没有匹配 ${JSON.stringify(wanted)} 的项，因此没有点击。`,
      candidates: menu.items.map((item) => item.text),
      dismissed: true,
      menu: summariseMenu(menu),
    }
  }

  const target = matches[0]
  await desktop('move', { X: target.x, Y: target.y, Duration: 0.05 }, { dpi: TRAY_DPI })
  await desktop('click', { Button: 'left', Count: 1 }, { dpi: TRAY_DPI })
  await sleep(request.chooseMs ?? TRAY_TIMINGS.chooseMs)

  const closed = menu.evidence === undefined
    ? { closed: null, method: 'none' }
    : await verifyMenuClosed(menu.evidence, request)

  // The second half of the same step: many applications answer a command with a question instead of
  // doing it. Measured here, choosing `退出 DeepSeek Harness` opens a modal reading `退出 DeepSeek
  // Harness?` — so a flow that stops at the menu item never quits anything.
  const confirmation = windowsBefore === null
    ? null
    : await answerConfirmation({ ...request, layout: request.layout ?? menu.layout, before: windowsBefore })

  return {
    clicked: true,
    item: target,
    at: { x: target.x, y: target.y },
    chosenFrom: matches.length,
    menuClosed: closed.closed,
    menuClosedBy: closed.method,
    menuDifference: closed.difference ?? null,
    menu: summariseMenu(menu),
    confirmation,
  }
}

/**
 * The part of a menu reading that is worth passing on, without the captures behind it.
 * @param {object} menu - from {@link openTrayMenu}.
 * @returns {object} the summary.
 */
export function summariseMenu(menu) {
  return {
    opened: menu.opened === true,
    box: menu.box ?? null,
    boxSource: menu.boxSource ?? null,
    items: (menu.items ?? []).map((item) => item.text),
    shot: menu.shot ?? null,
    reason: menu.reason ?? null,
  }
}

/**
 * Inventory one region's icons.
 *
 * Segment, cluster, then — when asked — find out what each one is. Two channels do that, in order of
 * cost: hover and read the tooltip, which is free but absent on some icons; and right-click and read
 * the menu, which names the ones the tooltip cannot, at the price of flashing a menu per icon.
 *
 * @param {object} request - the inventory request.
 * @param {string} request.region - the rectangle to search, in pointer-space pixels.
 * @param {string} request.scope - a label for the region (`visible`, `overflow`).
 * @param {boolean} [request.hover] - hover the candidates. Default true.
 * @param {string} [request.names] - `tooltip`, `menu`, or `auto` (default): tooltip first, then the
 *   menu for whatever is still unnamed.
 * @param {number} [request.maxHovers] - stop after this many hovers. Default 16.
 * @param {number} [request.maxMenus] - stop after this many menus have been opened and dismissed. Default 4.
 * @param {object} request.layout - from {@link trayLayout}, for the screen size and the tray's position.
 * @returns {Promise<object>} the icons, with evidence.
 */
export async function inventoryRegion(request) {
  const layout = request.layout
  const region = clampRect(request.region, layout.screen ?? { width: 4096, height: 4096 })
  const shot = await capture(scratchPath(request.scratchDir, `icons-${request.scope}`), region, request)

  const blobs = trayBlobs(shot.image, {
    delta: request.delta,
    minPixels: request.minPixels ?? 12,
    maxSide: request.blobMaxSide,
  })
  const candidates = clusterIconBoxes(blobs.blobs, {
    region,
    minSide: request.minSide ?? 4,
    maxSide: request.maxSide ?? null,
    // Scaled to the searched area rather than fixed: the gap that separates two icons grows with the
    // display's scaling, and a fixed pixel gap would merge them on one machine and split glyphs on
    // another.
    mergeGap: request.mergeGap ?? Math.min(24, Math.max(6, Math.round(Math.min(region.width, region.height) * 0.06))),
  })

  const icons = []
  let hovers = 0
  const notes = []
  const hoverWanted = request.hover !== false
  const maxHovers = request.maxHovers ?? 16

  for (const candidate of candidates) {
    const centre = { x: region.x + candidate.centre.x, y: region.y + candidate.centre.y }
    const entry = {
      id: icons.length,
      scope: request.scope,
      name: null,
      point: centre,
      box: { x: region.x + candidate.box.x, y: region.y + candidate.box.y, width: candidate.box.width, height: candidate.box.height },
      boxInImage: candidate.box,
      members: candidate.members,
      pixels: candidate.pixels,
      tipText: null,
      tipShot: null,
    }
    if (hoverWanted && hovers < maxHovers) {
      hovers += 1
      const tip = await readTooltip(centre, { ...request, trayAtTop: request.trayAtTop })
      entry.tipText = tip.text
      entry.tipShot = tip.shot ?? null
      entry.name = tip.text
      entry.tipReason = tip.text === null ? tip.reason ?? null : null
      if (Array.isArray(tip.warnings)) notes.push(...tip.warnings)
    }
    icons.push(entry)
  }

  if (!hoverWanted) notes.push('没有悬停：本次只报告位置与形状，name 一律为 null。')
  if (hoverWanted && candidates.length > maxHovers) {
    notes.push(`候选有 ${candidates.length} 个，只悬停了前 ${maxHovers} 个（maxHovers）。`)
  }

  // The second naming channel. Only the icons the tooltip could not name are visited, so a machine
  // where every icon has a tooltip pays nothing for this.
  const names = request.names ?? 'auto'
  let menus = 0
  let liveLayout = layout
  if (names !== 'tooltip' && icons.length > 0) {
    const budget = request.maxMenus ?? 8
    const unnamed = icons.filter((icon) => icon.name === null)
    for (const icon of unnamed) {
      if (menus >= budget) break
      // Escape closes the menu, and on this shell it takes the flyout with it. Reading a menu therefore
      // has to put the flyout back before the next one, or every icon after the first is named by
      // right-clicking whatever the application's own window happens to have at that point.
      if (request.scope === 'overflow') {
        const live = await shellLayout(request)
        if (!live.overflowOpen) {
          if (request.reveal === false) {
            notes.push('隐藏图标区已关闭，reveal 被关掉，停止按菜单命名。')
            break
          }
          const again = await revealOverflow(live, request)
          liveLayout = again.layout
          if (!again.opened) {
            notes.push('隐藏图标区关闭后没能重新展开，停止按菜单命名。')
            break
          }
          notes.push('读菜单按了 Escape，隐藏图标区被一起关掉，已重新展开。')
        } else {
          liveLayout = live
        }
      }
      menus += 1
      const named = await readIconMenuName(icon.point, { ...request, layout: liveLayout })
      icon.menuItems = named.menuItems
      icon.menuText = named.menuText
      icon.menuShot = named.shot
      icon.menuOpened = named.menuOpened
      icon.menuClosed = named.menuClosed
      icon.menuReason = named.reason ?? null
      if (Array.isArray(named.warnings)) notes.push(...named.warnings)
    }
    if (unnamed.length > budget) {
      notes.push(`有 ${unnamed.length} 个图标没有 tooltip，只读了前 ${budget} 个的菜单（maxMenus）。`)
    }
    if (names === 'menu') notes.push('names:"menu"：没有读 tooltip，名字全部来自右键菜单。')

    // One icon can arrive as more than one candidate — the speaker glyph and its sound waves are two
    // clusters 26 pixels apart on this machine, well inside one 68-pixel cell — and both open the same
    // menu. Marking the repeats keeps the list honest without pretending the pixels were wrong.
    const seen = new Map()
    for (const icon of icons) {
      const key = normaliseText(icon.name ?? icon.menuText ?? '')
      if (key === '') continue
      if (seen.has(key)) icon.duplicateOf = seen.get(key)
      else seen.set(key, icon.id)
    }
  }

  const named = icons.filter((icon) => typeof icon.name === 'string' && icon.name !== '')
  const unique = []
  for (const icon of named) {
    const key = icon.name.replace(/\s+/g, '').toLowerCase()
    if (unique.some((seen) => seen.name.replace(/\s+/g, '').toLowerCase() === key)) continue
    unique.push(icon)
  }

  return {
    scope: request.scope,
    region,
    shot: shot.path,
    blobs: blobs.blobs.length,
    backdrop: blobs.backdrop,
    candidates: candidates.length,
    icons,
    named: unique,
    duplicates: icons.filter((icon) => icon.duplicateOf !== undefined).length,
    hovers,
    menus,
    notes: [...notes, ...[shot.warning].filter(Boolean)],
    growth: blobs.stats,
  }
}

/**
 * Find one icon by name, looking where the icons are and unfolding the overflow when it has to.
 *
 * The order is the one a person uses: look at what is already on the bar, and only open the hidden
 * icons when the wanted one is not there. Opening it is a real click with a real side effect — a
 * flyout appears over the desktop — so it is done last and reported when it happens.
 *
 * @param {object} request - the search.
 * @param {string} [request.name] - the icon to find, matched against the tooltip and the menu text.
 * @param {string} [request.scope] - `auto` (default: the bar always, the hidden icons when a name is
 *   wanted or they are already open), `visible` (the bar only), `overflow` (the hidden icons only), or
 *   `both` (the bar and then the hidden icons, unfolding them if needed).
 * @param {boolean} [request.reveal] - unfold the overflow when the name is not on the bar. Default true.
 * @param {boolean} [request.hover] - hover candidates. Default true.
 * @returns {Promise<object>} the inventories that were taken, and the match.
 */
export async function findTrayIcon(request = {}) {
  // Three seams, because the ordering rules in here are the ones that were hard to get right and they
  // are not reachable from outside any other way: a test can supply a fake shell that changes its answer
  // between two readings, and a fake inventory, without a desktop, a pointer or a click. They are passed
  // as one `hooks` object rather than as three loose fields so that they cannot be confused with the
  // real options — `reveal` is the boolean that allows unfolding the flyout, `hooks.reveal` is the
  // function that does it.
  const hooks = {
    shell: request.hooks?.shell ?? shellLayout,
    inventory: request.hooks?.inventory ?? inventoryRegion,
    reveal: request.hooks?.reveal ?? revealOverflow,
  }
  let layout = request.layout ?? (await hooks.shell(request))
  const searched = []
  const notes = []
  let revealed = null
  // The hover and menu budgets are for the whole search, not per scope. A named search visits the bar
  // and then the flyout, so a per-scope budget would make the worst case twice as expensive as the
  // caller asked for — and the defaults have to cover both scopes, because the icon being looked for can
  // be the last unnamed candidate in the second one. Measured here: a full two-scope named search is
  // seven candidates, four menus and about 75 seconds; budget it lower and the search can end before it
  // reaches the icon it was sent for.
  let menuBudget = Number.isFinite(Number(request.maxMenus)) ? Number(request.maxMenus) : 8
  let hoverBudget = Number.isFinite(Number(request.maxHovers)) ? Number(request.maxHovers) : 16

  const wanted = typeof request.name === 'string' && request.name.trim() !== '' ? request.name : null
  const scope = request.scope ?? 'auto'

  // Matching reads both naming channels, because they answer the same question from different
  // evidence: a tooltip says what the icon is called, a menu says what it offers. The icon that has no
  // tooltip is exactly the one whose menu is the only way to recognise it.
  const matches = (inventory) => {
    if (wanted === null) return []
    const key = wanted.replace(/\s+/g, '').toLowerCase()
    const hit = (value) => typeof value === 'string' && value.replace(/\s+/g, '').toLowerCase().includes(key)
    return inventory.icons.filter((icon) => hit(icon.name) || hit(icon.menuText) || (icon.menuItems ?? []).some(hit))
  }

  if (scope !== 'overflow') {
    const region = visibleIconRegion(layout)
    if (region === null) {
      notes.push('通知区域没有可用矩形，跳过了可见图标区。')
    } else {
      const inventory = await hooks.inventory({ ...request, layout, region, scope: 'visible', name: wanted ?? undefined, maxMenus: menuBudget, maxHovers: hoverBudget })
      searched.push(inventory)
      menuBudget -= Number(inventory.menus ?? 0)
      hoverBudget -= Number(inventory.hovers ?? 0)
      if (matches(inventory).length > 0) return { layout, searched, revealed, matches: matches(inventory), notes }
    }
  }

  const wantsOverflow = scope === 'overflow' || scope === 'both' || (scope === 'auto' && (wanted !== null || layout.overflowOpen))
  if (wantsOverflow) {
    // Re-read, immediately before deciding. This is not a repeat for safety's sake: the visible pass
    // above hovers icons and presses Escape to close the menus it opened, and every one of those can
    // dismiss the flyout, which is light-dismiss. Reading the state at the top of this function and
    // trusting it here is exactly how the search once segmented the application's own window instead —
    // it found a microphone button and a tooltip reading `听写`, four "icons" that were not in the tray
    // at all. State that a previous step can change is read after that step.
    layout = await hooks.shell(request)
    if (!layout.overflowOpen && request.reveal !== false) {
      revealed = await hooks.reveal(layout, request)
      layout = revealed.layout
      notes.push(...(revealed.warnings ?? []))
      if (!revealed.opened) notes.push('点击了展开按钮，但隐藏图标区没有打开（按窗口可见性判断）。')
    }
    const region = flyoutRegion(layout)
    if (region === null) {
      notes.push('没有可用的隐藏图标区矩形：既不知道 overflow 窗口的位置，也不知道通知区域的位置。')
    } else if (!layout.overflowOpen) {
      notes.push('隐藏图标区没有打开，因此没有搜它；先让 reveal 生效，或自己点开那个 ^ 按钮。')
    } else {
      const inventory = await hooks.inventory({ ...request, layout, region, scope: 'overflow', name: wanted ?? undefined, maxMenus: menuBudget, maxHovers: hoverBudget })
      searched.push(inventory)
      return { layout, searched, revealed, matches: matches(inventory), notes }
    }
  }

  return { layout, searched, revealed, matches: [], notes }
}

/**
 * Right-click an icon and read the menu that appears.
 *
 * The menu is measured rather than assumed. Before the click the probe region is captured; after it,
 * captured again; the difference is the menu, its box is the crop, and OCR reads the crop. The Win32
 * popup window — class `#32768` — is consulted too, but only as corroboration and as a fallback for
 * the case where the menu is painted over a background similar enough that nothing appears to change:
 * `boxSource` says which of the two provided the rectangle, so a caller reading the result can tell a
 * measured menu from an inferred one.
 *
 * @param {object} request - the request.
 * @param {{x: number, y: number}} request.point - the icon, in pointer-space pixels.
 * @param {object} request.layout - from {@link trayLayout}.
 * @param {boolean} [request.withEvidence] - also return the captures behind the reading, which is what
 *   {@link verifyMenuClosed} compares against. The tool layer never asks for this: they are two
 *   full-region bitmaps, and the caller only needs the verdict they produce.
 * @returns {Promise<object>} whether a menu opened, its items with screen coordinates, and the evidence.
 */
export async function openTrayMenu(request) {
  const layout = request.layout
  const point = request.point
  const screen = layout.screen ?? { width: 4096, height: 4096 }
  // A menu is anchored at the icon and grows away from the screen edge it is on: up for a bar at the
  // bottom, down for a bar at the top. The probe mirrors that, so the capture is where the menu is
  // rather than where it would be on somebody else's layout.
  const trayAtTop = layout.taskbar?.rect !== null && layout.taskbar?.rect !== undefined
    ? layout.taskbar.rect.y + layout.taskbar.rect.height / 2 < screen.height / 2
    : false
  const region = clampRect(
    trayAtTop
      ? { x: point.x - 420, y: point.y - 40, width: 1120, height: 900 }
      : { x: point.x - 420, y: point.y - 860, width: 1120, height: 900 },
    screen,
  )

  const before = await capture(scratchPath(request.scratchDir, 'menu-before'), region, request)
  await desktop('move', { X: point.x, Y: point.y, Duration: 0.05 }, { dpi: TRAY_DPI })
  await desktop('click', { Button: 'right', Count: 1 }, { dpi: TRAY_DPI })
  await sleep(request.menuMs ?? TRAY_TIMINGS.menuMs)
  const after = await capture(scratchPath(request.scratchDir, 'menu-after'), region, request)

  const cellPad = request.cellPad ?? 44
  const mask = {
    x: point.x - region.x - cellPad,
    y: point.y - region.y - cellPad,
    width: cellPad * 2,
    height: cellPad * 2,
  }
  const field = maskRect(difference(before.image, after.image), mask)
  let change = pickChange(field, { minPixels: 24, mergeGap: request.mergeGap ?? 24 })
  let boxSource = change === null ? null : 'diff'

  const fresh = await shellLayout(request)
  if (change === null && fresh.popup?.rect != null) {
    change = {
      box: {
        x: fresh.popup.rect.x - region.x,
        y: fresh.popup.rect.y - region.y,
        width: fresh.popup.rect.width,
        height: fresh.popup.rect.height,
      },
      pixels: null,
      weight: null,
      clusters: 0,
      sources: [],
    }
    boxSource = 'popup-window'
  }

  if (change === null) {
    return {
      opened: false,
      box: null,
      boxSource: null,
      items: [],
      reason:
        '右键之后探针区域里没有出现新内容，也没有找到可见的 #32768 菜单窗口：这一次没有菜单。'
        + '（可能是这个位置没有图标，或者图标没有右键菜单。）',
      popup: fresh.popup,
      before: before.path,
      after: after.path,
      layout: fresh,
      warnings: [before.warning, after.warning].filter(Boolean),
    }
  }

  const cropPath = scratchPath(request.scratchDir, 'menu')
  writePngFile(cropPath, crop(after.image, change.box))
  const reading = await recogniseImage(cropPath, {
    scale: request.scale ?? 'auto',
    language: request.language,
    timeoutMs: request.timeoutMs,
  })

  const originX = region.x + change.box.x
  const originY = region.y + change.box.y
  const items = (reading.lines ?? []).map((line) => ({
    text: line.text,
    score: line.score ?? null,
    left: originX + line.x,
    top: originY + line.y,
    width: line.width,
    height: line.height,
    x: Math.round(originX + line.x + line.width / 2),
    y: Math.round(originY + line.y + line.height / 2),
  }))

  return {
    opened: items.length > 0 || fresh.popup?.open === true,
    box: { x: originX, y: originY, width: change.box.width, height: change.box.height },
    boxSource,
    change: { pixels: change.pixels, weight: change.weight, clusters: change.clusters },
    items,
    itemCount: items.length,
    popup: fresh.popup,
    shot: cropPath,
    before: before.path,
    after: after.path,
    engine: reading.engine ?? null,
    layout: fresh,
    warnings: [before.warning, after.warning].filter(Boolean),
    // Only for a caller that will verify the menu's disappearance. It is deliberately the last field
    // and the only one that holds images: everything else here is JSON.
    ...(request.withEvidence === true ? { evidence: { region, box: change.box, before: before.image, open: after.image } } : {}),
  }
}

/**
 * Dismiss a menu, the hidden-icons flyout, or both — and say which of them actually went away.
 *
 * Escape is the key Windows gives a popup menu, and the chevron toggles the flyout. Both are
 * verified by re-reading the shell's own state afterwards rather than by assuming the keystroke
 * landed, because an injected key that nothing receives still reports success.
 *
 * One honest caveat, measured here: the shell's window list can only confirm the disappearance of a
 * **Win32** menu (`#32768`). An application that draws its own menu — DeepSeek Harness does, in a
 * `Chrome_WidgetWin_1` window — is invisible to that check, so for those the fields below say
 * `null` rather than pretending. Escape is sent either way, and {@link verifyMenuClosed} is the check
 * that works for a menu whose box is known.
 *
 * @param {object} [request] - `{ timeoutMs }`.
 * @returns {Promise<object>} what was open before, what was closed, and what is left.
 */
export async function dismissTray(request = {}) {
  const before = await shellLayout(request)
  const steps = []

  // Sent whether or not a Win32 popup was found: an application-rendered menu cannot be seen in that
  // list, and Escape is harmless when nothing is open — it is the only key a popup menu answers to.
  await desktop('key', { Text: '{ESC}' }, { dpi: TRAY_DPI })
  await sleep(request.escapeMs ?? TRAY_TIMINGS.escapeMs)
  steps.push(before.popup?.open === true ? 'escape' : 'escape-precaution')

  let after = await shellLayout(request)
  if (after.overflowOpen && after.chevron !== null) {
    await desktop('move', { X: after.chevron.point.x, Y: after.chevron.point.y, Duration: 0.05 }, { dpi: TRAY_DPI })
    await desktop('click', { Button: 'left', Count: 1 }, { dpi: TRAY_DPI })
    await sleep(request.revealMs ?? TRAY_TIMINGS.revealMs)
    steps.push('chevron')
    after = await shellLayout(request)
  }

  return {
    steps,
    win32PopupBefore: before.popup?.open === true,
    win32PopupAfter: after.popup?.open === true,
    overflowOpenBefore: before.overflowOpen,
    overflowOpenAfter: after.overflowOpen,
    closed: after.popup?.open !== true && after.overflowOpen !== true,
    menuNote:
      after.popup?.open === false
        ? null
        : 'win32Popup* 只覆盖 #32768 菜单；应用自己画的菜单（例如 DeepSeek Harness 的托盘菜单）在这一栏永远是 null，'
          + '不代表菜单还开着或已经关上。已按 Escape。',
    warnings: after.warnings,
  }
}

/**
 * The words that answer "yes" on a confirmation dialog.
 *
 * Deliberately excludes every cancel word: clicking the wrong one here closes the dialog without doing
 * the thing, which looks like success from the outside and is the worst possible outcome for a caller
 * that is trying to quit an application.
 */
export const CONFIRM_VOCABULARY = Object.freeze(['退出', '确定', '确认', '是', '好', 'OK', 'Ok', 'Yes', 'Quit', 'Exit'])

/**
 * The top-level windows that appeared between two listings.
 *
 * By HANDLE, not by title: the confirmation this exists for carries the application's own title, so a
 * title-based test would find the main window instead of the dialog.
 *
 * @param {object[]} before - the earlier listing.
 * @param {object[]} after - the later one.
 * @returns {object[]} the new windows, in the later listing's order.
 */
export function newWindowEntries(before, after) {
  const known = new Set((Array.isArray(before) ? before : []).map((entry) => Number(entry.handle)))
  return (Array.isArray(after) ? after : []).filter((entry) => !known.has(Number(entry.handle)))
}

/**
 * Would this window plausibly be a dialog rather than a document window?
 *
 * A dialog is small relative to the screen and carries the application's own title. Measured on this
 * machine, the DeepSeek Harness confirmation is a `Chrome_WidgetWin_1` window titled `DeepSeek Harness`,
 * roughly 540x230 on a 1760x894 desktop. The size rule is what keeps this from treating "the application
 * opened a settings window" as something to answer.
 *
 * @param {object} entry - a window listing entry.
 * @param {{width: number, height: number}} screen - the desktop size.
 * @param {object} [options] - `{ maxWidthRatio, maxHeightRatio }`.
 * @returns {boolean} true when it looks like a dialog.
 */
export function looksLikeDialog(entry, screen, options = {}) {
  if (entry === null || entry === undefined) return false
  const width = Number(entry.width)
  const height = Number(entry.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false
  if (screen === null || screen === undefined) return true
  const maxWidthRatio = options.maxWidthRatio ?? 0.7
  const maxHeightRatio = options.maxHeightRatio ?? 0.7
  return width <= screen.width * maxWidthRatio && height <= screen.height * maxHeightRatio
}

/**
 * Which line of a dialog is the button that means "yes".
 *
 * Two rules, both forced by measurement. The search is limited to a vocabulary that excludes cancel
 * words. And among the matches the LOWEST line wins, because a dialog's buttons sit in a row at the
 * bottom while its question is written above them — measured here, the heading reads `退出 DeepSeek
 * Harness?` and the button reads `退出`, the same word, so matching text alone would aim at the question.
 * Within that bottom band the leftmost button wins, which is where a primary button sits on both
 * Windows and macOS layouts.
 *
 * @param {{text: string, x: number, y: number, width: number, height: number}[]} lines - OCR lines in the dialog's own pixels.
 * @param {object} [options] - `{ vocabulary, bandPx }`.
 * @returns {object|null} the chosen line, or null when nothing in it says yes.
 */
export function pickConfirmLine(lines, options = {}) {
  const vocabulary = options.vocabulary ?? CONFIRM_VOCABULARY
  const keys = vocabulary.map((word) => normaliseText(word)).filter((word) => word !== '')
  const candidates = (Array.isArray(lines) ? lines : []).filter((line) => {
    const text = normaliseText(line.text ?? '')
    return text !== '' && keys.some((key) => text.includes(key))
  })
  if (candidates.length === 0) return null
  const lowest = Math.max(...candidates.map((line) => line.y))
  const band = candidates.filter((line) => line.y >= lowest - (options.bandPx ?? 48))
  return band.sort((left, right) => left.x - right.x)[0]
}

/**
 * Answer the confirmation dialog an application opened, if it opened one.
 *
 * This is the second half of "choose a menu item", and it exists because the first version of this
 * feature was wrong in a way only the screen could reveal: choosing `退出 DeepSeek Harness` does not
 * quit the application, it opens a modal asking `退出 DeepSeek Harness?`. A flow that stopped at the
 * menu item therefore never quit anything and left a dialog sitting on the user's desktop.
 *
 * Every step is a check rather than an assumption: wait for a NEW window to appear, require it to look
 * like a dialog, read it, require a line that means yes, click that line with the point checked against
 * the window that owns it, and then wait for the window to go away. When anything in that chain fails
 * the dialog is cancelled with Escape, so the failure leaves the desktop as it found it instead of
 * parking a modal in front of the user.
 *
 * @param {object} request - the request.
 * @param {object} request.layout - from {@link trayLayout}, for the screen size.
 * @param {object[]} [request.before] - the window listing taken before the menu item was chosen.
 * @param {number} [request.waitMs] - how long to wait for a dialog. Default 4000.
 * @param {string[]} [request.vocabulary] - the words that mean yes.
 * @returns {Promise<object>} whether a dialog appeared, what was clicked, and whether it went away.
 */
export async function answerConfirmation(request = {}) {
  const screen = request.layout?.screen ?? null
  const before = request.before ?? (await listWindows({ dpi: TRAY_DPI }))
  const waitMs = Number.isFinite(request.waitMs) ? request.waitMs : 4000
  const pollMs = Number.isFinite(request.pollMs) ? request.pollMs : 400
  const deadline = Date.now() + Math.max(0, waitMs)

  let dialog = null
  let listing = before
  while (dialog === null) {
    listing = await listWindows({ dpi: TRAY_DPI })
    const fresh = newWindowEntries(before, listing)
    dialog = fresh.find((entry) => looksLikeDialog(entry, screen, request.dialog)) ?? null
    if (dialog !== null || Date.now() >= deadline) break
    await sleep(pollMs)
  }

  if (dialog === null) {
    return {
      appeared: false,
      clicked: false,
      window: null,
      reason: `等了 ${Math.round(waitMs / 1000)} 秒，没有出现新的窗口：这个菜单项没有问任何问题。`,
      windowsBefore: before.length,
      windowsAfter: listing.length,
    }
  }

  // The dialog is captured by handle: its own frame, nothing of whatever is stacked around it.
  const captured = await screenshot(scratchPath(request.scratchDir, 'confirm'), { handle: dialog.handle, dpi: TRAY_DPI, timeoutMs: request.timeoutMs })
  const image = readPngFile(captured.path)
  const reading = await recogniseImage(captured.path, {
    scale: request.scale ?? 'auto',
    language: request.language,
    timeoutMs: request.timeoutMs,
  })
  const lines = (reading.lines ?? []).map((line) => ({
    text: line.text,
    score: line.score ?? null,
    x: Math.round(line.x),
    y: Math.round(line.y),
    width: Math.round(line.width),
    height: Math.round(line.height),
  }))
  const button = pickConfirmLine(lines, { vocabulary: request.vocabulary, bandPx: request.bandPx })

  const cancelDialog = async () => {
    // Escape is Cancel in an Electron message box as well as a Win32 one; Enter would be the primary
    // button, which is the thing we failed to identify.
    await desktop('key', { Text: '{ESC}' }, { dpi: TRAY_DPI })
    await sleep(request.escapeMs ?? TRAY_TIMINGS.escapeMs)
  }

  if (button === null) {
    await cancelDialog()
    return {
      appeared: true,
      clicked: false,
      window: { handle: dialog.handle, pid: dialog.pid, title: dialog.title, rect: { x: dialog.x, y: dialog.y, width: dialog.width, height: dialog.height } },
      lines: lines.map((line) => line.text),
      shot: captured.path,
      reason: `弹窗里没有任何一行是「是」那一类（词表：${(request.vocabulary ?? CONFIRM_VOCABULARY).join('/')}），已按 Escape 取消，没有乱点。`,
    }
  }

  const at = {
    x: Math.round(Number(captured.x ?? 0) + button.x + button.width / 2),
    y: Math.round(Number(captured.y ?? 0) + button.y + button.height / 2),
  }
  const origin = { x: Number(captured.x ?? 0), y: Number(captured.y ?? 0) }

  // The guard is the helper's own point-ownership check, done in the same coordinate space as the click
  // (which is why this does not go through the core's `click`: that one moves the pointer without
  // pinning the DPI awareness, so on a scaled display it would aim at half the intended distance).
  await desktop('move', { X: at.x, Y: at.y, Duration: 0.05 }, { dpi: TRAY_DPI })
  const owner = await desktop('guard', { X: at.x, Y: at.y, Text: String(dialog.handle) }, { dpi: TRAY_DPI })
  const guard = typeof owner?.value === 'string' ? owner.value : typeof owner === 'string' ? owner : ''
  if (!guard.startsWith('ok')) {
    await cancelDialog()
    return {
      appeared: true,
      clicked: false,
      window: { handle: dialog.handle, pid: dialog.pid, title: dialog.title },
      button: { text: button.text, x: at.x, y: at.y },
      shot: captured.path,
      reason: `拒绝点击：${JSON.stringify(at)} 不属于弹窗 ${dialog.handle}（${guard || '守卫没有返回结果'}），已按 Escape 取消。`,
    }
  }

  await desktop('click', { Button: 'left', Count: 1 }, { dpi: TRAY_DPI })

  // Verified, not assumed: the dialog has to be gone. When the button really does quit the application,
  // every one of its windows goes with it, which also satisfies this.
  const goneDeadline = Date.now() + (request.verifyMs ?? 4000)
  let verified = false
  let remaining = null
  while (Date.now() < goneDeadline) {
    await sleep(request.verifyPollMs ?? 400)
    remaining = await listWindows({ dpi: TRAY_DPI })
    if (!remaining.some((entry) => Number(entry.handle) === Number(dialog.handle))) {
      verified = true
      break
    }
  }

  return {
    appeared: true,
    clicked: true,
    window: { handle: dialog.handle, pid: dialog.pid, title: dialog.title, rect: { x: dialog.x, y: dialog.y, width: dialog.width, height: dialog.height } },
    button: { text: button.text, x: at.x, y: at.y, box: { x: origin.x + button.x, y: origin.y + button.y, width: button.width, height: button.height } },
    lines: lines.map((line) => line.text),
    shot: captured.path,
    image: { width: image.width, height: image.height },
    verified,
    reason: verified ? null : '点了「是」那一行，但弹窗在等待时间内没有消失：它可能没被点中，也可能又开了一个。',
  }
}

/**
 * Read the pointer, so a read-only action can put it back.
 * @param {object} [options] - `{ timeoutMs }`.
 * @returns {Promise<{x: number, y: number}|null>} the pointer, in the tray's coordinate space.
 */
export async function readPointer(options = {}) {
  try {
    const at = await desktop('cursor', {}, { dpi: TRAY_DPI, timeoutMs: options.timeoutMs })
    return Number.isFinite(Number(at.x)) && Number.isFinite(Number(at.y)) ? { x: Number(at.x), y: Number(at.y) } : null
  } catch {
    return null
  }
}

/** Alias kept for symmetry with {@link readPointer}: put the pointer back where it was. */
export async function restorePointer(point, options = {}) {
  if (point === null || point === undefined) return null
  await desktop('move', { X: Math.round(point.x), Y: Math.round(point.y), Duration: 0.02 }, { dpi: TRAY_DPI })
  return point
}

/** Exported for tests: the changed-bounds check used when only a bounding box is wanted. */
export { changedBounds }
