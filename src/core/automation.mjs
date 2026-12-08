/**
 * Driving a graphical application the way a person does: look at the screen, decide where to
 * act, move the real pointer, and confirm the result by looking again.
 *
 * This exists because Windows message-based automation (`PostMessage`) only reaches controls
 * that read their input from a window message queue. Applications that draw their own interface
 * — browsers, CAD viewports, games, anything on a canvas — read raw device state instead, so the
 * only universal route is genuine system input. Everything here therefore acts on the real
 * desktop.
 *
 * That has two consequences the caller must respect, and this module builds them in:
 *
 *   1. Real input occupies the machine. The user's pointer and keyboard are genuinely in use
 *      while an action runs, so an action must be aimed at a window that has been brought to the
 *      front and verified to be there.
 *   2. Failure is silent. Moving a pointer and clicking always "succeeds"; whether it clicked the
 *      right thing is a separate question. So every call returns what it observed, and
 *      {@link clickText} refuses to click when it cannot find its target rather than clicking
 *      whatever happens to be nearest.
 *
 * Held down by both: the PowerShell helper is the thing that touches the OS, and it is invoked
 * per action so each step is separately recorded and separately failable.
 *
 * @module computer-use/core/automation
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { readPngFile, writePngFile } from './png.mjs'
import { annotateMatches, matchTemplate } from './match.mjs'
import { overlappingText } from './vision.mjs'
import { OcrError, normaliseText, recogniseImage, recogniseViaWinRT } from './ocr.mjs'

const run = promisify(execFile)

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..', '..')

/** The PowerShell helpers that touch the OS. */
export const DESKTOP_SCRIPT = resolve(PLUGIN_ROOT, 'src', 'bin', 'desktop.ps1')
export const OCR_SCRIPT = resolve(PLUGIN_ROOT, 'src', 'bin', 'ocr.ps1')

/**
 * The coordinate space every helper call runs in, unless a caller pins a different one.
 *
 * This is not a preference, it is the difference between two usable tools and a pair that silently
 * disagrees by the scale factor. Measured on this machine (1920x1130 at 120 DPI, i.e. 125%): run
 * DPI-unaware, the helper reports a 1536x904 desktop and `CopyFromScreen` hands back the *physical*
 * top-left 1536x904 corner of the screen -- one-to-one pixels, but only 80% of the screen in each
 * direction, so the window's own controls and the taskbar are outside every capture and therefore
 * invisible to `read`/`find`/`click_text`. The same unaware helper reports `physical` equal to
 * `logical`, claims scale 1:1, and then `move(400,300)` puts the pointer at physical (500,375):
 * read coordinates (physical pixels) and click coordinates (logical) differ by exactly 1.25, with
 * nothing in either number saying so.
 *
 * per-monitor-v2 removes all four faults at once, because then one space is both what the pixels are
 * and what the pointer means. The tray has always pinned this ({@link TRAY_DPI}); this constant is
 * the same pin for everything else, and it is a default rather than a hard rule so an explicit
 * `options.dpi` -- or an action's own `-Dpi` parameter, used by `computer_env {action:"dpi"}` to
 * visit the disagreement on purpose -- still wins.
 */
export const HELPER_DPI = 'permonitorv2'

/**
 * The virtual HID keyboard client, built from `components/vhfkey`.
 *
 * This is the transport that matters, and the only one that is a real device. It is a small console
 * program that opens the driver's device interface and submits HID input reports; Windows then delivers
 * them through the ordinary keyboard stack, exactly as it would a physical keyboard's. Nothing above the
 * HID layer can tell the difference, which is the point — a user-mode injection API can be filtered out
 * or ignored, but a device in the HID stack is the input path.
 *
 * It is also the transport that took the most work to reach: see `components/vhfkey/driver/vhfhid.c` for
 * the four faults that had to be fixed before the driver would load at all.
 */
export const VIRTUAL_HID_CLIENT = resolve(PLUGIN_ROOT, 'components', 'vhfkey', 'out', 'vhfctl.exe')

/**
 * The input transports available.
 *
 * `sendinput`    injects at user level through the Win32 input API. Always present, needs no installation,
 *                and exactly the one a target hardened against synthetic input may ignore. It is also the
 *                only path that carries non-ASCII text.
 * `virtualkbd`   submits HID reports to a virtual keyboard device created by our own driver. Verified by
 *                typing into Notepad and reading the document back, byte for byte.
 * `virtualmouse` does the same for the pointer, positioned absolutely. Verified by moving it and reading the
 *                position back: every requested position landed within a pixel.
 */
export const INPUT_TRANSPORTS = ['sendinput', 'virtualkbd', 'virtualmouse']

/**
 * Which transport to use for each kind of input, in order of preference, and why.
 *
 *   sendinput  first, for both devices. It is part of Windows: it needs no installation, no build, no
 *              administrator and no reboot, so it is the path that is simply there. It is also the only path
 *              that carries non-ASCII text.
 *
 *   the device last. The virtual HID device is a genuinely better transport — it is a real device, so nothing
 *              above the HID layer can treat its input as synthetic, and its absolute positioning measures to
 *              within a pixel — but it is the expensive one to reach: a client that has to be compiled on this
 *              machine (and deleted by any working-tree cleanup, because it is a build product), a kernel
 *              driver that has to be installed, test signing that has to stay on, and a reboot. That cost is
 *              paid when the target actually demands it, not on every call.
 *
 * So the device is the last resort in the automatic order rather than the first choice, and reaching it
 * deliberately means naming it: `transport: "virtualmouse"` or `"virtualkbd"`. A caller that knows the target
 * ignores synthetic input should name it; a caller that does not should let SendInput try first, because when
 * SendInput works the device would have cost an installation to do the same thing.
 *
 * The fall-through still runs both ways: if SendInput throws, the device is tried next, so "last" means last,
 * not "disabled".
 *
 * The honest history is worth keeping, because it is why the order was once the other way round: an earlier
 * conclusion that SendInput could not activate a browser button was wrong, and the real fault was coordinate
 * arithmetic. The transports are chosen for what they cost, not as a fix for a bug that was never theirs.
 */
export const TRANSPORT_PREFERENCE = {
  mouse: ['sendinput', 'virtualmouse'],
  keyboard: ['sendinput', 'virtualkbd'],
}

/**
 * The keyboard transports to try, excluding one already known to be inert.
 *
 * `virtualkbd` reports success for every keystroke whether or not anything arrives, so it cannot be allowed
 * to absorb a request on a machine where the HID stack is not acting on its reports: the caller would believe
 * the text had been typed. Once the pointer canary in {@link verifyVirtualHidInput} has come back negative,
 * the virtual keyboard is dropped from the list — and since it is now the last entry, that leaves SendInput
 * as the only transport — while asking for it by name still fails loudly rather than typing into nothing.
 *
 * With no verdict yet the preference is returned unchanged, so nothing is skipped on a machine where the
 * devices do work.
 *
 * @param {string} [requested] - a transport the caller insisted on, if any.
 * @returns {string[]} transports in the order to try.
 */
function keyboardOrder(requested) {
  const known = virtualHidVerdict !== null && !virtualHidVerdict.works

  // Asked for by name and known to be inert: going ahead would report success for keystrokes that never
  // arrive, which is the exact failure this function exists to prevent. Say so instead.
  if (known && requested === 'virtualkbd') {
    throw new AutomationError(
      `虚拟键盘被显式指定，但已验证它不产生输入：${virtualHidVerdict.reason}`,
    )
  }

  const order = requested ? [requested] : TRANSPORT_PREFERENCE.keyboard
  return known ? order.filter((transport) => transport !== 'virtualkbd') : order
}

/**
 * Send keyboard input through the virtual HID keyboard.
 *
 * The client waits for the driver to accept each report and exits non-zero if any is refused, so a zero
 * exit is a real acknowledgement rather than a request that was queued somewhere. The console window is
 * suppressed: a visible one takes the foreground from the target and the keystrokes then go to the wrong
 * window, which is exactly the trap that made an early verification appear to fail.
 *
 * @param {'type'|'key'|'combo'|'probe'} action - what to send.
 * @param {object} [params] - `{ text, key, modifier }`.
 * @returns {Promise<object>} `{ ok, action, text|key, exitCode }`.
 * @throws {AutomationError} when the client is missing or the device refuses the input.
 */
/**
 * The error a device transport raises when its client binary is missing.
 *
 * Shared by both devices because the cause and the repair are identical, and because this message must not
 * read as "the driver is broken" — the driver is very often fine. The client is a build product that
 * .gitignore excludes, so any working-tree cleanup deletes it while the installed driver stays in the input
 * stack, running. The cheap repair is therefore named first and the expensive one second: only one of them
 * needs a WDK and a reboot, and recommending the wrong one costs both for a file a single compile restores.
 */
function missingClientError() {
  return new AutomationError(
    `虚拟 HID 客户端不存在：${VIRTUAL_HID_CLIENT}。` +
      '它是构建产物（被 .gitignore 排除，不在版本库里），而驱动本身很可能仍已安装并在运行：' +
      '若 sc query vhfhid 报 RUNNING，只需重建客户端 —— ' +
      'powershell -File components/vhfkey/build-client.ps1（不需要 WDK，不需要重装驱动，不需要重启）。' +
      'computer_env {action:"transports"} 会按实际状态给出该走哪一条。',
  )
}

export async function virtualKeyboardInput(action, params = {}, options = {}) {
  if (!existsSync(VIRTUAL_HID_CLIENT)) {
    throw missingClientError()
  }

  let args
  switch (action) {
    case 'probe':
      args = ['probe']
      break
    case 'type':
      if (typeof params.text !== 'string' || params.text.length === 0) {
        throw new AutomationError('type 需要非空的 text')
      }
      args = ['type', params.text]
      break
    case 'key':
      if (typeof params.key !== 'string' || params.key.length === 0) {
        throw new AutomationError('key 需要按键名，例如 ENTER 或 A')
      }
      args = ['key', params.key]
      break
    case 'combo':
      if (typeof params.modifier !== 'string' || typeof params.key !== 'string') {
        throw new AutomationError('combo 需要 modifier 与 key，例如 CTRL 与 A')
      }
      args = ['combo', params.modifier, params.key]
      break
    default:
      throw new AutomationError(`虚拟键盘不支持的动作：${action}`)
  }

  let stdout = ''
  let exitCode = 0
  try {
    const result = await run(VIRTUAL_HID_CLIENT, args, {
      maxBuffer: 4 * 1024 * 1024,
      timeout: options.timeoutMs ?? 60_000,
      windowsHide: true,
      encoding: 'buffer',
    })
    stdout = result.stdout.toString('utf8').replace(/^\uFEFF/, '').trim()
  } catch (error) {
    exitCode = typeof error?.code === 'number' ? error.code : 1
    stdout = (error?.stdout ?? Buffer.alloc(0)).toString('utf8').trim()
    // Exit code 2 is the client's own "device not found", which is a different problem from a rejected
    // report and worth naming so a caller does not look in the wrong place.
    const hint = exitCode === 2 ? '（驱动未安装或设备未启动）' : ''
    throw new AutomationError(`虚拟键盘动作 ${action} 失败：${stdout || '(无输出)'}${hint}`)
  }

  return { ok: true, action, exitCode, detail: stdout || null }
}

/**
 * Can the virtual HID devices actually produce input?
 *
 * Opening a device and sending it a report is not the same as the system acting on that report. A device can
 * be present, started, correctly bound and accepting reports while something above the HID layer declines to
 * act on them — which is the state this machine was left in, and it made every call succeed and nothing
 * happen.
 *
 * The pointer can be checked and a keystroke cannot, but both come from the same driver and the same
 * framework, so the pointer is used as the canary: if it provably does not move, the keyboard's reports are
 * not being acted on either.
 *
 * The check moves the pointer a little and puts it back. That is a visible twitch, so it is only done when a
 * caller asks for it (`video_env probe`) and the verdict is remembered for the process. Nothing else calls it
 * as a side effect.
 *
 * @returns {Promise<{works: boolean, reason: string|null}>} the verdict.
 */
export async function verifyVirtualHidInput() {
  if (virtualHidVerdict !== null) {
    return virtualHidVerdict
  }

  try {
    const origin = await desktop('cursor')
    if (typeof origin?.x !== 'number' || typeof origin?.y !== 'number') {
      virtualHidVerdict = { works: false, reason: 'could not read the pointer position' }
      return virtualHidVerdict
    }

    // A displacement large enough to be unambiguous, but small enough to be a twitch.
    const screen = await desktop('screen').catch(() => null)
    const extentX = screen?.virtualWidth ?? screen?.width ?? 1200
    const extentY = screen?.virtualHeight ?? screen?.height ?? 1000
    const stepX = Math.max(40, Math.round(extentX * 0.06))
    const stepY = Math.max(40, Math.round(extentY * 0.06))
    const targetX = origin.x + stepX < extentX - 20 ? origin.x + stepX : origin.x - stepX
    const targetY = origin.y + stepY < extentY - 20 ? origin.y + stepY : origin.y - stepY

    await virtualMouseInput('move', { x: targetX, y: targetY })
    const moved = await desktop('cursor')
    const arrived = Math.abs(moved.x - targetX) <= 3 && Math.abs(moved.y - targetY) <= 3

    // Put it back regardless, so a caller's view of the desktop is unchanged.
    try {
      await virtualMouseInput('move', { x: origin.x, y: origin.y })
    } catch {
      // The pointer is where it is; the verdict below is what matters.
    }

    virtualHidVerdict = arrived
      ? { works: true, reason: null }
      : {
          works: false,
          reason:
            `指针未移动（请求 ${targetX},${targetY}，停在 ${moved.x},${moved.y}）。` +
            '设备存在并接受报告，但系统未对其作出反应，键盘大概率同样如此。',
        }
    return virtualHidVerdict
  } catch (error) {
    virtualHidVerdict = { works: false, reason: error instanceof Error ? error.message : String(error) }
    return virtualHidVerdict
  }
}

/** Cached verdict from {@link verifyVirtualHidInput}; null until something asks for it. */
let virtualHidVerdict = null

/**
 * Is the virtual keyboard usable right now?
 *
 * The client reports whether it can find and open the device, which the driver may do while not having
 * started — but that is only half the question, and the half that is easy to answer. A keyboard that accepts
 * its reports and types nothing is worse than an absent one, because the caller has no reason to fall back.
 *
 * When the pointer canary has been run and came back negative, this reports unavailable so that callers fall
 * through to a transport that works.
 *
 * @returns {Promise<{available: boolean, reason: string|null}>} availability.
 */
export async function virtualKeyboardAvailable() {
  try {
    await virtualKeyboardInput('probe')
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) }
  }

  if (virtualHidVerdict !== null && !virtualHidVerdict.works) {
    return { available: false, reason: virtualHidVerdict.reason }
  }
  return { available: true, reason: null }
}
/**
 * Send pointer input through the virtual HID mouse.
 *
 * The same client drives both devices; this selects the mouse actions. Positions are absolute screen pixels
 * and the client converts them to the 0..32767 range the device's descriptor declares, so a caller works in
 * the same coordinates it uses everywhere else.
 *
 * The client refuses to run a move whose result it cannot confirm and exits non-zero on a rejected report, so
 * a resolved promise means the device accepted the input rather than that a request was queued.
 *
 * @param {'probe'|'move'|'click'|'dblclick'|'down'|'up'|'scroll'} action - what to send.
 * @param {object} [params] - `{ x, y, button, count, notches }`.
 * @returns {Promise<object>} `{ ok, action, exitCode }`.
 * @throws {AutomationError} when the client is missing or the device refuses the input.
 */
export async function virtualMouseInput(action, params = {}, options = {}) {
  if (!existsSync(VIRTUAL_HID_CLIENT)) {
    throw missingClientError()
  }

  const args = []
  switch (action) {
    case 'probe':
      args.push('probe')
      break
    case 'move':
      if (!Number.isFinite(params.x) || !Number.isFinite(params.y)) {
        throw new AutomationError('move 需要数字的 x 与 y')
      }
      args.push('move', String(Math.round(params.x)), String(Math.round(params.y)))
      break
    case 'click':
    case 'dblclick':
      args.push(action)
      if (Number.isFinite(params.x) && Number.isFinite(params.y)) {
        args.push(String(Math.round(params.x)), String(Math.round(params.y)))
      }
      if (params.button !== undefined) args.push('--button', String(params.button))
      if (Number.isFinite(params.count) && params.count > 1) args.push('--count', String(Math.round(params.count)))
      break
    case 'down':
    case 'up':
      args.push(action)
      if (params.button !== undefined) args.push(String(params.button))
      break
    case 'scroll':
      if (!Number.isFinite(params.notches)) {
        throw new AutomationError('scroll 需要数字的 notches')
      }
      args.push('scroll', String(Math.round(params.notches)))
      break
    default:
      throw new AutomationError(`虚拟鼠标不支持的动作：${action}`)
  }

  let stdout = ''
  try {
    const result = await run(VIRTUAL_HID_CLIENT, args, {
      maxBuffer: 4 * 1024 * 1024,
      timeout: options.timeoutMs ?? 60_000,
      windowsHide: true,
      encoding: 'buffer',
    })
    stdout = result.stdout.toString('utf8').replace(/^\uFEFF/, '').trim()
  } catch (error) {
    const exitCode = typeof error?.code === 'number' ? error.code : 1
    stdout = (error?.stdout ?? Buffer.alloc(0)).toString('utf8').trim()
    const stderr = (error?.stderr ?? Buffer.alloc(0)).toString('utf8').trim()
    const hint = exitCode === 2 ? '（驱动未安装，或鼠标设备未启动）' : ''
    throw new AutomationError(`虚拟鼠标动作 ${action} 失败：${stderr || stdout || '(无输出)'}${hint}`)
  }

  return { ok: true, action, detail: stdout || null }
}

/**
 * Is the virtual mouse usable right now?
 *
 * The client reports whether it can open the mouse device — the driver can be installed and the node present
 * while the interface is not created, and only opening it tells the two apart.
 *
 * That is not the whole question, though. A device can be openable and accepting reports while the system
 * declines to act on them, which is indistinguishable from success at this level. When the pointer canary
 * has been run, its verdict is folded in so the answer means "it works" rather than "it answered".
 *
 * @returns {Promise<{available: boolean, reason: string|null}>} availability.
 */
export async function virtualMouseAvailable() {
  try {
    const result = await virtualMouseInput('probe')
    // The probe reports both devices; the mouse is available only if it says so.
    const openable = typeof result.detail === 'string' && /mouse=yes/.test(result.detail)
    if (!openable) {
      return { available: false, reason: 'the client did not report a mouse device' }
    }
    if (virtualHidVerdict !== null && !virtualHidVerdict.works) {
      return { available: false, reason: virtualHidVerdict.reason }
    }
    return { available: true, reason: null }
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Is the vhfhid kernel service installed, and is it running?
 *
 * The client binary and the driver are separate halves with separate lifetimes, and the plugin used to know
 * only about the client. That made the failure that stranded this repo invisible: the client — a gitignored
 * build product — was deleted by a cleanup, so both device transports reported unavailable and the driver,
 * installed and running and perfectly usable, was indistinguishable from a broken one.
 *
 * This answers the other half. It costs a process spawn, so callers ask only when the client is missing:
 * that is the single state where the answer changes what should be done, and a healthy machine pays nothing.
 *
 * @returns {Promise<{installed: boolean, running: boolean, state: string}>} the driver verdict.
 */
export async function virtualHidDriverState() {
  try {
    const { stdout } = await run('sc.exe', ['query', 'vhfhid'], {
      encoding: 'buffer',
      timeout: 15_000,
      windowsHide: true,
    })
    return classifyDriverQuery(stdout.toString('utf8'), 0)
  } catch (error) {
    // `sc query` writes its complaint to stderr and exits 1060 when the service does not exist, so the
    // failing path is the one carrying the answer for a machine that never had the driver installed.
    const stdout = (error?.stdout ?? Buffer.alloc(0)).toString('utf8')
    const stderr = (error?.stderr ?? Buffer.alloc(0)).toString('utf8')
    const code = typeof error?.code === 'number' ? error.code : null
    return classifyDriverQuery(`${stdout}\n${stderr}`, code)
  }
}

/**
 * Read `sc query vhfhid` output into a driver verdict.
 *
 * Pure, so the parsing can be tested against real captured output. It earns that: this branch decides which
 * repair a caller is told to run, and the two repairs differ by a WDK download and a machine restart.
 *
 * @param {string} text - combined stdout and stderr of `sc query vhfhid`.
 * @param {number|string|null} [exitCode] - its exit code, when one was observed.
 * @returns {{installed: boolean, running: boolean, state: string}} the verdict.
 */
export function classifyDriverQuery(text, exitCode = null) {
  const body = typeof text === 'string' ? text : ''
  const match = /STATE\s*:\s*\d+\s+([A-Z_]+)/i.exec(body)
  if (match) {
    const state = match[1].toUpperCase()
    return { installed: true, running: state === 'RUNNING', state }
  }
  // 1060 is ERROR_SERVICE_DOES_NOT_EXIST, the honest answer for a machine that never had the driver.
  if (exitCode === 1060 || /\b1060\b/.test(body)) {
    return { installed: false, running: false, state: 'absent' }
  }
  return { installed: false, running: false, state: 'unknown' }
}

/**
 * Which repair a caller with no client binary should be told to run.
 *
 * The two repairs are not interchangeable and the difference is a reboot:
 *
 *   the client alone   a 54 KB console program compiled against the Windows SDK. Rebuilding it needs no WDK,
 *                      no driver reinstall and no reboot — the installed driver is already in the input stack
 *                      and its device interface does not change when the client does.
 *
 *   the driver too     a kernel driver that must be built against the WDK, packaged, signed, installed and
 *                      then loaded at boot. This one genuinely needs the reboot.
 *
 * Recommending the second when only the first is missing costs a WDK download, a signed-driver install and a
 * restart to recover a file one compile would have restored — which is exactly what happened here. Hence a
 * pure function with tests, rather than a sentence hard-coded at the point of failure.
 *
 * @param {{installed: boolean, running: boolean, state: string}} driver - from {@link virtualHidDriverState}.
 * @returns {{scope: string, summary: string, steps: string[]}} the repair to recommend.
 */
export function virtualHidRemedy(driver) {
  const componentDir = 'components/vhfkey'
  const verify = 'computer_env {action:"verify_pointer"}   # 唯一能证明设备真的产生了输入的一步'
  const state = driver?.state ?? 'unknown'

  if (driver?.installed === true && driver?.running === true) {
    return {
      scope: 'client',
      summary:
        '驱动已安装并在运行（sc query vhfhid = RUNNING），缺的只有客户端：它是构建产物，不在版本库里，' +
        '一次工作区清理就会删掉它。重建客户端不需要 WDK，不需要重装驱动，也不需要重启。',
      steps: [
        'computer_env {action:"build"}   # 让 DSH 触发编译；不需要 WDK，不需要重装驱动，不需要重启',
        `powershell -File ${componentDir}/build-client.ps1   # 同一条路的手工等价写法`,
        verify,
      ],
    }
  }

  if (driver?.installed === false && state === 'absent') {
    return {
      scope: 'driver+client',
      summary: '虚拟 HID 驱动从未安装，客户端也不存在：两者都要装，而且装完驱动必须重启。',
      steps: [
        'computer_env {action:"build", scope:"driver"}   # 让 DSH 触发编译（需要 WDK）',
        `powershell -File ${componentDir}/build.ps1   # 手工等价写法：构建驱动与客户端，需要 WDK`,
        `powershell -File ${componentDir}/clean-install.ps1   # 先删驱动包再装，否则旧设备节点删不掉`,
        '重启：已安装的驱动要重启后才进入输入栈',
        verify,
      ],
    }
  }

  return {
    scope: 'driver',
    summary: `驱动服务已注册但当前不可用（state=${state}）：先让驱动跑起来，客户端是第二步。`,
    steps: [
      'sc query vhfhid   # 确认状态；STOPPED 时先试 sc start vhfhid',
      `powershell -File ${componentDir}/clean-install.ps1   # 仍起不来就重装驱动包，需要 WDK`,
      '重启：已安装的驱动要重启后才进入输入栈',
      'computer_env {action:"build"}   # 驱动起来后补客户端，这一步不需要 WDK',
      verify,
    ],
  }
}

/* ============================================================================================ */
/* Compiling the device channel's halves, and reporting what this machine is missing to do it    */
/* ============================================================================================ */

/**
 * The script that builds the user-mode client — and only that. Needs a compiler and the Windows SDK.
 */
export const BUILD_CLIENT_SCRIPT = resolve(PLUGIN_ROOT, 'components', 'vhfkey', 'build-client.ps1')

/** The script that builds the driver package as well, which additionally needs the WDK. */
export const BUILD_SCRIPT = resolve(PLUGIN_ROOT, 'components', 'vhfkey', 'build.ps1')

/** The driver package the full build produces, and the evidence that it succeeded. */
export const DRIVER_PACKAGE = resolve(PLUGIN_ROOT, 'components', 'vhfkey', 'driver', 'vhfhid.sys')

/**
 * The prefix the build script puts on its machine-readable environment report.
 *
 * The report is how "it did not build" becomes "here is what this machine is missing": the script checks
 * every requirement before compiling anything, and exits 3 with this line rather than letting the compiler
 * fail on the first missing header. A caller parsing compiler output would learn that a file is absent, not
 * which of several Microsoft packages provides it.
 */
export const ENVIRONMENT_GAPS_MARKER = 'VHF_ENVIRONMENT_GAPS'

/**
 * What each environment gap means, and what closes it.
 *
 * The build script reports gap ids; the explanation lives here. The split is deliberate. That script has to
 * stay readable by Windows PowerShell 5.1 without a BOM — it is the recovery path, and a stripped BOM is
 * exactly what silently breaks such a script — which rules out putting Chinese text in it. And a table of what
 * is missing and what installs it is worth testing, which means living in the tested module rather than in a
 * `throw` statement.
 */
const ENVIRONMENT_GAP_HELP = {
  compiler: {
    what: 'MSVC x64 编译器与链接器（cl.exe 与同目录的 link.exe）',
    fix: '安装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载。本机的编译器在 C:\\BuildTools 下。',
  },
  'sdk-include': {
    what: 'Windows SDK 头文件（windows.h、setupapi.h、initguid.h）',
    fix: '安装 Windows SDK 10.0.26100.0。只要 SDK，不需要 WDK。',
  },
  'sdk-lib': {
    what: 'Windows SDK 库（setupapi.lib、ucrt.lib）',
    fix: 'SDK 的库组件没装上：在同一个安装器里勾选桌面 C++ 的库，或重装 SDK 并保留库组件。',
  },
  'vc-include': {
    what: 'MSVC 头文件目录（UCRT 与 STL 头）',
    fix: 'Build Tools 的 C++ 组件不完整：重跑 Build Tools 安装器并勾选 C++ 生成工具。',
  },
  'msvc-lib': {
    what: 'MSVC 库目录（libcmt.lib 所在处）',
    fix: '同上：Build Tools 缺少 C++ 运行时库组件。',
  },
  wdk: {
    what: 'WDK 包（内核头文件、KMDF 版本表、vhfkm.lib）',
    fix: '只有构建驱动才需要它，构建客户端不需要。驱动已安装并在运行时完全不必构建：用 computer_env {action:"build"} 的默认 scope 重建客户端即可。要重装驱动才需要把 WDK 放到 vendor/wdk/dl/wdk.nupkg。',
  },
}

/**
 * Turn one gap id from the build script into what is missing and what installs it.
 *
 * An unknown id degrades to a generic entry rather than throwing: a build script that gains a new check must
 * not make this action crash on a machine that is merely missing something.
 *
 * @param {{id?: string, looked?: string}} gap - one entry from the build script's report.
 * @returns {{id: string, what: string, fix: string, looked: string|null}} the explanation.
 */
export function describeEnvironmentGap(gap) {
  const id = typeof gap?.id === 'string' && gap.id !== '' ? gap.id : 'unknown'
  const help = ENVIRONMENT_GAP_HELP[id] ?? {
    what: `构建脚本报告的环境缺口：${id}`,
    fix: '这条缺口还没有对应的说明；detail 里有脚本的原始输出。请把它补进 ENVIRONMENT_GAP_HELP。',
  }
  return {
    id,
    what: help.what,
    fix: help.fix,
    looked: typeof gap?.looked === 'string' && gap.looked !== '' ? gap.looked : null,
  }
}

/**
 * Read the build script's environment report out of its output.
 *
 * Pure, so the shape a caller acts on can be tested without a compiler and without a machine that is missing
 * one. Returns null when there is no report at all — which is a different thing from a report saying nothing
 * is missing, and the caller treats the two differently.
 *
 * @param {string} text - the build script's combined output.
 * @returns {{ready: boolean, gaps: object[], driverReady: boolean, driverGaps: object[]}|null} the report.
 */
export function parseEnvironmentGaps(text) {
  const body = typeof text === 'string' ? text : ''
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '').trim()
    if (!line.startsWith(ENVIRONMENT_GAPS_MARKER)) continue

    let parsed = null
    try {
      parsed = JSON.parse(line.slice(ENVIRONMENT_GAPS_MARKER.length).trim())
    } catch {
      return null
    }
    const explained = (list) => (Array.isArray(list) ? list.map(describeEnvironmentGap) : [])
    return {
      ready: parsed?.ready === true,
      gaps: explained(parsed?.gaps),
      driverReady: parsed?.driverReady === true,
      driverGaps: explained(parsed?.driverGaps),
    }
  }
  return null
}

/** The tail of a long build log: enough to diagnose, small enough to return. */
function tailText(text, limit = 4000) {
  const clean = typeof text === 'string' ? text.replace(/\uFEFF/g, '').trim() : ''
  return clean.length <= limit ? clean : `…（已截断）\n${clean.slice(-limit)}`
}

/**
 * Run a build script and return its output instead of throwing on a non-zero exit.
 *
 * These scripts report their failures as data — a missing toolchain exits 3 with a structured report — so a
 * non-zero exit is a result, not an exception. `execFile` rejects on one, which is why this does not simply
 * await it.
 */
async function runBuildScript(script, options = {}) {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script]
  try {
    const result = await run('powershell.exe', args, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: options.timeoutMs ?? 300_000,
      windowsHide: true,
      encoding: 'buffer',
    })
    return { exitCode: 0, text: `${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}` }
  } catch (error) {
    const stdout = (error?.stdout ?? Buffer.alloc(0)).toString('utf8')
    const stderr = (error?.stderr ?? Buffer.alloc(0)).toString('utf8')
    return { exitCode: typeof error?.code === 'number' ? error.code : 1, text: `${stdout}\n${stderr}` }
  }
}

/**
 * Build the user-mode client the device transports submit reports through.
 *
 * This is the compile half of reaching the device channel, and the reason it is a tool action rather than a
 * sentence telling the reader to run a script: the client is a gitignored build product, so any working-tree
 * cleanup deletes it while the installed driver keeps running, and the repair has to be something the agent
 * can actually execute.
 *
 * It needs no WDK, no administrator and no reboot. What it can need is a compiler and the Windows SDK, and
 * when those are absent it returns them as gaps rather than as a compiler error.
 *
 * @param {object} [options] - `{ timeoutMs }`.
 * @returns {Promise<object>} `{ ok, reason, exitCode, clientPresent, built, gaps, driverGaps, driver, detail }`.
 * @throws {AutomationError} when the build script itself is missing.
 */
export async function buildVirtualHidClient(options = {}) {
  if (!existsSync(BUILD_CLIENT_SCRIPT)) {
    throw new AutomationError(`找不到客户端构建脚本：${BUILD_CLIENT_SCRIPT}`)
  }

  const { exitCode, text } = await runBuildScript(BUILD_CLIENT_SCRIPT, options)
  const environment = parseEnvironmentGaps(text)
  const clientPresent = existsSync(VIRTUAL_HID_CLIENT)
  const base = {
    exitCode,
    clientPresent,
    gaps: environment?.gaps ?? [],
    driverGaps: environment?.driverGaps ?? [],
    detail: tailText(text),
  }

  // A gap report is a diagnosis, not a crash: the script exits 3 without compiling precisely so this can be
  // returned as an answer the caller acts on.
  if (environment !== null && !environment.ready) {
    return { ...base, ok: false, reason: 'environment', built: null }
  }
  if (exitCode !== 0 || !clientPresent) {
    return { ...base, ok: false, reason: 'compile-failed', built: null }
  }

  return {
    ...base,
    ok: true,
    reason: null,
    built: VIRTUAL_HID_CLIENT,
    // The build proves the client compiles and can open the device interface; only the driver's own state
    // says whether there was an interface to open. Asked after a successful build, never before one.
    driver: await virtualHidDriverState(),
  }
}

/**
 * Build the driver package as well as the client.
 *
 * Only the compile happens here. Installing a kernel driver needs an administrator, changes the boot
 * configuration for test signing and ends in a reboot, so it stays outside these tools and is reported as the
 * remaining manual step. That distinction is the whole reason this is a separate function from the client
 * build: the client can be recovered from nothing, the driver cannot.
 *
 * @param {object} [options] - `{ timeoutMs }`.
 * @returns {Promise<object>} `{ ok, exitCode, package, clientPresent, detail }`.
 * @throws {AutomationError} when the build script is missing.
 */
export async function buildVirtualHidDriver(options = {}) {
  if (!existsSync(BUILD_SCRIPT)) {
    throw new AutomationError(`找不到驱动构建脚本：${BUILD_SCRIPT}`)
  }

  const { exitCode, text } = await runBuildScript(BUILD_SCRIPT, options)
  const sysPresent = existsSync(DRIVER_PACKAGE)
  return {
    ok: exitCode === 0 && sysPresent,
    exitCode,
    package: sysPresent ? DRIVER_PACKAGE : null,
    clientPresent: existsSync(VIRTUAL_HID_CLIENT),
    detail: tailText(text),
  }
}

/**
 * The offset from a window's own corner to its content area, in screen pixels.
 *
 * A browser reports element positions in client coordinates, which start at the content area rather
 * than at the window frame: below the title bar, the tab strip and the address bar, and inside the
 * window border. Client coordinates are therefore not screen coordinates.
 *
 * This value is NOT a constant, and treating it as one is what cost several rounds here. Measured at
 * two window positions on this machine:
 *
 *   window at (0,0)    →  content origin (11, 80)
 *   window at (24,24)  →  content origin (35,104)
 *
 * The horizontal term tracks the window position while the vertical one does not, so composing the
 * window position with a fixed chrome height does not describe reality. {@link measureContentOffset}
 * measures it instead of deriving it.
 *
 * The measurement that finally worked is indirect and worth repeating: click a series of points and
 * have the application report the client coordinate of each click. The difference between where a
 * click was aimed and where the application says it arrived is the content origin. Here it came back
 * identical across five clicks — (35,104) — which is what made it trustworthy after several
 * confidently wrong derivations.
 */
export const CONTENT_OFFSET = { x: 11, y: 80 }

/**
 * Convert a client coordinate reported by a window into a screen coordinate.
 *
 * The window's position and the content offset are separate arguments because conflating them is a
 * mistake with no visible symptom: adding the window position twice aims every click one
 * window-origin too far down and right, the click is still delivered, and it simply lands on
 * something else.
 *
 * @param {{x: number, y: number}} windowOrigin - the window's position on screen.
 * @param {{x: number, y: number}} client - the client coordinate.
 * @param {{x: number, y: number}} [offset] - content offset within the window; defaults to {@link CONTENT_OFFSET}.
 * @returns {{x: number, y: number}} the screen coordinate.
 */
export function clientToScreen(windowOrigin, client, offset = CONTENT_OFFSET) {
  return {
    x: Math.round(windowOrigin.x + offset.x + client.x),
    y: Math.round(windowOrigin.y + offset.y + client.y),
  }
}

/**
 * Convert a screen coordinate into the client coordinate a window would report for it.
 * @param {{x: number, y: number}} windowOrigin - the window's position on screen.
 * @param {{x: number, y: number}} screen - the screen coordinate.
 * @param {{x: number, y: number}} [offset] - content offset within the window; defaults to {@link CONTENT_OFFSET}.
 * @returns {{x: number, y: number}} the client coordinate.
 */
export function screenToClient(windowOrigin, screen, offset = CONTENT_OFFSET) {
  return {
    x: Math.round(screen.x - windowOrigin.x - offset.x),
    y: Math.round(screen.y - windowOrigin.y - offset.y),
  }
}

/**
 * Measure a window's content offset by clicking a known client point and asking the application
 * where the click arrived.
 *
 * The offset cannot be assumed, because chrome height varies; it can be measured in one click. The
 * provisional value is used to place the click, and the difference between where it was aimed and
 * where the application says it landed is the correction.
 *
 * The same click doubles as a liveness check on the whole path, so a measurement failure and a
 * broken input path are distinguishable: no reported arrival means the click did not reach the
 * application, which is a different problem from a wrong offset.
 *
 * @param {number} handle - the window to measure.
 * @param {{x: number, y: number}} clientPoint - a point whose client coordinate is known.
 * @param {object} options - `{ provisional, readArrival, settleMs, move, click }`.
 * @returns {Promise<{offset: {x: number, y: number}, arrived: {x: number, y: number}, aim: {x: number, y: number}, window: object}>} the measurement.
 * @throws {AutomationError} when the window is missing or the click is not observed.
 */
export async function measureContentOffset(handle, clientPoint, options = {}) {
  const window = await windowByHandle(handle)
  if (window === null) throw new AutomationError(`找不到句柄为 ${handle} 的窗口`)
  const windowOrigin = { x: window.x, y: window.y }
  const provisional = options.provisional ?? CONTENT_OFFSET
  const aim = clientToScreen(windowOrigin, clientPoint, provisional)

  const move = options.move ?? ((point) => desktop('move', { X: point.x, Y: point.y, Duration: 0.05 }))
  const press = options.click ?? ((point) => desktop('click', { X: point.x, Y: point.y, Button: 'left', Count: 1 }))
  await move(aim)
  await press(aim)
  await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? 700))

  const arrived = await options.readArrival()
  if (arrived === null || arrived === undefined) {
    throw new AutomationError(
      '点击已发出，但目标应用没有报告落点，无法反解内容区偏移。' +
        '需要应用能把点击坐标读回来（浏览器可以监听 click 事件读 clientX/clientY）。',
    )
  }
  return {
    offset: { x: aim.x - windowOrigin.x - arrived.x, y: aim.y - windowOrigin.y - arrived.y },
    arrived,
    aim,
    window: { x: window.x, y: window.y, width: window.width, height: window.height },
  }
}

/**
 * The pointer's hotspot offset, in device pixels.
 *
 * A click is delivered at the pointer's hotspot, which is the tip of the arrow rather than its
 * centre. Measured here as negligible compared with the content offset above, and kept separate so
 * that a machine which does need a correction can apply one without touching the window maths.
 */
export const POINTER_HOTSPOT = { x: 0, y: 0 }

/** Raised when an automation step cannot be carried out. */
export class AutomationError extends Error {
  constructor(message, code = null) {
    super(message)
    this.name = 'AutomationError'
    // A stable identifier the caller can branch on. The message is for a human and its wording
    // changes; this does not. An error raised where no better code is known carries none, and the
    // caller is expected to treat that as "failed, reason not classified" rather than guess.
    this.code = code
  }
}

/**
 * Invoke the desktop helper.
 *
 * A parameter whose value is the empty array is passed as a bare switch rather than as a pair, which is
 * how the helper's own `[switch]` parameters are spelled on a command line. Without that, a switch has
 * to be modelled as a string parameter, and the two are not the same thing: PowerShell refuses the
 * string `"true"` for a boolean and accepts it for a string, so the wrong model fails in a way that
 * looks like a caller error.
 *
 * @param {string} action - the helper's action name.
 * @param {object} [params] - parameters, mapped onto the helper's switches. `[]` means a bare switch.
 * @param {object} [options] - `{ timeoutMs, dpi }`. `dpi` pins the helper's DPI awareness for this one
 *   call, which is the only way a caller can say which space it means: an unaware helper reports the
 *   scaled desktop while its captures come back in physical pixels, so on a scaled display the two can
 *   disagree by the scale factor with nothing in either number saying so.
 * @returns {Promise<object>} the parsed JSON result.
 * @throws {AutomationError} when the helper is missing or the step fails.
 */
export async function desktop(action, params = {}, options = {}) {
  if (!existsSync(DESKTOP_SCRIPT)) {
    throw new AutomationError(`找不到桌面自动化脚本：${DESKTOP_SCRIPT}`)
  }
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', DESKTOP_SCRIPT, '-Action', action]
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value) && value.length === 0) {
      args.push(`-${key}`)
      continue
    }
    args.push(`-${key}`, String(value))
  }
  // Last, so it cannot be shadowed by a `Dpi` key in `params`: the awareness belongs to the call, not
  // to the action's arguments. An explicit `options.dpi` wins; so does an action's own `-Dpi`
  // parameter, which is how `computer_env {action:"dpi"}` asks for a specific space to inspect;
  // otherwise the call runs in HELPER_DPI, so captures and input are in one space by default.
  const hasParamDpi = Object.prototype.hasOwnProperty.call(params, 'Dpi') && String(params.Dpi ?? '') !== ''
  const pinnedDpi = typeof options.dpi === 'string' && options.dpi !== ''
    ? options.dpi
    : hasParamDpi
      ? null
      : HELPER_DPI
  if (pinnedDpi !== null) args.push('-Dpi', pinnedDpi)

  try {
    const { stdout } = await run('powershell.exe', args, {
      maxBuffer: 32 * 1024 * 1024,
      timeout: options.timeoutMs ?? 60_000,
      windowsHide: true,
      encoding: 'buffer',
    })
    const text = decodePowerShell(stdout)
    if (text === '') throw new AutomationError(`桌面动作 ${action} 没有返回任何内容`)
    try {
      return JSON.parse(text)
    } catch {
      // Some actions answer with a bare string rather than an object.
      return { value: text }
    }
  } catch (error) {
    if (error instanceof AutomationError) throw error
    // An error whose body is empty is worse than no error: the caller cannot tell a helper that
    // never started from one that hung, timed out, or died with its output on a stream nobody read.
    // That exact hole was hit in the field — `桌面动作 screenshot 失败：` with nothing after the
    // colon, on a machine where the capture path had stopped producing frames — so the message now
    // always carries the exit code, whether the child was killed, and how much stderr/stdout there
    // was. The cause text is still whatever the helper said; this only makes its absence legible.
    const stderr = String(error?.stderr ?? '').trim()
    const stdout = String(error?.stdout ?? '').trim()
    const detail = (stderr || stdout || String(error?.message ?? error)).trim()
    const facts = []
    if (typeof error?.code === 'number') facts.push(`exit ${error.code}`)
    else if (typeof error?.code === 'string') facts.push(error.code)
    if (error?.killed === true) facts.push('killed')
    if (error?.signal) facts.push(`signal ${error.signal}`)
    facts.push(`stderr ${stderr.length}B`, `stdout ${stdout.length}B`)
    const context = `[${facts.join(' · ')}]`
    throw new AutomationError(
      detail === ''
        ? `桌面动作 ${action} 失败：${context}（helper 没有输出任何正文；停在这里，不要把它读成"动作成功但没有内容"）`
        : `桌面动作 ${action} 失败：${detail.slice(0, 400)} ${context}`,
    )
  }
}

/**
 * Decode a helper's stdout as UTF-8 and strip a byte-order mark.
 *
 * Every helper sets [Console]::OutputEncoding to UTF-8, but decoding here is still explicit
 * because the failure is silent and expensive: without it, Chinese read from the screen arrives as
 * replacement characters, JSON still parses, and every text lookup simply finds nothing. That
 * exact bug cost several rounds before it was traced.
 *
 * @param {Buffer|string} stdout - the captured output, ideally as a Buffer.
 * @returns {string} the decoded text, trimmed.
 */
function decodePowerShell(stdout) {
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout)
  return text.replace(/^\uFEFF/, '').trim()
}

/**
 * Read text off an image, with positions.
 *
 * Two engines stand behind this: the installed offline engine when there is one, and Windows'
 * own recogniser otherwise. The choice matters because the Windows recogniser, on a real
 * screenshot of this project's window, read `TypeScript` as `TvpeScript` and `执行` as `执 彳 亍`
 * — accurate enough to find a button labelled in large type, not accurate enough to trust.
 *
 * The positions are what make this useful for automation rather than just reporting: a label can
 * be found and clicked without the caller knowing any coordinates in advance.
 *
 * @param {string} imagePath - the PNG to read.
 * @param {object} [options] - `{ region, scale, language, engine, timeoutMs }`. `engine` is
 *   `auto` (the offline engine, falling back to Windows), `local`, or `winrt`.
 * @returns {Promise<{language: string|null, engine: string, lineCount: number, elapsedMs: number, lines: {text: string, x: number, y: number, width: number, height: number}[]}>} recognised lines.
 * @throws {AutomationError} when OCR cannot run.
 */
export async function ocr(imagePath, options = {}) {
  if (!existsSync(imagePath)) throw new AutomationError(`OCR 的输入图片不存在：${imagePath}`)

  const engine = options.engine ?? 'auto'
  const settings = {
    region: options.region,
    scale: options.scale ?? 'auto',
    language: options.language,
    timeoutMs: options.timeoutMs,
    config: options.config ?? {},
  }
  /** One shape for both engines: callers only ever read these five fields. */
  const shape = (result) => ({
    language: result.language ?? null,
    engine: result.engine,
    lineCount: result.lines.length,
    elapsedMs: result.elapsedMs,
    lines: result.lines,
  })

  try {
    if (engine === 'winrt') return shape(await recogniseViaWinRT(imagePath, settings))
    return shape(await recogniseImage(imagePath, settings))
  } catch (error) {
    if (engine === 'local' || !(error instanceof OcrError)) {
      throw error instanceof AutomationError
        ? error
        : new AutomationError(`OCR 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return shape(await recogniseViaWinRT(imagePath, settings))
  }
}

/**
 * Capture the screen, or one window, to a PNG.
 *
 * Two different pictures can be wanted from the same window, and they are not interchangeable:
 *
 * - `source: 'window'` (the historical default for a handle) asks the window to render itself
 *   (PrintWindow). The window paints what it owns, which for a native window is everything.
 * - `source: 'screen'` takes the window's rectangle off the screen DC, so it captures the composited
 *   result — including anything layered on top by the compositor or drawn after the window's own
 *   paint. A transient overlay, a highlight drawn by a separate layered window, or a floating
 *   toolbar drawn by the graphics driver appears here and does NOT appear in the window's own paint.
 *   In exchange, it can also capture other windows that happen to be over that rectangle, so the
 *   result is checked for occlusion and the finding is reported rather than hidden.
 *
 * `source: 'auto'` keeps the historic behaviour and adds one repair: a window capture that comes
 * back effectively one colour is re-taken from the desktop rectangle. The test is a pixel
 * measurement, not a size or a guess: the largest deviation from the first pixel across a sample must
 * be at least 6/255. A window that is genuinely a single flat colour loses nothing by this — the
 * rectangle holds the same flat colour — so the fallback cannot make a good capture worse.
 *
 * The returned `method` (: `printwindow` | `copyfromscreen`) and `source` say which path produced the
 * bytes, so a comparison between two captures can always be checked against how each was taken.
 *
 * @param {string} target - destination path.
 * @param {object} [options] - `{ handle }` to capture one window, `{ region }` for a rectangle,
 *   `{ source: 'auto'|'window'|'screen' }` to choose which of the two pictures is wanted,
 *   `{ drawCursor: true }` to draw a reference mark at the pointer's own position, `{ dpi }` to pin
 *   the helper's coordinate space (see {@link desktop}), or `{ regionFallback: false }` to keep a
 *   flat window capture as it came.
 * @returns {Promise<object>} the capture, plus `method`, `source`, `regionFallback`, and for
 *   `source: 'screen'` an `occlusion` finding.
 */
export async function screenshot(target, options = {}) {
  mkdirSync(dirname(resolve(target)), { recursive: true })
  const source = options.source ?? 'auto'
  if (!['auto', 'window', 'screen'].includes(source)) {
    throw new AutomationError(`screenshot 的 source 只能是 auto / window / screen，收到 ${JSON.stringify(options.source)}`)
  }

  // `source: 'screen'` with a handle: resolve the window's rectangle and take it off the screen.
  if (source === 'screen' && options.handle !== undefined && options.region === undefined) {
    const window = await windowByHandle(options.handle)
    if (window === null) throw new AutomationError(`找不到句柄为 ${options.handle} 的窗口，无法按屏幕矩形取图`)
    const region = {
      x: Number(window.x ?? 0),
      y: Number(window.y ?? 0),
      width: Number(window.width ?? 0),
      height: Number(window.height ?? 0),
    }
    if (!(region.width > 0) || !(region.height > 0)) throw new AutomationError(`窗口 ${options.handle} 没有面积，无法取图：${region.width}x${region.height}`)
    const params = { Path: resolve(target), Region: `${region.x},${region.y},${region.width},${region.height}` }
    if (options.drawCursor === true) params.DrawCursor = []
    const shot = await desktop('screenshot', params, { dpi: options.dpi, timeoutMs: options.timeoutMs })

    // What is on top of the middle of that rectangle decides whether the bytes are this window's.
    // Reported, never hidden: a screen capture of a covered window is a picture of the thing on top.
    let occlusion = null
    try {
      const centre = { x: region.x + Math.round(region.width / 2), y: region.y + Math.round(region.height / 2) }
      const owner = await desktop('atpoint', { X: centre.x, Y: centre.y })
      const ownerHandle = owner.handle === undefined ? null : Number(owner.handle)
      const covered = ownerHandle !== null && ownerHandle !== Number(options.handle)
      occlusion = {
        checkedAt: centre,
        centreOwner: ownerHandle === null ? null : { handle: ownerHandle, title: owner.title ?? null },
        covered,
        note: covered
          ? `屏幕合成取图，但该窗口矩形中心现在属于 ${ownerHandle}（"${owner.title ?? ''}"），所以这张图里可能有它。要让这张图确定是目标窗口的，先把它置前。`
          : '屏幕合成取图，窗口矩形中心仍属于目标窗口。',
      }
    } catch (error) {
      occlusion = { checkedAt: null, centreOwner: null, covered: null, note: `遮挡检查失败：${error instanceof Error ? error.message : String(error)}` }
    }

    return {
      ...shot,
      source: 'screen',
      requestedSource: source,
      region,
      regionFallback: false,
      occlusion,
    }
  }

  const params = { Path: resolve(target) }
  if (options.handle !== undefined) params.X = options.handle
  if (options.region !== undefined) {
    const { x, y, width, height } = options.region
    params.Region = `${x},${y},${width},${height}`
  }
  if (options.drawCursor === true) params.DrawCursor = []
  const shot = await desktop('screenshot', params, { dpi: options.dpi, timeoutMs: options.timeoutMs })

  // An explicit 'window' request means the caller wants the window's own paint and nothing else:
  // no repair, because a flat frame is then an answer rather than a failure.
  const fallbackAllowed =
    source === 'auto' && options.handle !== undefined && options.region === undefined && options.regionFallback !== false
  if (!fallbackAllowed || shot.method !== 'printwindow') {
    return { ...shot, source: options.region !== undefined ? 'region' : options.handle !== undefined ? 'window' : 'screen', requestedSource: source, regionFallback: false }
  }

  let flat
  try {
    flat = isEffectivelyOneColour(shot.path)
  } catch {
    // An unreadable file is the caller's problem to see, not a reason to re-run the capture.
    return { ...shot, source: 'window', requestedSource: source, regionFallback: false }
  }
  if (!flat) return { ...shot, source: 'window', requestedSource: source, regionFallback: false }

  const retry = await desktop('screenshot', { Path: resolve(target) }, { dpi: options.dpi, timeoutMs: options.timeoutMs })
  return { ...retry, source: 'screen', requestedSource: source, regionFallback: true, fallbackFrom: 'printwindow-flat' }
}

/** The largest deviation from the first pixel over a sample, and whether that counts as one colour. */
const FLAT_CAPTURE_DEVIATION = 6

/**
 * Is this PNG effectively a single colour?
 *
 * Exported because it is the whole test behind the window-capture fallback, and a rule that decides
 * whether to re-take a capture deserves to be exercisable without a live browser.
 *
 * @param {string} path - the PNG to judge.
 * @returns {boolean} true when no sampled pixel deviates from the first by the threshold.
 */
export function isEffectivelyOneColour(path) {
  const image = readPngFile(path)
  const { width, height, data } = image
  const total = width * height
  if (!Number.isFinite(total) || total <= 0) return true
  const stride = Math.max(1, Math.floor(total / 4096))
  const base = [data[0], data[1], data[2]]
  let maxDeviation = 0
  for (let index = 0; index < total; index += stride) {
    const offset = index * 4
    for (let channel = 0; channel < 3; channel += 1) {
      const deviation = Math.abs(data[offset + channel] - base[channel])
      if (deviation > maxDeviation) maxDeviation = deviation
    }
    if (maxDeviation >= FLAT_CAPTURE_DEVIATION) return false
  }
  return maxDeviation < FLAT_CAPTURE_DEVIATION
}

/**
 * Ask the helper what coordinate space it is in.
 *
 * Every number this returns is a measurement of the same screen from inside the process that will do
 * the clicking, which is the only vantage point that answers the question: DPI awareness is a property
 * of a process, so where a helper's coordinates live cannot be decided from outside it.
 *
 * @param {string} [dpi] - `unaware`, `system`, `permonitor`, or `permonitorv2`; omitted leaves the
 *   helper's awareness as it is.
 * @returns {Promise<object>} the raw report: awareness, DPI, both desktop sizes, one real capture's size, and the monitors.
 */
export async function spaceReport(dpi) {
  const params = {}
  if (typeof dpi === 'string' && dpi !== '') params.Dpi = dpi
  return desktop('space', params)
}

/**
 * List the visible top-level windows, with titles, process ids, and bounds.
 *
 * The helper answers with the list as a JSON *string* inside a `value` field, which is why this parses
 * rather than trusts: a caller that read it as an array would silently see no windows at all, and the
 * failure would look like "nothing appeared on screen".
 *
 * @param {object} [options] - `{ dpi }` to pin the helper's coordinate space, as in {@link desktop}.
 * @returns {Promise<{handle: number, pid: number, title: string, x: number, y: number, width: number, height: number}[]>} the windows.
 */
export async function windows(options = {}) {
  const result = await desktop('windows', {}, { dpi: options.dpi })
  // `windows` answers with a bare JSON array, which the helper passes through as a string.
  if (Array.isArray(result)) return result
  if (typeof result.value === 'string') {
    try {
      return JSON.parse(result.value)
    } catch {
      throw new AutomationError(`无法解析窗口列表：${result.value.slice(0, 200)}`)
    }
  }
  return []
}

/**
 * Find a window by a case-insensitive substring of its title, or by process id.
 * @param {object} query - `{ title?: string, pid?: number, minWidth?: number }`.
 * @returns {Promise<object|null>} the matching window, or null.
 */
export async function findWindow(query = {}) {
  const all = await windows()
  const matches = all.filter((entry) => {
    if (query.pid !== undefined && entry.pid !== query.pid) return false
    if (query.title !== undefined && !entry.title.toLowerCase().includes(String(query.title).toLowerCase())) return false
    if (query.minWidth !== undefined && entry.width < query.minWidth) return false
    return true
  })
  return matches[0] ?? null
}

/**
 * The primary display's size, in pixels.
 * @returns {Promise<{width: number, height: number}>} the size.
 */
export async function screenSize() {
  const info = await desktop('screen')
  return { width: info.width, height: info.height }
}

/**
 * Click a location given in a window's client coordinates.
 *
 * This is the entry point for anything that knows where a control is relative to the content area
 * — a browser's `getBoundingClientRect`, an accessibility API, or a recorded coordinate — rather
 * than in screen pixels. The conversion is done here so the caller never has to remember that
 * client coordinates start below the browser chrome.
 *
 * @param {number} handle - the target window.
 * @param {{x: number, y: number}} client - the position within the content area.
 * @param {object} [options] - `{ button, count, double }`.
 * @returns {Promise<object>} the click outcome, including the screen coordinate used.
 * @throws {AutomationError} when the window cannot be found or is not in front.
 */
export async function clickClient(handle, client, options = {}) {
  const target = await windowByHandle(handle)
  if (target === null) throw new AutomationError(`找不到句柄为 ${handle} 的窗口，无法换算坐标`)
  const windowOrigin = { x: target.x, y: target.y }
  const offset = options.offset ?? CONTENT_OFFSET
  const screen = clientToScreen(windowOrigin, client, offset)
  const outcome = await click({ ...screen, handle, ...options })
  return { ...outcome, client, windowOrigin, offset, screen }
}

/**
 * Find a window by its handle.
 * @param {number} handle - the window handle.
 * @returns {Promise<object|null>} the window, or null.
 */
export async function windowByHandle(handle) {
  const all = await windows()
  return all.find((entry) => Number(entry.handle) === Number(handle)) ?? null
}

/**
 * The current pointer position.
 * @returns {Promise<{x: number, y: number}>} the position.
 */
export async function cursor() {
  return desktop('cursor')
}

/**
 * Move the pointer and click.
 *
 * When a handle is given, the window is brought to the front first and the click is withheld
 * unless it really arrived there: input sent while another window is in front goes to that other
 * window, which is how a stray click damages something the caller never intended to touch.
 *
 * The point is also checked against the window that owns it, because a fully visible window can
 * still be covered by another one.
 *
 * @param {object} spec - the click.
 * @param {number} spec.x - screen x.
 * @param {number} spec.y - screen y.
 * @param {number} [spec.handle] - the window this click is meant for.
 * @param {string} [spec.button] - `'left'`, `'right'`, or `'middle'`.
 * @param {number} [spec.count] - click count.
 * @param {boolean} [spec.double] - convenience for `count: 2`.
 * @returns {Promise<{x: number, y: number, owner: object|null, front: object|null}>} where the click went.
 * @throws {AutomationError} when the intended window is not in front, or does not own the point.
 */
export async function click(spec) {
  const { x, y } = spec
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new AutomationError('click 需要数字类型的 x 和 y 坐标')
  }

  let front = null
  if (spec.handle !== undefined) {
    await desktop('focus', { X: spec.handle })
    front = await desktop('foreground')
    if (Number(front.handle) !== Number(spec.handle)) {
      throw new AutomationError(
        `拒绝点击：目标是窗口 ${spec.handle}（"${front.title}"），但当前前台是 ${front.handle}。` +
          '真实输入会送到前台窗口，点下去就会打到别的程序上。',
      )
    }
  }

  // Ask what owns the point, so a covered window cannot be clicked through silently.
  const owner = await desktop('atpoint', { X: Math.round(x), Y: Math.round(y) })
  if (spec.handle !== undefined && owner.handle !== undefined && Number(owner.handle) !== Number(spec.handle)) {
    throw new AutomationError(
      `拒绝点击：坐标 ${Math.round(x)},${Math.round(y)} 属于窗口 ${owner.handle}（"${owner.title}"），不是目标 ${spec.handle}。`,
    )
  }

  const count = spec.double === true ? 2 : spec.count ?? 1
  const button = spec.button ?? 'left'

  // Move first and then click, because a real pointer always travels to a target before it presses, and
  // some controls hit-test against the last known position or a hover state, so a press arriving without a
  // preceding move can land on nothing.
  //
  // SendInput is tried first because it needs nothing installed, and the virtual mouse is the fallback — a
  // real HID device, so nothing above the HID layer can treat its input as synthetic, and its absolute
  // positioning is accurate to within a pixel, but it costs a compiled client and an installed driver to
  // reach. Either way the transport that actually ran is reported rather than assumed.
  const order = spec.transport
    ? [spec.transport]
    : TRANSPORT_PREFERENCE.mouse
  const failures = []

  for (const transport of order) {
    try {
      /*
       * Move, confirm the pointer arrived, and only then click.
       *
       * The order matters and the confirmation is not optional. A transport can accept a request without
       * producing any input — that is what a virtual HID device does when something above the HID layer is
       * taking the input instead — and nothing about the call says so. Moving and clicking as one step then
       * puts the click wherever the pointer happened to be, which can activate anything at all.
       *
       * Confirming first makes a transport that cannot position itself fall through to the next one, and it
       * makes a click impossible to place on a target that was never reached.
       */
      if (transport === 'virtualmouse') {
        await virtualMouseInput('move', { x, y })
      } else if (transport === 'sendinput') {
        await desktop('move', { X: Math.round(x), Y: Math.round(y), Duration: spec.travel ?? 0.05 })
      } else {
        throw new AutomationError(`未知的输入传输：${transport}`)
      }

      const at = await desktop('cursor')
      // Three pixels of slack: absolute positioning quantises the desktop onto 0..32767 and rounds.
      if (Math.abs(at.x - Math.round(x)) > 3 || Math.abs(at.y - Math.round(y)) > 3) {
        throw new AutomationError(`指针未到达目标（停在 ${at.x},${at.y}）`)
      }

      // The pointer is on the target, so the click can only land there.
      if (transport === 'virtualmouse') {
        // A double click is requested as such, so the device sends a real double-click sequence rather than
        // two clicks that the target may or may not pair up.
        await virtualMouseInput(count > 1 && spec.double === true ? 'dblclick' : 'click', {
          x,
          y,
          button,
          count,
        })
      } else {
        // A gap of 0 is a real request -- press and release back to back -- so "not given" has to be a
        // different value from "zero", which is what -1 means here.
        const clickParams = { X: Math.round(x), Y: Math.round(y), Button: button, Count: count }
        if (Number.isFinite(spec.gapMs)) clickParams.GapMs = Math.max(0, Math.round(spec.gapMs))
        await desktop('click', clickParams)
      }

      return {
        x: at.x,
        y: at.y,
        owner: owner.handle === undefined ? null : owner,
        front,
        transport,
      }
    } catch (error) {
      failures.push(`${transport}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  throw new AutomationError(`所有鼠标传输都失败：${failures.join(' | ')}`)
}

/**
 * Reason codes `drag` can fail with.
 *
 * A silent failure is the thing this list exists to prevent: a drag that did not happen and a drag
 * that happened look identical from the caller's side, because the pointer ends up somewhere either
 * way. Each code names a distinct question that was answered NO, so a caller can tell "the button
 * never went down here" from "the picture never changed".
 */
export const DRAG_REASONS = {
  MISSING_ARGS: 'x/y (or from) were not numbers, so no gesture could be aimed.',
  UNKNOWN_BUTTON: 'the named button is not left/right/middle.',
  NO_WINDOW_HANDLE: 'a client coordinate was given without the window it belongs to.',
  WINDOW_NOT_FOUND: 'the named handle is not a visible top-level window.',
  FOREGROUND_NOT_TARGET: 'another window held the foreground, so the press would have hit it.',
  POINT_NOT_OWNED: 'the point belongs to a different window than the one named: something is covering it.',
  POINTER_NOT_ARRIVED: 'a transport could not put the pointer on a waypoint, mid-gesture.',
  DESTINATION_OUTSIDE_WINDOW: 'the end of the drag leaves the named window, so the release would land elsewhere.',
  NOTHING_CHANGED: 'the gesture ran, the button was released, and the picture did not change by one pixel.',
  TRANSPORT_FAILED: 'every mouse transport refused the gesture.',
  DESTINATION_UNREACHABLE: 'the destination is off the virtual desktop, so no transport can reach it.',
}

/**
 * Drag from one point to another: press, travel in segments, release.
 *
 * The journey is the reason this exists. A press and a release at two separate places — with nothing
 * in between — is what a click looks like to an application, and most of them discard it as a stray
 * click; a sketch solver, a slider and a selection rectangle all read the PATH, not the endpoints.
 * So the pointer is moved through every intermediate point, one input report each, and the observed
 * position of every segment is recorded rather than assumed.
 *
 * The guards are the same ones `click` uses, applied to the place the button goes DOWN rather than
 * to a single point: the named window is raised and checked, and the start point is checked against
 * the window that actually owns it. The destination is checked against the named window's rectangle,
 * because a release outside the window that was armed for the drag leaves the gesture unfinished in
 * the target while looking complete to the caller.
 *
 * @param {object} spec - the gesture.
 * @param {number} spec.toX - destination screen x.
 * @param {number} spec.toY - destination screen y.
 * @param {number} [spec.fromX] - start screen x. Defaults to the pointer's current position.
 * @param {number} [spec.fromY] - start screen y. Defaults to the pointer's current position.
 * @param {number} [spec.handle] - the window the gesture is meant for.
 * @param {string} [spec.button] - `'left'`, `'right'`, or `'middle'`.
 * @param {number} [spec.steps] - waypoints to cut the path into. Defaults to about 20.
 * @param {number} [spec.durationMs] - how long the travel should take. Defaults to zero extra
 *   waiting: the segments are sent as fast as the target can be expected to read them.
 * @param {number} [spec.stepMs] - milliseconds between segments. Defaults to 12.
 * @param {string} [spec.transport] - a transport the caller insists on.
 * @returns {Promise<object>} where the gesture went, the per-segment path, and the measured change.
 * @throws {AutomationError} with a `code` from {@link DRAG_REASONS} when a guard refused it.
 */
export async function drag(spec = {}) {
  const toX = Number(spec.toX)
  const toY = Number(spec.toY)
  if (!Number.isFinite(toX) || !Number.isFinite(toY)) {
    throw new AutomationError('drag 需要数字的 toX 与 toY（拖拽终点）', 'MISSING_ARGS')
  }

  const button = spec.button ?? 'left'
  if (!['left', 'right', 'middle'].includes(button)) {
    throw new AutomationError(`drag 的 button 只能是 left、right 或 middle，收到 ${JSON.stringify(spec.button)}`, 'UNKNOWN_BUTTON')
  }

  const stepsArg = Number(spec.steps)
  const steps = Number.isFinite(stepsArg) && stepsArg > 0 ? Math.min(200, Math.round(stepsArg)) : null
  const stepMs = Number.isFinite(Number(spec.stepMs)) ? Math.max(0, Math.round(Number(spec.stepMs))) : 12
  const durationMs = Number.isFinite(Number(spec.durationMs)) ? Math.max(0, Math.round(Number(spec.durationMs))) : null

  const handleArg = spec.handle === undefined || spec.handle === null ? null : Number(spec.handle)
  if (handleArg !== null && (!Number.isFinite(handleArg) || handleArg <= 0)) {
    throw new AutomationError('drag 的 handle 必须是正整数窗口句柄', 'NO_WINDOW_HANDLE')
  }

  // The start point: explicit, or wherever the pointer already is. Read here rather than assumed, so
  // the reported path describes the gesture that actually happened.
  let fromX = Number(spec.fromX)
  let fromY = Number(spec.fromY)
  if (!Number.isFinite(fromX) || !Number.isFinite(fromY)) {
    const at = await cursor()
    fromX = Number(at.x)
    fromY = Number(at.y)
  }

  let target = null
  if (handleArg !== null) {
    target = await windowByHandle(handleArg)
    if (target === null) {
      throw new AutomationError(`找不到句柄为 ${handleArg} 的可见顶层窗口，无法作为拖拽目标`, 'WINDOW_NOT_FOUND')
    }

    // A destination outside the window is refused before anything is pressed: releasing outside ends
    // the gesture in some other application, which is worse than not starting it.
    const left = Number(target.x ?? 0)
    const top = Number(target.y ?? 0)
    const right = left + Number(target.width ?? 0)
    const bottom = top + Number(target.height ?? 0)
    if (toX < left || toX >= right || toY < top || toY >= bottom) {
      throw new AutomationError(
        `拖拽终点 ${Math.round(toX)},${Math.round(toY)} 不在目标窗口 ${handleArg} 的矩形内（${left},${top} ${right - left}x${bottom - top}）：` +
          '抬起会落在窗口外，目标会一直以为按钮还按着。',
        'DESTINATION_OUTSIDE_WINDOW',
      )
    }

    await desktop('focus', { X: handleArg })
    const front = await desktop('foreground')
    if (Number(front.handle) !== Number(handleArg)) {
      throw new AutomationError(
        `拒绝拖拽：目标是窗口 ${handleArg}（"${front.title}"），但当前前台是 ${front.handle}。真实输入会送到前台窗口。`,
        'FOREGROUND_NOT_TARGET',
      )
    }

    // Who owns the place the button goes down at — a fully visible window can still be covered.
    const owner = await desktop('atpoint', { X: Math.round(fromX), Y: Math.round(fromY) })
    if (owner.handle !== undefined && Number(owner.handle) !== Number(handleArg)) {
      throw new AutomationError(
        `拒绝拖拽：起点 ${Math.round(fromX)},${Math.round(fromY)} 属于窗口 ${owner.handle}（"${owner.title}"），不是目标 ${handleArg}。有个窗口挡在上面。`,
        'POINT_NOT_OWNED',
      )
    }
  }

  const order = spec.transport ? [spec.transport] : TRANSPORT_PREFERENCE.mouse
  const failures = []

  for (const transport of order) {
    try {
      // The pointer is moved onto the start point and confirmed BEFORE the press, exactly as `click`
      // does: a transport that cannot position itself must fall through to the next one, and a press
      // must never go down at a point that was never reached.
      if (transport === 'virtualmouse') {
        await virtualMouseInput('move', { x: fromX, y: fromY })
      } else if (transport === 'sendinput') {
        await desktop('move', { X: Math.round(fromX), Y: Math.round(fromY), Duration: 0.05 })
      } else {
        throw new AutomationError(`未知的输入传输：${transport}`, 'TRANSPORT_FAILED')
      }

      const at = await cursor()
      if (Math.abs(at.x - Math.round(fromX)) > 3 || Math.abs(at.y - Math.round(fromY)) > 3) {
        throw new AutomationError(`指针没有到达拖拽起点（停在 ${at.x},${at.y}）`, 'POINTER_NOT_ARRIVED')
      }

      // How the helper should cut the path. It takes time and derives segments; a caller that gave an
      // explicit step count gets that count by giving the helper the equivalent duration.
      const helperStepMs = steps === null ? stepMs : Math.max(1, Math.round((durationMs ?? steps * stepMs) / steps))
      const travelSeconds = steps === null
        ? Math.max(0.001, (durationMs ?? 0) / 1000)
        : Math.max(0.001, ((steps * helperStepMs) + ((durationMs ?? 0) > 0 ? durationMs : 0)) / 1000)

      if (transport === 'virtualmouse') {
        // The device path presses and moves through the client, which takes the same arguments shape.
        await virtualMouseInput('down', { button })
        try {
          const segments = steps ?? Math.max(1, Math.round(travelSeconds * 1000 / helperStepMs))
          for (let index = 1; index <= segments; index += 1) {
            await virtualMouseInput('move', {
              x: Math.round(fromX + ((toX - fromX) * index) / segments),
              y: Math.round(fromY + ((toY - fromY) * index) / segments),
            })
            if (helperStepMs > 0) await new Promise((resolve) => setTimeout(resolve, helperStepMs))
          }
        } finally {
          // A device left with a button down turns every later action into a selection gesture.
          await virtualMouseInput('up', { button })
        }
      } else {
        const result = await desktop(
          'drag',
          {
            X: Math.round(toX),
            Y: Math.round(toY),
            Button: button,
            Duration: travelSeconds,
            HoldMs: 60,
            SegMs: helperStepMs,
            // The helper re-checks the foreground itself, immediately before the press: between the
            // guard above and the press below there is a window of time, and that window is exactly
            // where a topmost overlay steals the input.
            RequireForeground: handleArg === null ? null : Math.round(handleArg),
          },
          { timeoutMs: 120_000 },
        )

        if (result.ok !== true) {
          const code = typeof result.error === 'string' && result.error !== '' ? result.error : 'TRANSPORT_FAILED'
          const error = new AutomationError(`拖拽失败（${code}）：${result.reason ?? '（helper 没有给出原因）'}`, code)
          error.evidence = result
          throw error
        }

        return {
          fromX: Math.round(fromX),
          fromY: Math.round(fromY),
          toX: Math.round(toX),
          toY: Math.round(toY),
          button,
          transport,
          target: target === null ? null : { handle: Number(target.handle), title: target.title, x: target.x, y: target.y, width: target.width, height: target.height },
          segments: Number(result.segments ?? 0),
          segMs: Number(result.segMs ?? helperStepMs),
          holdMs: Number(result.holdMs ?? 60),
          released: result.released === true,
          endedAt: result.endedAt ?? null,
          path: Array.isArray(result.path) ? result.path : [],
          failureCode: null,
        }
      }

      // The device branch has no helper report to return, so the endpoints it used are echoed here.
      return {
        fromX: Math.round(fromX),
        fromY: Math.round(fromY),
        toX: Math.round(toX),
        toY: Math.round(toY),
        button,
        transport,
        target: target === null ? null : { handle: Number(target.handle), title: target.title, x: target.x, y: target.y, width: target.width, height: target.height },
        segments: steps ?? null,
        segMs: helperStepMs,
        holdMs: 0,
        released: true,
        endedAt: null,
        path: [],
        failureCode: null,
      }
    } catch (error) {
      // A guard failure is not a transport failure: retrying it on another transport would press in
      // the same wrong place again. Only "this transport could not do it" is worth trying elsewhere,
      // so an error that names a condition of the DESKTOP is surfaced immediately.
      const code = error instanceof AutomationError ? error.code : null
      if (code !== null && code !== 'TRANSPORT_FAILED' && code !== 'POINTER_NOT_ARRIVED') {
        throw error
      }
      failures.push(`${transport}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const codes = failures.join(' | ')
  throw new AutomationError(`拖拽在所有鼠标传输上都失败了：${codes}`, 'TRANSPORT_FAILED')
}

/**
 * Locate a piece of text on screen, in screen coordinates.
 *
 * A screenshot is taken, OCR reads it, and the matches are returned. When a window handle is
 * given the capture is limited to that window and the coordinates are converted back to screen
 * space, so they can be clicked directly.
 *
 * @param {string} needle - the text to look for. Matching is case-insensitive and ignores the
 *   spaces some OCR engines insert between CJK glyphs.
 * @param {object} [options] - `{ handle, screenshotPath, scale, exact, engine, region }`.
 * @returns {Promise<{found: boolean, matches: object[], shot: string, lineCount: number, elapsedMs: number}>} the matches, in screen coordinates.
 */
export async function findText(needle, options = {}) {
  const target = options.screenshotPath ?? resolve(PLUGIN_ROOT, 'tmp', 'automation-look.png')
  let originX = 0
  let originY = 0

  // `auto` enlargement, not a fixed 2x: a small dialog capture is genuinely helped by being
  // enlarged, while doubling a full screen costs seconds and reads no better.
  const read = { scale: options.scale ?? 'auto', engine: options.engine, region: options.region, config: options.config }

  let result
  if (options.handle !== undefined) {
    // Capture by window handle, then translate the OCR result into screen space.
    const shot = await screenshot(target, { handle: options.handle })
    originX = shot.x
    originY = shot.y
    result = await ocr(target, read)
  } else {
    await screenshot(target)
    result = await ocr(target, read)
  }

  const wanted = normalise(needle)
  const matches = []
  for (const line of result.lines ?? []) {
    const haystack = normalise(line.text)
    const hit = options.exact === true ? haystack === wanted : haystack.includes(wanted)
    if (!hit) continue
    // Report the centre of the matched line: clicking a label's centre is what a person does.
    matches.push({
      text: line.text,
      x: originX + line.x + Math.round((line.width ?? 0) / 2),
      y: originY + line.y + Math.round((line.height ?? 0) / 2),
      left: originX + line.x,
      top: originY + line.y,
      width: line.width,
      height: line.height,
    })
  }

  return {
    found: matches.length > 0,
    matches,
    shot: target,
    lineCount: result.lineCount ?? 0,
    elapsedMs: result.elapsedMs ?? null,
  }
}

/**
 * Find a piece of text and click it.
 *
 * This is the whole point of the module: the caller names a label, and the pointer goes to it.
 * When the label cannot be found the click does NOT happen — there is no fallback to a guessed
 * coordinate, because a wrong click in an unknown application is worse than no click.
 *
 * @param {string} needle - the label to click.
 * @param {object} [options] - `{ handle, index, scale, button }`.
 * @returns {Promise<{clicked: boolean, target: object|null, reason?: string, at?: object}>} the outcome.
 * @throws {AutomationError} when the window is not in front, so the click would go elsewhere.
 */
export async function clickText(needle, options = {}) {
  // Bring the target to the front first: the capture must show the same state the click will
  // act on, and a window behind another one can be captured but not clicked.
  if (options.handle !== undefined) {
    await desktop('focus', { X: options.handle })
    const front = await desktop('foreground')
    if (Number(front.handle) !== Number(options.handle)) {
      throw new AutomationError(`拒绝操作：目标窗口 ${options.handle} 不在前台（当前是 ${front.handle} "${front.title}"）`)
    }
  }

  const located = await findText(needle, options)
  if (!located.found) {
    return { clicked: false, target: null, reason: `屏幕上找不到 "${needle}"（OCR 读到 ${located.lineCount} 行）` }
  }

  const index = options.index ?? 0
  const target = located.matches[index]
  if (target === undefined) {
    return { clicked: false, target: null, reason: `只找到 ${located.matches.length} 处 "${needle}"，取不到第 ${index + 1} 处` }
  }

  const at = await click({ x: target.x, y: target.y, handle: options.handle, button: options.button })
  return { clicked: true, target, at }
}

/**
 * Find a picture on screen, in screen coordinates.
 *
 * The same shape as {@link findText}, for a target that has no text to match: a screenshot is taken,
 * the template is looked for inside it, and every match is reported as a screen rectangle with its
 * centre. This is what turns "click the floppy-disk icon in the toolbar" into a coordinate.
 *
 * The mapping is the one a capture by this same helper always needs: the image's own pixels plus the
 * rectangle the capture covered. Nothing is scaled, because the helper that took the picture is the
 * helper that will be given the click, so an image pixel and a pointer pixel are the same pixel —
 * which is exactly the fact `computer_screen {action:"structure"}` re-measures, and reports, for the
 * case where a caller has calibrated something else.
 *
 * @param {string} templatePath - the picture to look for, as a PNG file.
 * @param {object} [options] - `{ handle, region, screenshotPath, minScore, scales, maxMatches, maskThreshold, mark }`.
 * @param {boolean} [options.context] - also read the same capture with OCR and attach the text sitting
 *   on each match. Off by default because it roughly doubles the call; on when a match's score is the
 *   thing being judged, since "0.87, and the label 保存 is written inside it" is a different fact from
 *   "0.87".
 * @param {object} [options.ocr] - `{ language, timeoutMs, scale }` for that reading.
 * @returns {Promise<{found: boolean, matches: object[], shot: string, marked: string|null, best: object|null, faults: object[], template: object, context: object|null, elapsedMs: number}>} the matches, in screen coordinates.
 * @throws {AutomationError} when the capture or the template cannot be read.
 */
export async function findImage(templatePath, options = {}) {
  const target = options.screenshotPath ?? resolve(PLUGIN_ROOT, 'tmp', 'automation-look.png')
  const template = resolve(String(templatePath))

  let templateImage
  try {
    templateImage = readPngFile(template)
  } catch (error) {
    throw new AutomationError(`读不出模板图 ${template}：${error instanceof Error ? error.message : String(error)}`)
  }

  const shot =
    options.handle !== undefined
      ? await screenshot(target, { handle: options.handle })
      : options.region !== undefined
        ? await screenshot(target, { region: options.region })
        : await screenshot(target)

  let searchImage
  try {
    searchImage = readPngFile(target)
  } catch (error) {
    throw new AutomationError(`读不出刚截的图 ${target}：${error instanceof Error ? error.message : String(error)}`)
  }

  const result = matchTemplate(searchImage, templateImage, {
    minScore: options.minScore,
    maxMatches: options.maxMatches,
    scales: options.scales,
    maskThreshold: options.maskThreshold,
  })

  const originX = Number(shot.x ?? 0)
  const originY = Number(shot.y ?? 0)

  /*
   * The other channel, on the same pixels.
   *
   * A template match is a rectangle, and the score says how much the pixels look like the template —
   * which is all it can say. Reading the same capture with OCR costs about as much as the match did and
   * answers the question the score cannot: what is written on it. It is a report, not a vote: nothing
   * here re-ranks or rejects a match, because "the label I expected is not on it" is a judgement about
   * the caller's intent, and that belongs to the caller.
   */
  let context = null
  let contextLines = []
  if (options.context === true) {
    try {
      const read = await ocr(target, { scale: options.ocr?.scale ?? 'auto', language: options.ocr?.language, timeoutMs: options.ocr?.timeoutMs, engine: options.ocr?.engine })
      contextLines = read.lines ?? []
      context = {
        engine: read.engine,
        language: read.language,
        lineCount: read.lineCount,
        elapsedMs: read.elapsedMs,
        fault: null,
      }
    } catch (error) {
      context = { engine: null, language: null, lineCount: 0, elapsedMs: 0, fault: error instanceof Error ? error.message : String(error) }
    }
  }

  const matches = result.matches.map((match) => ({
    // The whole rectangle is kept in image pixels as well as in screen pixels, because a caller
    // checking a match against the picture has to have the picture's own numbers to check it with.
    image: { x: match.pixel.x, y: match.pixel.y, width: match.width, height: match.height },
    left: originX + match.pixel.x,
    top: originY + match.pixel.y,
    width: match.width,
    height: match.height,
    x: originX + Math.round(match.pixel.x + match.width / 2),
    y: originY + Math.round(match.pixel.y + match.height / 2),
    score: match.score,
    difference: match.difference,
    scale: match.scale,
    nearbyText: options.context === true
      ? overlappingText({ x: match.pixel.x, y: match.pixel.y, width: match.width, height: match.height }, contextLines)
      : [],
  }))

  // A picture of the answer, so the match can be looked at instead of believed. Written only when
  // something was found: an unmarked capture of a screen that does not contain the target says
  // nothing that the scores do not already say.
  let marked = null
  if (matches.length > 0 && options.mark !== false) {
    marked = options.markedPath ?? target.replace(/\.png$/i, '') + '-match.png'
    try {
      writePngFile(
        marked,
        annotateMatches(searchImage, matches.map((match) => match.image)),
      )
    } catch {
      marked = null
    }
  }

  return {
    found: matches.length > 0,
    matches,
    shot: target,
    marked,
    best: result.best === null ? null : { score: result.best.score, difference: result.best.difference, x: originX + Math.round(result.best.x), y: originY + Math.round(result.best.y) },
    faults: result.faults,
    template: { path: template, width: templateImage.width, height: templateImage.height },
    context,
    scales: result.scales,
    levels: result.levels,
    positions: result.positions,
    elapsedMs: result.elapsedMs,
  }
}

/**
 * Find a picture on screen and click it.
 *
 * The refusal rule is the one {@link clickText} follows, for the same reason: when the picture is not
 * on screen nothing is clicked, there is no fallback to the nearest match, and the click that does
 * happen goes through the same guards — the target window must be in front and must own the point.
 *
 * @param {string} templatePath - the picture to click.
 * @param {object} [options] - `{ handle, index, minScore, scales, button, mark }`.
 * @returns {Promise<{clicked: boolean, target: object|null, reason?: string, located?: object, at?: object}>} the outcome.
 * @throws {AutomationError} when the intended window is not in front, so the click would go elsewhere.
 */
export async function clickImage(templatePath, options = {}) {
  if (options.handle !== undefined) {
    await desktop('focus', { X: options.handle })
    const front = await desktop('foreground')
    if (Number(front.handle) !== Number(options.handle)) {
      throw new AutomationError(`拒绝操作：目标窗口 ${options.handle} 不在前台（当前是 ${front.handle} "${front.title}"）`)
    }
  }

  const located = await findImage(templatePath, options)
  if (!located.found) {
    const best = located.best === null ? '没有可比的位置' : `最高分只有 ${located.best.score.toFixed(3)}`
    return { clicked: false, target: null, reason: `屏幕上找不到这张图（${best}）`, located }
  }

  const index = options.index ?? 0
  const target = located.matches[index]
  if (target === undefined) {
    return { clicked: false, target: null, reason: `只找到 ${located.matches.length} 处，取不到第 ${index + 1} 处`, located }
  }

  const at = await click({ x: target.x, y: target.y, handle: options.handle, button: options.button })
  return { clicked: true, target, at, located }
}

/**
 * Type text into whatever has focus.
 *
 * The transports are tried in the order {@link TRANSPORT_PREFERENCE} gives for `keyboard`, and each
 * failure falls through to the next rather than aborting: a target that ignores user-mode injection can be
 * served by naming a transport explicitly, and a machine whose device channel is not built yet still types
 * through SendInput rather than not at all.
 *
 *   sendinput   dependable, needs no installation, and the only path that carries non-ASCII text
 *   virtualkbd  a real HID device, so nothing above the HID layer can treat the input as synthetic — and the
 *               last resort, because reaching it costs a build, a driver installation and a reboot
 *
 * The transport that actually ran is returned, so a caller can tell which one it got instead of assuming.
 *
 * @param {string} text - the text to type.
 * @param {object} [options] - `{ transport }`.
 * @returns {Promise<object>} the helper's report, with the transport that ran.
 */
export async function typeText(text, options = {}) {
  const order = keyboardOrder(options.transport)
  const failures = []

  for (const transport of order) {
    try {
      if (transport === 'virtualkbd') {
        const result = await virtualKeyboardInput('type', { text })
        return { ...result, transport: 'virtualkbd' }
      }
      if (transport === 'sendinput') {
        const result = await desktop('text', { Text: text })
        return { ...result, transport: 'sendinput' }
      }
      throw new AutomationError(`未知的输入传输：${transport}`)
    } catch (error) {
      failures.push(`${transport}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  throw new AutomationError(`所有键盘传输都失败：${failures.join(' | ')}`)
}

/**
 * Send a key, by name or as a SendKeys chord.
 *
 * Transport order is the same as {@link typeText}. The two are not interchangeable: `virtualkbd` takes a key
 * name (`ENTER`, `TAB`, `A`) or a combination, while `sendinput` takes the SendKeys grammar (`^a` for Ctrl+A,
 * `%{F4}` for Alt+F4). A caller that needs a chord and does not care which transport runs should pass the
 * chord, because it is translated for the device transport: `sendKey('^a')` becomes a CTRL+A combination on
 * the virtual keyboard.
 *
 * @param {string} chord - the key or chord.
 * @param {object} [options] - `{ transport }`.
 * @returns {Promise<object>} the helper's report, with the transport that ran.
 */
export async function sendKey(chord, options = {}) {
  const order = keyboardOrder(options.transport)
  const failures = []

  // The SendKeys grammar is what SendInput understands; the device transport wants a key name. The
  // translation is attempted up front so both can be tried for the same logical request.
  const decoded = decodeKeyChord(chord)

  for (const transport of order) {
    try {
      if (transport === 'virtualkbd') {
        const result = decoded
          ? decoded.modifier
            ? await virtualKeyboardInput('combo', { modifier: decoded.modifier, key: decoded.key })
            : await virtualKeyboardInput('key', { key: decoded.key })
          : await virtualKeyboardInput('key', { key: chord })
        return { ...result, transport: 'virtualkbd' }
      }
      if (transport === 'sendinput') {
        const result = await desktop('key', { Text: chord })
        return { ...result, transport: 'sendinput' }
      }
      throw new AutomationError(`未知的输入传输：${transport}`)
    } catch (error) {
      failures.push(`${transport}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  throw new AutomationError(`所有键盘传输都失败：${failures.join(' | ')}`)
}

/**
 * Translate the SendKeys grammar into a modifier and a key name.
 *
 * Only the forms that actually occur are handled — a leading `^`, `%` or `+` modifier, and `{NAME}` — and
 * anything unrecognised returns null, which makes the caller fall back to passing the string through
 * untouched. Guessing at the rest of the grammar would be worse than not understanding it.
 *
 * @param {string} chord - for example `^a`, `%{F4}`, `{ENTER}` or `A`.
 * @returns {{modifier: string|null, key: string}|null} the decoded chord, or null when it is not one.
 */
export function decodeKeyChord(chord) {
  if (typeof chord !== 'string' || chord.length === 0) return null

  const modifiers = { '^': 'CTRL', '%': 'ALT', '+': 'SHIFT' }
  let rest = chord
  let modifier = null

  if (modifiers[rest[0]]) {
    modifier = modifiers[rest[0]]
    rest = rest.slice(1)
  }

  const braced = /^\{([^}]+)\}$/.exec(rest)
  if (braced) {
    const name = braced[1].toUpperCase()
    // SendKeys names a few keys differently from the HID usage table.
    const aliases = { RETURN: 'ENTER', ESCAPE: 'ESC', DEL: 'DELETE', INS: 'INSERT', BACK: 'BACKSPACE' }
    return { modifier, key: aliases[name] ?? name }
  }

  // A single character maps to its own key; longer unbraced text is not a chord and is left alone.
  if (rest.length === 1) return { modifier, key: rest.toUpperCase() }
  if (modifier === null) return null
  return { modifier, key: rest.toUpperCase() }
}

/**
 * Normalise text for matching: lower case, and with the spacing OCR inserts between CJK glyphs
 * removed so `音 频` matches `音频`.
 *
 * The implementation lives in `ocr.mjs` beside the engines whose output it normalises; this
 * alias keeps the module's own call sites — and anything importing it from here — unchanged.
 * @param {string} value - the text.
 * @returns {string} the comparable form.
 */
const normalise = normaliseText
