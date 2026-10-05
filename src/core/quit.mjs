/**
 * Quitting an application through its tray icon: match it when the picture is known, look for it when
 * it is not, and remember what the looking found.
 *
 * ## The two ways, and why both are needed
 *
 * The **fast way** is a picture: the application's tray icon is matched inside one capture of the tray
 * area, and the right-click goes where the match is. It costs about two seconds end to end — one
 * capture and four device actions — because it knows where to look before it looks.
 *
 * The **slow way** is the only one that works with no picture: open the notification area, then hover
 * and right-click the icons one at a time until one answers with a menu that names the application.
 * That is the method this family has used since the tray was first automated, it needs no prior
 * knowledge, and it costs tens of seconds — measured here at 52 s for five candidates.
 *
 * They are two halves of one behaviour rather than two features: **the fast way is tried first, and a
 * failure is what triggers the slow way, which then removes the need for itself.** The slow way ends by
 * cutting the icon out of a fresh capture and writing it — with the geometry it measured on the way —
 * into a profile beside it. The next call matches that picture and never looks again.
 *
 * ## The order matters, because the application dies in the middle
 *
 * When the application being quit is the one this code runs inside, everything written after the
 * confirmation click is written by a process that no longer exists. So the learning happens *before*
 * the quit is triggered: the icon is cut and the profile is written while the answer is still known to
 * be coming, and the confirmation button — which can only be measured after the dialog appears — is
 * recorded when a run happens to survive long enough to see it. A profile with everything but the
 * confirmation point is still a working profile: the fast path falls back to the value the built-in
 * carries for the last click, and a wrong point there costs a wasted click, never a wrong one.
 *
 * @module computer-use/core/quit
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import {
  desktop,
  screenshot,
  virtualKeyboardInput,
  virtualMouseInput,
} from './automation.mjs'
import { sharedPath } from './home.mjs'
import { matchTemplate, toPlane } from './match.mjs'
import { normaliseText } from './ocr.mjs'
import { crop, readPngFile, writePngFile } from './png.mjs'
import {
  TRAY_DPI,
  dismissTray,
  findTrayIcon,
  flyoutRegion,
  invokeTrayMenuItem,
  openTrayMenu,
  readPointer,
  restorePointer,
} from './tray.mjs'

/** Raised when a quit cannot be attempted at all, with the reason attached. */
export class QuitError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'QuitError'
  }
}

/** Where the learned profile and template live unless a caller says otherwise. */
export const QUIT_DIR = sharedPath('computer-use', 'tray')

/** The learned profile's file name, inside that directory. */
export const QUIT_PROFILE_FILE = 'quit-profile.json'

/** The learned template's file name, inside that directory. */
export const QUIT_TEMPLATE_FILE = 'tray-icon.png'

/**
 * The profile measured on the machine this plugin was developed on.
 *
 * Every number was read off a real desktop (1760x894 physical, 150% scale, taskbar at the bottom) with
 * the tray tool's own reports and a `permonitorv2` capture — the README's `quit-dsh` section has the
 * measurements. It exists so the first quit on that machine is already fast; a learned profile replaces
 * it wholesale, and a template that does not match sends the call to the slow way, which is what keeps
 * a stale default from being trusted.
 *
 * `scale` is the one number a capture cannot answer: physical ÷ logical, and both come from the OS. It
 * is re-measured on every discovery, so a display-scaling change repairs itself the first time the fast
 * path fails.
 */
export const BUILT_IN_PROFILE = Object.freeze({
  version: 1,
  source: 'built-in',
  scale: 1.5,
  chevron: { x: 1388, y: 864 },
  region: { x: 1280, y: 600, width: 420, height: 300 },
  icon: { x: 1414, y: 794 },
  menuOffset: { x: 131, y: -37 },
  confirm: { x: 958, y: 447 },
  dialog: { x: 640, y: 280, width: 700, height: 360 },
  threshold: 0.9,
  template: null,
})

/** How long to let the menu and the dialog appear before the next click, in milliseconds. */
export const QUIT_WAITS = Object.freeze({ menuMs: 450, dialogMs: 400, highlightFadeMs: 350 })

/** How much of the picture around the icon is kept when a template is cut from a discovery. */
const TEMPLATE_PAD = 6

/**
 * Read a learned profile, if one has been written.
 *
 * A missing or unreadable profile is not an error: it means "nothing has been learned yet", which is
 * the state the slow way exists for.
 *
 * @param {string} dir - the profile directory.
 * @returns {object|null} the profile, or null.
 */
export function readQuitProfile(dir) {
  const file = join(resolve(dir), QUIT_PROFILE_FILE)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Number.isFinite(Number(parsed.scale))) return null
    return { ...parsed, source: parsed.source ?? 'learned', profilePath: file }
  } catch {
    return null
  }
}

/**
 * Write a profile, creating the directory if it is not there yet.
 * @param {string} dir - the profile directory.
 * @param {object} profile - what to write.
 * @returns {string} the path written.
 */
export function writeQuitProfile(dir, profile) {
  const root = resolve(dir)
  mkdirSync(root, { recursive: true })
  const file = join(root, QUIT_PROFILE_FILE)
  writeFileSync(file, `${JSON.stringify({ ...profile, learnedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
  return file
}

/**
 * The picture a profile points at, as pixels.
 *
 * A profile may name a template file (the learned one) or carry none at all (in which case the caller's
 * own image is used). Either way the answer is an image or null — never an exception, which keeps "no
 * picture" on the same path as "the picture did not match".
 *
 * @param {object|null} profile - the profile in force.
 * @param {string} dir - the directory a relative template path resolves against.
 * @param {(path: string) => object} [readPng] - the reader.
 * @returns {{image: object|null, path: string|null}} the template, and where it came from.
 */
export function loadQuitTemplate(profile, dir, readPng = readPngFile) {
  const named = typeof profile?.template === 'string' && profile.template !== '' ? profile.template : null
  if (named === null) return { image: null, path: null }
  const path = isAbsolute(named) ? named : join(resolve(dir), named)
  if (!existsSync(path)) return { image: null, path }
  try {
    return { image: readPng(path), path }
  } catch {
    return { image: null, path }
  }
}

/** Record one thing that happened, with the time it happened. */
function step(timeline, label, note = null) {
  timeline.push({ at: Date.now(), label, note })
}

/** The timeline as offsets from the start, which is what a caller reads. */
function finishTimeline(timeline, startedAt) {
  return timeline.map((entry) => ({ ms: entry.at - startedAt, step: entry.label, note: entry.note }))
}

/** The default seams: the real desktop, unless a test says otherwise. */
function realHooks(hooks = {}) {
  return {
    screenshot: hooks.screenshot ?? screenshot,
    virtualMouseInput: hooks.virtualMouseInput ?? virtualMouseInput,
    virtualKeyboardInput: hooks.virtualKeyboardInput ?? virtualKeyboardInput,
    desktop: hooks.desktop ?? desktop,
    findTrayIcon: hooks.findTrayIcon ?? findTrayIcon,
    invokeTrayMenuItem: hooks.invokeTrayMenuItem ?? invokeTrayMenuItem,
    openTrayMenu: hooks.openTrayMenu ?? openTrayMenu,
    dismissTray: hooks.dismissTray ?? dismissTray,
    readPointer: hooks.readPointer ?? readPointer,
    restorePointer: hooks.restorePointer ?? restorePointer,
    readPng: hooks.readPng ?? readPngFile,
    writePng: hooks.writePng ?? writePngFile,
    now: hooks.now ?? Date.now,
  }
}

/**
 * Quit an application by way of its tray icon.
 *
 * @param {object} request - the quit.
 * @param {string} [request.name] - the application's name as the tray writes it (`DeepSeek Harness`).
 *   The slow way matches tooltips and menu text against it; the fast way does not need it. One of
 *   `name` and a template is required.
 * @param {string} [request.item] - the menu row to choose. Default `退出`.
 * @param {boolean} [request.confirm] - answer the confirmation dialog. Default true.
 * @param {string} [request.dir] - where the profile and template live. Default {@link QUIT_DIR}.
 * @param {object} [request.profile] - a profile to use when none has been learned yet.
 * @param {object} [request.template] - the image to match when the profile names no file.
 * @param {number} [request.threshold] - the match floor. From the profile, else 0.9.
 * @param {boolean} [request.fast] - try the picture first. Default true.
 * @param {boolean} [request.fallback] - look the slow way when the picture fails. Default true.
 * @param {boolean} [request.dryRun] - walk the fast path and stop one click short of confirming,
 *   capturing the dialog as evidence and cancelling it with Escape. Default false.
 * @param {number} [request.budgetMs] - how long the slow way may take. Default 60000.
 * @param {object} [request.hooks] - seams for tests.
 * @returns {Promise<object>} the evidence: attempted, clicked, which way it went, what was learned.
 * @throws {QuitError} when there is neither a name to look for nor a picture to match.
 */
export async function quitApplicationViaTray(request = {}) {
  const hooks = realHooks(request.hooks)
  const startedAt = hooks.now()
  const timeline = []
  const elapsed = () => Math.round(hooks.now() - startedAt)
  const dir = resolve(request.dir ?? QUIT_DIR)
  const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))

  const learned = readQuitProfile(dir)
  const profile = request.profile ?? learned ?? BUILT_IN_PROFILE
  const load = loadQuitTemplate(profile, dir, hooks.readPng)
  // A learned template is a picture of this machine's icon as it is drawn today, so it wins over the
  // caller's default image; the default is what makes the first run fast before anything is learned.
  const template = load.image ?? request.template ?? null
  const threshold = Number.isFinite(request.threshold)
    ? Number(request.threshold)
    : (Number.isFinite(profile.threshold) ? Number(profile.threshold) : 0.9)
  const name = typeof request.name === 'string' && request.name.trim() !== '' ? request.name.trim() : null
  const item = typeof request.item === 'string' && request.item.trim() !== '' ? request.item.trim() : '退出'
  const confirm = request.confirm !== false

  // ------------------------------------------------------------------- fast way: match the picture
  if (request.fast !== false && template !== null && profile.region !== undefined) {
    const scale = Number.isFinite(profile.scale) && profile.scale > 0 ? profile.scale : 1
    const toPointer = (point) => ({ x: Math.round(point.x / scale), y: Math.round(point.y / scale) })
    const capturePath = join(dir, '.look.png')

    const look = async () => {
      const shot = await hooks.screenshot(capturePath, { dpi: TRAY_DPI, region: profile.region })
      step(timeline, 'captured the tray region', `${shot.width}x${shot.height} at ${shot.x},${shot.y}`)
      const found = matchTemplate(hooks.readPng(capturePath), template, { maxMatches: 4 })
      return { best: found.matches[0] ?? null, origin: { x: shot.x, y: shot.y } }
    }

    await hooks.virtualMouseInput('click', { ...toPointer(profile.chevron), button: 'left' })
    step(timeline, 'opened the notification flyout')
    let seen = await look()
    if (seen.best === null || seen.best.score < threshold) {
      // The flyout is light-dismiss: it may already have been open, in which case the click above
      // closed it. One retry, not a loop — a flyout that will not open is a fact, not a retry.
      step(timeline, 'no match in the first look', seen.best === null ? '没有命中' : `最高分 ${seen.best.score.toFixed(3)}`)
      await hooks.virtualMouseInput('click', { ...toPointer(profile.chevron), button: 'left' })
      seen = await look()
    }

    if (seen.best !== null && seen.best.score >= threshold) {
      const centre = {
        x: seen.origin.x + seen.best.pixel.x + Math.round(seen.best.width / 2),
        y: seen.origin.y + seen.best.pixel.y + Math.round(seen.best.height / 2),
      }
      step(timeline, 'icon matched', `physical ${centre.x},${centre.y} score ${seen.best.score.toFixed(3)}`)
      const button = { x: centre.x + (profile.menuOffset?.x ?? 0), y: centre.y + (profile.menuOffset?.y ?? 0) }

      await hooks.virtualMouseInput('click', { ...toPointer(centre), button: 'right' })
      step(timeline, 'right-clicked the icon')
      await sleep(Number.isFinite(profile.waits?.menuMs) ? profile.waits.menuMs : QUIT_WAITS.menuMs)
      await hooks.virtualMouseInput('click', { ...toPointer(button), button: 'left' })
      step(timeline, `chose ${JSON.stringify(item)}`, `${button.x},${button.y}`)
      await sleep(Number.isFinite(profile.waits?.dialogMs) ? profile.waits.dialogMs : QUIT_WAITS.dialogMs)

      const confirmAt = profile.confirm ?? null
      if (request.dryRun === true) {
        // Rehearsal: capture what the two clicks produced, then put the machine back as it was found.
        // Escape is Cancel in an Electron message box, which is what makes this safe to repeat.
        const dialogPath = join(dir, '.dialog.png')
        const shot = await hooks.screenshot(dialogPath, { dpi: TRAY_DPI, region: profile.dialog ?? BUILT_IN_PROFILE.dialog })
        step(timeline, 'dry run: captured the confirmation dialog', dialogPath)
        await hooks.virtualKeyboardInput('key', { key: 'ESC' })
        // Verified, not assumed. A rehearsal that *says* it cancelled while leaving a modal on screen is
        // worse than no rehearsal: that dialog's primary button is the very quit we were avoiding, so one
        // Enter from whoever is sitting in front of the machine would end the application after all.
        const still = await dialogStillThere({ hooks, dir, profile })
        step(
          timeline,
          still.state === 'gone'
            ? 'dry run: cancelled with Escape, nothing was quit'
            : still.state === 'present'
              ? 'dry run: the dialog is still on screen'
              : 'dry run: could not check whether the dialog closed',
          still.why,
        )
        return {
          attempted: true, clicked: false, dryRun: true, mode: 'matched',
          icon: { point: centre, score: seen.best.score, source: learned === null ? 'built-in' : 'learned' },
          item: { at: button }, confirmAt, dialog: dialogPath,
          confirmation: { appeared: true, clicked: false, cancelled: still.state === 'gone' ? true : still.state === 'present' ? false : null },
          ...(still.state === 'gone' ? {} : { reason: `按了 Escape，但没能确认确认框已经取消（${still.why}）——屏幕上可能还留着一个模态框，它的默认按钮正是「退出」。` }),
          learned: { template: load.path, profile: learned?.profilePath ?? null },
          timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
        }
      }

      await hooks.virtualMouseInput('click', { ...toPointer(confirmAt), button: 'left' })
      step(timeline, 'confirmed the quit', `${confirmAt.x},${confirmAt.y}`)
      return {
        attempted: true, clicked: true, mode: 'matched',
        icon: { point: centre, score: seen.best.score, source: learned === null ? 'built-in' : 'learned' },
        item: { at: button }, confirmation: { appeared: true, clicked: true, at: confirmAt },
        learned: { template: load.path, profile: learned?.profilePath ?? null },
        timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
      }
    }

    step(timeline, 'the picture did not match', '转入笨办法找图标')
  } else if (request.fast !== false && template === null) {
    step(timeline, 'no template to match', '转入笨办法找图标')
  }

  // ------------------------------------------------------ slow way: look at every icon in the tray
  if (request.fallback === false) {
    return {
      attempted: true, clicked: false, mode: null,
      reason: '图片没有匹配上，而且这次调用不允许走笨办法',
      timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
    }
  }
  if (name === null) {
    throw new QuitError('quit 需要 name（应用在托盘里的名字）：没有图片可匹配时，笨办法要靠它认图标。')
  }

  const reading = {
    ...(request.scratchDir === undefined ? {} : { scratchDir: request.scratchDir }),
    language: request.language,
    timeoutMs: request.timeoutMs,
  }
  let pointer = null
  try {
    pointer = await hooks.readPointer(reading)
  } catch {
    pointer = null
  }
  const tidyUp = async () => {
    try { await hooks.dismissTray(reading) } catch { /* 收不起来不影响结论 */ }
    if (pointer !== null) {
      try { await hooks.restorePointer(pointer, reading) } catch { /* 同上 */ }
    }
  }

  let found = null
  let searchError = null
  try {
    found = await hooks.findTrayIcon({ ...reading, name, scope: 'both', reveal: true, names: 'auto', maxHovers: 16, maxMenus: 8 })
  } catch (error) {
    searchError = error instanceof Error ? error.message : String(error)
  }
  step(timeline, '笨办法：逐个悬停并右键找图标', `${elapsed()} ms`)

  if (found === null || (found.matches ?? []).length === 0) {
    await tidyUp()
    return {
      attempted: true, clicked: false, mode: 'discovered',
      reason: searchError === null
        ? `托盘里没有名字匹配 ${JSON.stringify(name)} 的图标（可见区与折叠区都找过）`
        : `找图标时出错：${searchError}`,
      searched: summariseSearched(found),
      timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
    }
  }

  const target = found.matches[0]
  const centre = { x: Math.round(target.point.x), y: Math.round(target.point.y) }
  step(timeline, '笨办法找到了图标', `${target.name ?? '(无名)'} at ${centre.x},${centre.y} by ${target.namedBy ?? 'menu'}`)

  // Learn *now*, while the icon is on screen and this process still exists. Everything after this point
  // may be interrupted by the application's own death — the profile on disk is the part that survives.
  const learning = await learnFromDiscovery({ hooks, dir, timeline, sleep, found, target, centre, profile, request, threshold })

  const outcome = await invokeQuietly(hooks, {
    ...reading,
    point: centre,
    layout: found.layout,
    item,
    confirm: request.dryRun === true ? false : confirm,
  })
  step(timeline, `invoked ${JSON.stringify(item)} through the tray tool`, outcome === null ? '没有返回（应用已经退出）' : '返回了')

  if (request.dryRun === true) {
    // The dialog was deliberately left unanswered; Escape cancels it, as in the fast way's rehearsal.
    await hooks.virtualKeyboardInput('key', { key: 'ESC' })
    step(timeline, 'dry run: cancelled the confirmation with Escape')
    await tidyUp()
    return {
      attempted: true, clicked: false, dryRun: true, mode: 'discovered',
      icon: { point: centre, name: target.name ?? null, namedBy: target.namedBy ?? null, source: 'discovered' },
      item: { text: outcome?.item?.text ?? null, at: outcome?.item === undefined ? null : { x: outcome.item.x, y: outcome.item.y } },
      learned: learning,
      searched: summariseSearched(found),
      timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
    }
  }

  if (outcome === null || outcome.clicked !== true) {
    await tidyUp()
    await finishLearning({ hooks, dir, timeline, outcome, learning })
    return {
      attempted: true, clicked: false, mode: 'discovered',
      icon: { point: centre, name: target.name ?? null, namedBy: target.namedBy ?? null, source: 'discovered' },
      reason: outcome === null
        ? '点了菜单项但托盘工具没有返回结果'
        : `菜单里没有匹配 ${JSON.stringify(item)} 的项：${(outcome.candidates ?? []).join(' / ') || '菜单是空的'}`,
      learned: learning,
      searched: summariseSearched(found),
      timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
    }
  }

  // Reached only when the application did not take this process with it — a different application, or a
  // quit that failed after the menu. The dialog's own button position is measured here, because this is
  // the only moment it can be.
  await finishLearning({ hooks, dir, timeline, outcome, learning })
  return {
    attempted: true, clicked: true, mode: 'discovered',
    icon: { point: centre, name: target.name ?? null, namedBy: target.namedBy ?? null, source: 'discovered' },
    item: { text: outcome.item?.text ?? null, at: { x: outcome.item?.x ?? null, y: outcome.item?.y ?? null } },
    menuClosed: outcome.menuClosed ?? null,
    confirmation: outcome.confirmation ?? null,
    learned: learning,
    searched: summariseSearched(found),
    timeline: finishTimeline(timeline, startedAt), elapsedMs: elapsed(),
  }
}

/** The searched inventories, without the captures behind them. */
function summariseSearched(found) {
  return (found?.searched ?? []).map((entry) => ({
    scope: entry.scope,
    candidates: entry.candidates ?? null,
    icons: (entry.icons ?? []).length,
  }))
}

/** Mean absolute luma difference below which two captures of the dialog region count as the same picture. */
const DIALOG_UNCHANGED_MAD = 4

/**
 * Is the confirmation dialog still on screen, after the Escape that was supposed to cancel it?
 *
 * The answer comes from a second capture of the same region compared with the one taken before the
 * Escape. A dialog that closed leaves whatever was behind it — a window full of text — so the two
 * captures differ hugely; a dialog that stayed is the same modal, pixel for pixel apart from the focus
 * ring. The threshold is deliberately generous: this check exists to catch a dialog that is *still
 * there*, and a wrong "still there" is reported loudly rather than acted upon.
 *
 * @param {object} request - `{ hooks, dir, profile }`.
 * @returns {Promise<{state: 'gone'|'present'|'unknown', why: string}>} what the two captures say.
 */
async function dialogStillThere(request) {
  const { hooks, dir, profile } = request
  const region = profile?.dialog ?? BUILT_IN_PROFILE.dialog
  const afterPath = join(dir, '.dialog-after.png')
  try {
    await hooks.screenshot(afterPath, { dpi: TRAY_DPI, region })
  } catch (error) {
    return { state: 'unknown', why: `复核截图没拍成：${error instanceof Error ? error.message : String(error)}` }
  }
  try {
    // `toPlane` answers with `{width, height, values}` — the luma samples are in `values`, and reading
    // the plane itself as an array is how this check first managed to report "gone" for every pair of
    // captures: `undefined.length` made the loop never run, and 0/undefined is NaN, which compares
    // false against the threshold. The test that hands out the *same* picture twice is what caught it.
    const before = toPlane(hooks.readPng(join(dir, '.dialog.png')))
    const after = toPlane(hooks.readPng(afterPath))
    const sizes = `${before.width}x${before.height} vs ${after.width}x${after.height}`
    if (before.values.length === 0 || after.values.length === 0) return { state: 'unknown', why: `截图没有像素（${sizes}）` }
    if (before.values.length !== after.values.length) return { state: 'unknown', why: `两次截图的尺寸不同（${sizes}）` }
    let sum = 0
    for (let index = 0; index < before.values.length; index += 1) {
      sum += Math.abs(before.values[index] - after.values[index])
    }
    const meanDifference = sum / before.values.length
    return meanDifference < DIALOG_UNCHANGED_MAD
      ? { state: 'present', why: `两次截图几乎一模一样（${sizes}，平均差 ${meanDifference.toFixed(2)}/255）` }
      : { state: 'gone', why: `区域内容变了（${sizes}，平均差 ${meanDifference.toFixed(2)}/255）` }
  } catch (error) {
    return { state: 'unknown', why: `读不懂两次截图：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Call the tray tool's menu invocation without letting its failure become this function's failure. */
async function invokeQuietly(hooks, request) {
  try {
    return await hooks.invokeTrayMenuItem(request)
  } catch {
    return null
  }
}

/**
 * Cut the icon out of a fresh capture, measure what the profile needs, and write it.
 *
 * The template is cut while the icon is *known to be on screen* — the discovery has just located it and
 * the flyout is open — because that is the only moment it can be: after the menu item is chosen the
 * flyout is gone, and after the application quits there is nothing left to photograph.
 *
 * @param {object} request - the learning.
 * @returns {Promise<object>} what was written and what could not be measured.
 */
async function learnFromDiscovery(request) {
  const { hooks, dir, timeline, sleep, found, target, centre, profile, request: original, threshold } = request
  const reasons = []
  let templatePath = null
  let profilePath = null
  let scale = Number.isFinite(profile?.scale) ? profile.scale : null
  let menuOffset = null

  const box = target.box ?? { x: centre.x - 8, y: centre.y - 8, width: 16, height: 16 }
  const region = {
    x: Math.max(0, box.x - TEMPLATE_PAD - 4),
    y: Math.max(0, box.y - TEMPLATE_PAD - 4),
    width: box.width + (TEMPLATE_PAD + 4) * 2,
    height: box.height + (TEMPLATE_PAD + 4) * 2,
  }

  // The menu row, measured rather than assumed: open the menu, read it, and take the row that matches
  // the item the caller asked for. Escape closes it again, and the real invocation reopens it.
  try {
    const menu = await hooks.openTrayMenu({ point: centre, layout: found.layout, withEvidence: false })
    const wanted = normaliseText(original.item ?? '退出')
    const row = (menu?.items ?? []).find((entry) => normaliseText(entry.text ?? '').includes(wanted)) ?? null
    if (row !== null) menuOffset = { x: Math.round(row.x - centre.x), y: Math.round(row.y - centre.y) }
    else reasons.push('菜单里没有匹配的行，菜单项偏移沿用旧值')
    await hooks.desktop('key', { Text: '{ESC}' }, { dpi: TRAY_DPI })
    step(timeline, 'measured the menu row', menuOffset === null ? '没有量到' : `${menuOffset.x},${menuOffset.y}`)
  } catch (error) {
    reasons.push(`量菜单行失败：${error instanceof Error ? error.message : String(error)}`)
  }

  // The scale: physical ÷ logical, both read from the OS. Nothing in a capture can answer this.
  try {
    const aware = await hooks.desktop('space', {}, { dpi: TRAY_DPI })
    const unaware = await hooks.desktop('space')
    const physical = Number(aware?.logicalWidth ?? aware?.deviceCapsWidth ?? 0)
    const logical = Number(unaware?.logicalWidth ?? 0)
    if (physical > 0 && logical > 0) {
      scale = Number((physical / logical).toFixed(4))
      step(timeline, 'measured the physical/logical scale', String(scale))
    } else {
      reasons.push('读不出两套桌面尺寸，比例沿用旧值')
    }
  } catch (error) {
    reasons.push(`量比例失败：${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    // Park the pointer away from the icon before photographing it. Windows highlights the tray icon
    // under the pointer, and a template cut from a highlighted icon is a picture of a state the icon is
    // not usually in: measured here, that template then scored below the floor on the next run — the
    // fast path reported "no match" while the flyout was open and the icon was right there — whereas the
    // same icon unhighlighted matches at 1.000. The wait is for the highlight to fade.
    const park = found.layout?.chevron?.point ?? null
    if (park !== null && Number.isFinite(scale) && scale > 0) {
      await hooks.virtualMouseInput('move', { x: Math.round(park.x / scale), y: Math.round(park.y / scale) })
      await sleep(QUIT_WAITS.highlightFadeMs)
      step(timeline, 'parked the pointer away from the icon', `${park.x},${park.y} physical`)
    } else {
      reasons.push('没有可用的展开按钮坐标，没法把指针挪开图标再拍照（模板可能带着悬停高亮）')
    }

    const shot = await hooks.screenshot(join(dir, '.learn.png'), { dpi: TRAY_DPI, region })
    const image = hooks.readPng(shot.path)
    const piece = crop(image, {
      x: Math.max(0, box.x - shot.x - TEMPLATE_PAD),
      y: Math.max(0, box.y - shot.y - TEMPLATE_PAD),
      width: Math.min(image.width, box.width + TEMPLATE_PAD * 2),
      height: Math.min(image.height, box.height + TEMPLATE_PAD * 2),
    })
    // Self-check: the piece has to find itself in the capture it was cut from, at a high score. That
    // catches a degenerate crop — one pixel, or a blank corner — which would otherwise be written as a
    // profile and make every later run look like it had a picture to go on when it did not.
    const selfCheck = piece.width >= 6 && piece.height >= 6
      ? (matchTemplate(image, piece, { maxMatches: 1 }).matches[0]?.score ?? 0)
      : 0
    if (selfCheck < 0.95) {
      reasons.push(`裁出来的模板连自己都找不到（自检 ${selfCheck.toFixed(3)}，${piece.width}x${piece.height}），没有写进档案`)
      step(timeline, 'refused the cut template', `自检 ${selfCheck.toFixed(3)}`)
    } else {
      mkdirSync(dir, { recursive: true })
      templatePath = join(dir, QUIT_TEMPLATE_FILE)
      hooks.writePng(templatePath, piece)
      step(timeline, 'cut the icon out as the new template', `${piece.width}x${piece.height}, 自检 ${selfCheck.toFixed(3)} -> ${templatePath}`)
    }
  } catch (error) {
    reasons.push(`裁模板失败：${error instanceof Error ? error.message : String(error)}`)
  }

  if (templatePath !== null) {
    const flyout = flyoutRegion(found.layout) ?? null
    const nextProfile = {
      version: 1,
      source: 'discovered',
      name: original.name ?? null,
      scale,
      chevron: found.layout?.chevron?.point ?? found.layout?.chevron?.rect ?? profile?.chevron ?? null,
      // The capture region is the flyout's own rectangle when the shell reports one, widened on every
      // side and by another row at the top: the overflow flyout is anchored to the bottom-right corner
      // and grows upwards as icons are added, so a region that fits today's icons is a region that
      // clips tomorrow's. The icon is matched inside this rectangle, so a region that is too small is
      // indistinguishable from an icon that is not there.
      region: flyout === null
        ? { x: Math.max(0, centre.x - 160), y: Math.max(0, centre.y - 280), width: 440, height: 340 }
        : { x: Math.max(0, flyout.x - 30), y: Math.max(0, flyout.y - 90), width: flyout.width + 60, height: flyout.height + 120 },
      icon: centre,
      menuOffset,
      // The confirmation button can only be measured after the dialog has appeared, which is after the
      // application may already be gone. The built-in value is carried until a run survives to refine it.
      confirm: profile?.confirm ?? BUILT_IN_PROFILE.confirm,
      dialog: profile?.dialog ?? BUILT_IN_PROFILE.dialog,
      threshold,
      template: QUIT_TEMPLATE_FILE,
    }
    try {
      profilePath = writeQuitProfile(dir, nextProfile)
      step(timeline, 'wrote the profile the next run will use', profilePath)
    } catch (error) {
      reasons.push(`写档案失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  try {
    rmSync(join(dir, '.learn.png'), { force: true })
  } catch {
    // A dot-prefixed scratch file is ignored by the library listing and by this module either way.
  }

  return { template: templatePath, profile: profilePath, saved: templatePath !== null && profilePath !== null, reasons }
}

/**
 * Record what a *surviving* run learned about the confirmation dialog.
 *
 * This is the second half of the learning, and it only happens when the application did not take this
 * process with it: the dialog's own button position, and its rectangle, come from the tray tool's
 * answer to the question. The profile is rewritten in place, so the next quit can click the button
 * directly instead of relying on the value the built-in carries.
 *
 * @param {object} request - `{ hooks, dir, timeline, outcome, learning }`.
 * @returns {Promise<void>} nothing; the profile on disk is the result.
 */
async function finishLearning({ hooks, dir, timeline, outcome, learning }) {
  const button = outcome?.confirmation?.button ?? null
  const rect = outcome?.confirmation?.window?.rect ?? null
  if (button === null || learning?.profile === null) return
  const current = readQuitProfile(dir)
  if (current === null) return
  const next = {
    ...current,
    confirm: { x: Math.round(button.x), y: Math.round(button.y) },
    dialog: rect === null ? current.dialog : { x: Math.max(0, rect.x - 20), y: Math.max(0, rect.y - 20), width: rect.width + 40, height: rect.height + 40 },
    learnedAt: new Date().toISOString(),
  }
  try {
    writeQuitProfile(dir, next)
    step(timeline, 'refined the confirmation point from the dialog that appeared', `${next.confirm.x},${next.confirm.y}`)
  } catch {
    // The profile written before the quit is still a working profile; this refinement is a bonus.
  }
}
