/**
 * `computer_env` actions.
 *
 * Nothing here injects input except `verify_pointer`, whose whole job is to prove whether a device
 * moves anything. The distinction is deliberate: the older code path asked that question inside a
 * general "probe the environment" call, which meant that simply asking what the machine could do
 * moved the user's pointer.
 *
 * @module computer-use/tools/env-actions
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  DESKTOP_SCRIPT,
  INPUT_TRANSPORTS,
  OCR_SCRIPT,
  TRANSPORT_PREFERENCE,
  VIRTUAL_HID_CLIENT,
  buildVirtualHidClient,
  buildVirtualHidDriver,
  cursor as readCursor,
  // Aliased: one of this module's own actions is called `desktop`, and a bare import of the same name
  // would be shadowed inside the action table rather than reachable from it.
  desktop as desktopAction,
  parseRegion,
  screenshot as capture,
  spaceReport,
  verifyVirtualHidInput,
  virtualHidDriverState,
  virtualHidRemedy,
  virtualKeyboardAvailable,
  virtualMouseAvailable,
} from '../core/index.mjs'
import { measureImageMapping, measureWindowCapture } from '../core/calibrate.mjs'
import { buildPixelSpace, imageRectToPointer, imageToPointer, monitorsFromReport, pointerToImage, sameDesktop } from '../core/space.mjs'
import { sharedHomeState } from '../core/home.mjs'
import { ocrEngineStatus } from '../core/ocr.mjs'
import { detectorState } from '../core/detector.mjs'
import { windowByHandle } from '../core/automation.mjs'
import { ComputerUseError } from './shared.mjs'

/**
 * Make a measured result safe to hand back through JSON, without hiding a failed measurement.
 *
 * `-0` is the trap here and it is not theoretical. `JSON.stringify(-0)` returns `"0"`, so an object that
 * holds `-0` comes back holding `+0`, and a caller that checks the value survived the round trip rejects
 * the whole result as "not lossless JSON". Calibration produces `-0` by arithmetic: `Number((-0.001).toFixed(2))`
 * is `-0`, so the moment a measured offset is exactly zero — which is what a correct capture path
 * produces — the sign of that zero depends on which side the rounding approached from.
 *
 * Only `-0` is rewritten. `NaN` and `Infinity` are left alone on purpose: those mean the measurement
 * failed, and making them serialisable would turn "the calibration did not work" into a number the caller
 * would use.
 *
 * @param {*} value - anything that will be returned from a tool.
 * @returns {*} the same shape, with every `-0` replaced by `0`.
 */
export function toJsonSafe(value) {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) return value.map(toJsonSafe)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) {
      if (typeof value[key] === 'function' || value[key] === undefined) continue
      out[key] = toJsonSafe(value[key])
    }
    return out
  }
  return value
}

/**
 * A window handle from a tool argument, or null when none was given.
 *
 * Handles arrive as numbers, as numeric strings, and as nothing at all, and a handle of 0 is "no
 * window" rather than "the window whose handle is zero". Returning null for all of those keeps the
 * caller from having to distinguish them at every use.
 *
 * @param {*} value - the argument as it arrived.
 * @returns {number|null} a positive integer handle, or null.
 */
function optionalHandle(value) {
  if (value === undefined || value === null || value === '') return null
  const handle = Number(value)
  return Number.isFinite(handle) && handle > 0 ? Math.round(handle) : null
}

/**
 * The coordinate space measured by `calibrate`, for the rest of the process to use.
 *
 * Held here rather than in a config field because it is a measurement of the machine as it is right now,
 * not a setting: the display it describes can change, and writing it into configuration would turn a
 * measurement into an assumption that outlives what it measured.
 *
 * The record keeps the desktop it was measured against alongside the mapping, because that is the only way
 * to tell later whether the measurement still applies. See {@link readMeasuredSpace}.
 *
 * @type {{space: object, desktopFingerprint: string|null, measuredAt: string, pointerSpace: string}|null}
 */
let measuredSpace = null

/**
 * The calibrated space, if this process has measured one and the desktop has not moved since.
 *
 * The desktop check is the point of returning a record rather than a bare mapping. A calibration is a
 * measurement of one desktop at one scale; if the scale changes — the user drags a window to a monitor with
 * different scaling, a scaling change is applied, a remote session resizes — every coordinate in that
 * mapping means something different. Handing it back anyway is worse than having no calibration, because
 * the coordinates look measured and are wrong.
 *
 * `currentSpace` is optional so a caller that has not measured the desktop can still get the mapping, but a
 * caller that passes it gets the check.
 *
 * @param {object} [currentSpace] - the desktop model measured just now, if the caller has one.
 * @returns {{space: object, desktopFingerprint: string|null, measuredAt: string, pointerSpace: string, stale: boolean, changed: string[]}|null} the record, with `stale` set when the desktop moved.
 */
export function readMeasuredSpace(currentSpace) {
  if (measuredSpace === null) return null
  if (currentSpace === undefined || currentSpace === null) return { ...measuredSpace, stale: false, changed: [] }
  const comparison = sameDesktop(
    { desktopFingerprint: measuredSpace.desktopFingerprint, physical: measuredSpace.physical, logical: measuredSpace.logical, physicalScaleX: measuredSpace.scaleX, physicalScaleY: measuredSpace.scaleY },
    currentSpace,
  )
  return { ...measuredSpace, stale: !comparison.same, changed: comparison.changed }
}

/**
 * Forget the calibrated space.
 * @returns {void}
 */
export function clearMeasuredSpace() {
  measuredSpace = null
}

/**
 * Record a calibrated space together with the desktop it describes.
 * @param {object} space - the coordinate space from a calibration.
 * @param {object|null} desktop - the desktop model it was measured against.
 * @returns {void}
 */
export function setMeasuredSpace(space, desktop) {
  measuredSpace = {
    space,
    desktopFingerprint: desktop?.desktopFingerprint ?? null,
    physical: desktop?.physical ?? null,
    logical: desktop?.logical ?? null,
    scaleX: desktop?.physicalScaleX ?? null,
    scaleY: desktop?.physicalScaleY ?? null,
    pointerSpace: space.pointerSpace,
    measuredAt: new Date().toISOString(),
  }
}


/** Turn any thrown value into a message worth showing a caller. */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Where the helper scripts live, so a caller can see what is missing rather than guess. */
function paths() {
  return {
    desktopScript: DESKTOP_SCRIPT,
    ocrScript: OCR_SCRIPT,
    client: VIRTUAL_HID_CLIENT,
    clientPresent: existsSync(VIRTUAL_HID_CLIENT),
  }
}

/**
 * Which copy of each shared dependency answered, and where else it was looked for.
 *
 * The distinction this makes visible is the one an offline copy turns into a real question: a machine
 * that has both a plugin carrying its own dependencies and the per-user shared directory has two of
 * everything, and "which one is this plugin actually reading" decides whether replacing one of them
 * changes anything. `source` names the root that answered — `plugin` is a file next to the plugin
 * itself, `plugin-vendor` is the same thing under `vendor\`, `home` is `~/.dsh-plugins`, `env` is what
 * `DSH_PLUGIN_HOME` points at, `config` is a path the caller set. The plugin's own directory is asked
 * first and the shared directory is the fallback, so `home` means "the plugin carried nothing".
 *
 * @returns {object} the resolution report, with the roots in search order.
 */
function sharedAssets() {
  const layout = sharedHomeState()
  const engine = ocrEngineStatus()
  const detector = detectorState()
  return {
    sharedRoot: layout.sharedRoot,
    source: layout.source,
    envVar: layout.envVar,
    pluginRoot: layout.pluginRoot,
    roots: layout.roots,
    ocr: engine.found
      ? { found: true, directory: engine.layout.directory, source: engine.layout.source }
      : { found: false, searched: engine.searched },
    detector: {
      model: { path: detector.model.path, source: detector.model.source, exists: detector.model.exists },
      runtime: { entry: detector.runtime.entry, source: detector.runtime.source, exists: detector.runtime.exists },
    },
  }
}

/**
 * Build the `computer_env` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createEnvActions(config, logger) {
  return {
    /**
     * Report the screen, the pointer, the foreground window and the input paths.
     * @returns {Promise<object>} the environment report.
     */
    async probe() {
      const problems = []
      if (!existsSync(DESKTOP_SCRIPT)) problems.push(`找不到桌面脚本：${DESKTOP_SCRIPT}`)
      if (!existsSync(OCR_SCRIPT)) problems.push(`找不到 OCR 脚本：${OCR_SCRIPT}`)

      // A missing client and a missing driver are different faults needing different repairs, and reporting
      // only the first is what made a running driver look broken: the client is a build product deleted by any
      // working-tree cleanup, while the driver is installed software that survives it. So when the client is
      // gone, ask whether the driver is up and let the answer choose the repair. Asked only in that state --
      // it costs a process spawn, and nothing else changes what the caller should do.
      const clientPresent = existsSync(VIRTUAL_HID_CLIENT)
      let driver = null
      let repair = null
      if (!clientPresent) {
        driver = await virtualHidDriverState()
        repair = virtualHidRemedy(driver)
        problems.push('虚拟 HID 客户端不存在：设备输入通道不可用，输入会回退到 SendInput。')
        problems.push(`修法（${repair.scope}）：${repair.summary}`)
      }

      let screen = null
      let cursor = null
      let foreground = null
      try {
        screen = await desktopAction('screen')
      } catch (error) {
        problems.push(`读取屏幕尺寸失败：${message(error)}`)
      }
      try {
        cursor = await desktopAction('cursor')
      } catch (error) {
        problems.push(`读取指针位置失败：${message(error)}`)
      }
      try {
        foreground = await desktopAction('foreground')
      } catch (error) {
        problems.push(`读取前台窗口失败：${message(error)}`)
      }

      // Availability means "the device opened" — never "input arrives".
      const [virtualKeyboard, virtualMouse] = await Promise.all([
        virtualKeyboardAvailable(),
        virtualMouseAvailable(),
      ])

      const report = {
        ok: problems.length === 0,
        screen,
        cursor,
        foreground,
        input: {
          transports: INPUT_TRANSPORTS,
          preference: config.input.preference ?? TRANSPORT_PREFERENCE,
          preferenceOverridden: config.input.preference !== null,
          virtualKeyboard: { available: virtualKeyboard.available, reason: virtualKeyboard.reason },
          virtualMouse: { available: virtualMouse.available, reason: virtualMouse.reason },
          sendInput: { available: true, reason: null },
          // null when it was not asked: with the client present, the client's own probe already answers.
          driver,
          note: '可用性只代表设备能被打开、驱动有应答；输入是否真的到达，只有 click 的落点校验和 computer_env {action:"verify_pointer"} 能回答。',
        },
        paths: paths(),
        // Which copy of each shared dependency answered, so an offline bundle and a machine-wide
        // install are told apart rather than silently mixed.
        shared: sharedAssets(),
        // The repair that matches this machine, as steps a caller can run, or null when nothing is missing.
        repair,
        ocr: { language: config.ocr.language, scale: config.ocr.scale, timeoutMs: config.ocr.timeoutMs },
        screenshotDir: config.screenshotDir,
        scriptTimeoutMs: config.scriptTimeoutMs,
        problems,
      }

      if (problems.length > 0) logger.warn(`computer-use: 环境自检发现 ${problems.length} 个问题`)
      return report
    },

    /**
     * Report each input path in detail, with what it is and how to install it.
     * @returns {Promise<object>} the transport report.
     */
    async transports() {
      const [virtualKeyboard, virtualMouse] = await Promise.all([
        virtualKeyboardAvailable(),
        virtualMouseAvailable(),
      ])

      const componentDir = 'components/vhfkey'
      const clientPresent = existsSync(VIRTUAL_HID_CLIENT)

      // The install instructions are the substance of this action, so they are computed from the machine's
      // actual state rather than fixed. With the driver already installed and running, the old fixed list told
      // a caller to rebuild it, reinstall it and reboot — three unnecessary and disruptive steps to restore a
      // client that one compile produces. That is what the first repair attempt here actually did.
      //
      // The driver is queried only when something is wrong: either the client is missing, or it is present and
      // a device failed to open. A healthy machine pays no extra process spawn.
      const somethingWrong = !clientPresent || !virtualMouse.available || !virtualKeyboard.available
      let driver = null
      let repair = null
      let install = []
      if (somethingWrong) {
        driver = await virtualHidDriverState()
        repair = virtualHidRemedy(driver)
        install = repair.steps
      }

      return {
        preference: config.input.preference ?? TRANSPORT_PREFERENCE,
        preferenceOverridden: config.input.preference !== null,
        transports: [
          {
            id: 'virtualmouse',
            kind: 'mouse',
            what: '自研 VHF 虚拟 HID 鼠标；绝对定位，实测误差不超过 1 像素，左右键与滚轮可用。',
            available: virtualMouse.available,
            reason: virtualMouse.reason,
            install,
          },
          {
            id: 'virtualkbd',
            kind: 'keyboard',
            what: '自研 VHF 虚拟 HID 键盘；作为真实设备进入输入栈。注意 type 只支持 ASCII，中文会明确失败并回退。',
            available: virtualKeyboard.available,
            reason: virtualKeyboard.reason,
            install,
          },
          {
            id: 'sendinput',
            kind: 'mouse+keyboard',
            what: 'Win32 SendInput；无需安装，始终可用，也是被加固的目标可能忽略的那一条。中文只有它打得出去。',
            available: true,
            reason: null,
            install: [],
          },
        ],
        clientPresent,
        // null when nothing is wrong, and when the client is present the probe itself is the evidence.
        driver,
        // The state-matched repair, as runnable steps: what "install" above is derived from.
        repair,
        componentDir,
        note: '可用性不等于能工作：报告来自打开设备与驱动应答。要证明输入真的到达，用 verify_pointer。',
      }
    },

    /**
     * Compile the user-mode client the device transports submit reports through.
     *
     * The device channel is the last resort in the automatic order and the most expensive to reach, so when a
     * caller does reach for it the client may already be gone: it is a gitignored build product, and any
     * working-tree cleanup deletes it while the installed driver keeps running. This is the action DSH calls
     * to put it back, rather than being handed a shell command it may or may not be able to run.
     *
     * It needs no WDK, no administrator and no reboot. When the machine cannot build it, the gaps come back
     * as data — which package is missing and what installs it — instead of as a compiler error naming a header
     * the caller has no way to place.
     *
     * @param {{scope?: string, timeoutMs?: number}} args - `client` (default) or `driver`.
     * @returns {Promise<object>} the build report, with `gaps` when the environment is short.
     */
    async build(args = {}) {
      const scope = args.scope ?? 'client'
      const timeoutMs = args.timeoutMs

      // The client is attempted for either scope. It is the half that needs no WDK, and its preflight is also
      // the only structured account of what this machine is missing — including the WDK, which it reports as a
      // driver gap that does not block the client.
      const client = await buildVirtualHidClient({ timeoutMs })

      if (!client.ok) {
        return {
          ok: false,
          scope,
          reason: client.reason,
          clientPresent: client.clientPresent,
          built: null,
          gaps: client.gaps,
          driverGaps: client.driverGaps,
          detail: client.detail,
          next:
            client.reason === 'environment'
              ? '补齐上面的 gaps 后重跑本动作。这些是编译客户端的全部要求：不需要 WDK、不需要管理员、不需要重启。'
              : '编译或链接失败（不是环境缺口）：detail 里是编译器与链接器的原始输出。',
        }
      }

      if (scope !== 'driver') {
        return {
          ok: true,
          scope: 'client',
          reason: null,
          clientPresent: true,
          built: client.built,
          gaps: [],
          driverGaps: client.driverGaps,
          driver: client.driver,
          detail: client.detail,
          next:
            client.driver?.running === true
              ? '客户端已重建，驱动也在运行：设备通道已经补齐。用 computer_env {action:"verify_pointer"} 证明输入真的到达。'
              : '客户端已重建，但驱动没在运行，设备通道仍然不通。驱动的缺口见 driverGaps。',
        }
      }

      // scope === 'driver'. The package additionally needs the WDK, and the WDK is the one thing that is
      // genuinely expensive to be missing, so it is reported before a build is attempted rather than after.
      if (client.driverGaps.length > 0) {
        return {
          ok: false,
          scope: 'driver',
          reason: 'environment',
          clientPresent: true,
          built: client.built,
          gaps: client.driverGaps,
          driverGaps: client.driverGaps,
          detail: client.detail,
          next:
            '驱动包需要 WDK 才能编译，本机没有。客户端已经修好了，设备通道只差驱动：' +
            '把 WDK 包放到 vendor/wdk/dl/wdk.nupkg 后重跑 scope:"driver"。',
        }
      }

      const driver = await buildVirtualHidDriver({ timeoutMs })
      return {
        ok: driver.ok,
        scope: 'driver',
        reason: driver.ok ? null : 'compile-failed',
        clientPresent: true,
        built: client.built,
        package: driver.package,
        gaps: [],
        driverGaps: [],
        detail: driver.detail,
        next: driver.ok
          ? '驱动包已编译。安装它需要管理员权限、会改动测试签名并要求重启，因此不在本工具内：运行 clean-install.ps1 后重启。'
          : '驱动编译失败：detail 里是原始输出。',
      }
    },

    /**
     * The pointer canary: move the real pointer, read it back, put it back.
     * @returns {Promise<object>} the verdict, cached for this process.
     */
    async verify_pointer() {      if (!existsSync(VIRTUAL_HID_CLIENT)) {
        // Nothing can be submitted without the client, so the canary cannot run — but the driver behind it may
        // well be up, and the repair that follows from that is a single compile rather than a driver install
        // and a reboot. Ask before prescribing.
        const driver = await virtualHidDriverState()
        const repair = virtualHidRemedy(driver)
        throw new ComputerUseError(
          `computer_env verify_pointer: 虚拟 HID 客户端不存在（${VIRTUAL_HID_CLIENT}），没有东西可以提交报告。` +
            `修法（${repair.scope}）：${repair.summary} ` +
            `下一步：${repair.steps[0]}`,
        )
      }
      const verdict = await verifyVirtualHidInput()
      return {
        ...verdict,
        // The verdict is cached, and a negative one also drops virtualkbd from the automatic order.
        cached: true,
        effect: verdict.works
          ? '虚拟 HID 鼠标确实产生了输入。'
          : '已记录为不可用：后续自动顺序会跳过虚拟键盘（它会对每个按键报成功却什么都不打）。',
        note: '本动作移动了真实指针（约屏宽 6% 后复位）。',
      }
    },

    /**
     * Which coordinate space this machine is in, with the measurements behind the answer.
     *
     * The question sounds like a setting and is not one. Windows gives every process its own view of the
     * desktop, chosen by that process's DPI awareness, and every API answers in that view without saying
     * so — so the same pointer reads (870,410) to an unaware process and (1088,513) to a per-monitor-aware
     * one, and both are correct. Anything that converts a screenshot coordinate into a click coordinate
     * has to know which view it is in, and the only way to know is to ask from inside it.
     *
     * @returns {Promise<object>} the space report, plus the derived model and what it implies.
     */
    async dpi() {
      const raw = await spaceReport()
      const aware = typeof raw.awareness === 'string' && raw.awareness !== '' && raw.awareness !== 'unaware'
      // Handed in rather than left to default: without it the model reported no monitors at all, while
      // `computer_screen {action:"structure"}` reported one for the same desktop. One fact, one answer.
      const monitors = monitorsFromReport(raw)
      const space = buildPixelSpace({
        awareness: raw.awareness,
        physical: {
          x: raw.logicalX ?? 0,
          y: raw.logicalY ?? 0,
          width: raw.deviceCapsWidth ?? raw.logicalWidth,
          height: raw.deviceCapsHeight ?? raw.logicalHeight,
        },
        logical: {
          x: raw.logicalX ?? 0,
          y: raw.logicalY ?? 0,
          width: raw.logicalWidth,
          height: raw.logicalHeight,
        },
        systemDpi: raw.deviceCapsDpi ?? raw.systemDpi,
        logicalDpi: 96,
        monitors,
      })

      const implications = []
      if (!(Math.abs(space.physicalScaleX - 1) < 0.001 && Math.abs(space.physicalScaleY - 1) < 0.001)) {
        implications.push(
          `这块屏幕是 ${space.physicalScaleX}x 缩放的：截图最大 ${space.logical.width}x${space.logical.height}，` +
            `实际 ${space.physical.width}x${space.physical.height}。图片上的坐标直接当点击坐标用会偏 ${Math.round((space.physicalScaleX - 1) * 100)}%。`,
        )
      } else {
        implications.push('缩放为 1:1：截图坐标与点击坐标同尺度，图片上的点可以直接换算到屏幕。')
      }
      if (space.mixedScale) {
        implications.push('多显示器缩放不一致：单一全局比例对这些屏幕只有一块是对的，跨屏坐标要按屏换算。')
      }
      if (space.pointerSpace === 'logical') {
        implications.push('点击坐标要落在逻辑空间（DPI 未感知的那一套数），不是物理像素。')
      } else {
        implications.push('点击坐标落在物理像素空间（本进程是 DPI 感知的）。')
      }

      return {
        action: 'dpi',
        awareness: raw.awareness,
        awarenessCode: raw.awarenessCode ?? null,
        requested: raw.requested ?? 'default',
        applied: raw.applied ?? null,
        systemDpi: raw.systemDpi ?? null,
        deviceCapsDpi: raw.deviceCapsDpi ?? null,
        // The logical view is a space an unaware process is put in. When this process is aware there is
        // no such view, so reporting one here (with logicalDpi 96 next to physicalDpi 120, and a size
        // identical to the physical one) described a space nothing was in. Null says that outright.
        logical: aware ? null : { x: raw.logicalX ?? 0, y: raw.logicalY ?? 0, width: raw.logicalWidth, height: raw.logicalHeight },
        logicalDpi: aware ? null : 96,
        // The display's ratio, not the process's: 1.25 with the pointer space still 1:1 is the whole
        // point of separating them.
        displayScale: space.displayScale,
        physical: { width: raw.deviceCapsWidth, height: raw.deviceCapsHeight },
        capture: { width: raw.captureWidth, height: raw.captureHeight, error: raw.captureError ?? null },
        scale: { x: space.physicalScaleX, y: space.physicalScaleY },
        pointerSpace: space.pointerSpace,
        monitors: space.monitors,
        mixedScale: space.mixedScale,
        warnings: space.warnings,
        implications,
        cursor: { width: (await readCursor()).cursorWidth ?? null },
        engines: {
          ocr: (() => {
            const status = ocrEngineStatus()
            return { found: status.found, executable: status.layout?.executable ?? null, running: status.process?.running === true }
          })(),
          detector: (() => {
            const status = detectorState(config)
            return { available: status.available, missing: status.missing, model: status.model.path, reason: status.reason }
          })(),
        },
        space,
        note:
          '本动作只读：它没有移动指针，也没有写文件（那次试截图写在临时目录并立刻删除）。' +
          'available 与坐标都来自当前进程的视角，不是屏幕设置的复述。',
      }
    },

    /**
     * Is the desktop this process is looking at the one the user is on?
     *
     * Read-only, and it answers the question that has to be answered before "the click did nothing"
     * is read as an application fault. Two different worlds produce the same reading: on a locked
     * session the input desktop is `Winlogon`, where injected input is discarded and a capture is of
     * the lock screen; from a session with no console the frame buffer can be a still image. In both,
     * a click can be delivered perfectly and change exactly zero pixels.
     *
     * @returns {Promise<object>} the desktop facts, with `interactive` and a `reason` when it is false.
     */
    async desktop() {
      const raw = await desktopAction('desktop')
      return {
        action: 'desktop',
        inputDesktop: raw.inputDesktop ?? null,
        threadDesktop: raw.threadDesktop ?? null,
        interactive: raw.interactive === true,
        shellWindow: raw.shellWindow ?? null,
        foreground: raw.foreground ?? null,
        // The reason is the product of this action: a bare `false` would leave the caller to guess
        // between a lock screen, a disconnected session and a helper on another desktop.
        reason: raw.reason ?? '',
        note:
          'interactive=false 时截图与注入输入描述的都是另一个桌面：随后的任何读数（包括像素变化 0%）说的都不是这个应用，' +
          '先解决会话/锁屏再谈输入。interactive=true 只说明桌面在用户眼前，不代表某个程序的某个控件一定会响应点击。',
      }
    },

    /**
     * Would a click at this point reach the window it is meant for?
     *
     * Read-only decomposition of the click precondition, so a caller can ask before acting and get a
     * named reason instead of discovering the problem as "nothing happened". Two separate facts:
     * whether the expected window holds the foreground (input goes to whatever does), and whether the
     * point at those coordinates actually belongs to it (something may be covering it).
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the verdict, with `allow` and a `reason` when it is false.
     */
    async click_guard(args = {}) {
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new ComputerUseError('computer_env click_guard: 需要 "x" 和 "y"（屏幕坐标）。')
      }
      const params = { X: Math.round(x), Y: Math.round(y) }
      const handle = optionalHandle(args.handle ?? args.expected)
      if (handle !== null) {
        params.Text = handle
        if (args.requireForeground !== false) params.Amount = 1
      }
      const raw = await desktopAction('clickguard', params)
      return {
        action: 'click_guard',
        x: Math.round(x),
        y: Math.round(y),
        expected: handle,
        allow: raw.allow === true,
        reason: raw.reason ?? '',
        foreground: raw.foreground ?? null,
        hit: raw.hit ?? null,
        owner: raw.owner ?? null,
        expectedWindow: raw.expected ?? null,
        note:
          'allow=false 是守卫在工作，不是报错：输入会送给前台窗口，前台不是目标时点下去就打在别人身上。' +
          'reason 直接说明是前台不对，还是那个坐标属于别的窗口（通常是 TOPMOST 覆盖窗）。',
      }
    },

    /**
     * Is the frame buffer moving at all?
     *
     * The check that has to pass before a pixel diff of 0 is read as anything about an application.
     * The default probe parks the pointer in a narrow band just above the taskbar, where a clock
     * repaints every second, and covers both layers that can be frozen: the composited frame and the
     * on-screen cursor. A band that is byte-identical after waiting cannot be a live desktop.
     *
     * Read-only apart from moving the pointer into the band, which is what puts the cursor inside the
     * measured rectangle.
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} whether the surface is live, with both hashes and the two frames.
     */
    async liveness(args = {}) {
      const seconds = args.waitSeconds === undefined || args.waitSeconds === null ? 6 : Math.round(Number(args.waitSeconds))
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120) {
        throw new ComputerUseError('computer_env liveness: "waitSeconds" 要在 1..120 之间。')
      }
      const params = { Amount: seconds }
      const region = parseRegion(args.region)
      if (region !== null) params.Region = `${region.x},${region.y},${region.width},${region.height}`
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      params.Path = join(config.screenshotDir, `liveness-${stamp}`)
      mkdirSync(config.screenshotDir, { recursive: true })

      const raw = await desktopAction('liveness', params, { timeoutMs: 150_000 })
      return {
        action: 'liveness',
        live: raw.live === true,
        // The reason is the product here: "false" on its own would leave the caller to guess between
        // a lock screen, a dead session and a probe rectangle that simply happens to be static.
        reason: raw.reason ?? '',
        waitedSeconds: raw.waitedSeconds ?? seconds,
        region: raw.region ?? null,
        movingProbe: raw.movingProbe ?? null,
        interactive: raw.interactive === true,
        pixelHashFirst: raw.pixelHashFirst ?? null,
        pixelHashSecond: raw.pixelHashSecond ?? null,
        changedPixels: raw.changedPixels ?? null,
        total: raw.total ?? null,
        percentChanged: raw.percentChanged ?? null,
        frame1: raw.frame1 ?? null,
        frame2: raw.frame2 ?? null,
        desktop: raw.desktop ?? null,
        note:
          raw.note ??
          'live=false 时不要用像素差解释任何应用行为：先怀疑桌面本身（锁屏 / 非交互会话 / 帧缓冲停滞）。',
      }
    },

    /**
     * What is standing between a click and its target, and what may be done about it.
     *
     * Reports every visible window whose rectangle covers the point, naming the ones that are
     * privileged to be there. Shell overlay surfaces may be minimized on request; anything else is
     * reported and never touched, because hiding a stranger's window is a decision this plugin will
     * not make on the caller's behalf.
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the covering windows, and what was done to the ones that may be.
     */
    async clear_path(args = {}) {
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new ComputerUseError('computer_env clear_path: 需要 "x" 和 "y"（被挡住的屏幕坐标）。')
      }
      const params = { X: Math.round(x), Y: Math.round(y) }
      if (args.act === true) params.Act = []
      const raw = await desktopAction('clear-path', params, { timeoutMs: 60_000 })
      const dismissed = Array.isArray(raw.dismissed) ? raw.dismissed : []
      const reported = Array.isArray(raw.reportedNotTouched) ? raw.reportedNotTouched : []
      return {
        action: 'clear_path',
        requested: { x: Math.round(x), y: Math.round(y) },
        acted: raw.acted === true,
        cleared: raw.cleared === true,
        reason: raw.reason ?? '',
        dismissedCount: raw.dismissedCount ?? dismissed.length,
        dismissed,
        reportedNotTouchedCount: raw.reportedNotTouchedCount ?? reported.length,
        reportedNotTouched: reported,
        beforeOwner: raw.beforeOwner ?? null,
        afterOwner: raw.afterOwner ?? null,
        note:
          raw.note ??
          'dismissed 里是被最小化的 shell 覆盖层（动作是 SW_MINIMIZE）；reportedNotTouched 里是只报告、没动手的窗口。默认只报不处置，act:true 才处置。',
      }
    },

    /**
     * Which window owns a point, and its ancestor chain.
     *
     * Read-only. The chain is what distinguishes "the click hit the target", "the click hit something
     * covering the target", and "the click hit a browser control embedded in the target" — three
     * readings that look identical when all a caller has is a pixel count of zero.
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the hit window, its root, the chain, and what else covers the point.
     */
    async point_tree(args = {}) {
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new ComputerUseError('computer_env point_tree: 需要 "x" 和 "y"（屏幕坐标）。')
      }
      const params = { X: Math.round(x), Y: Math.round(y) }
      if (args.wide === true) params.Wide = []
      const raw = await desktopAction('pointtree', params, { timeoutMs: 60_000 })
      return {
        action: 'point_tree',
        x: Math.round(x),
        y: Math.round(y),
        hit: raw.hit ?? null,
        root: raw.root ?? null,
        chain: Array.isArray(raw.chain) ? raw.chain : [],
        covering: Array.isArray(raw.covering) ? raw.covering : null,
        coveringCount: raw.coveringCount ?? null,
        note: 'hit 是那个坐标上的窗口，root 是它的顶层祖先，chain 是从 hit 到 root 的父链。',
      }
    },

    /**
     * Inject one click and measure whether it produced a visible change.
     *
     * The measurement that separates the three readings a bare "0% pixels changed" conflates: a dead
     * desktop (every capture is a still image), a click that never arrived, and a click that arrived
     * perfectly at a control that shows nothing. The helper proves the frame buffer is live and that
     * the click was delivered, reports the foreground before and after, and names a verdict; this
     * action adds the interval each capture covered and the transport that carried the input.
     *
     * This one does inject input -- it is the only `computer_env` action besides `verify_pointer` that
     * touches the desktop -- so it is asked for by name rather than run as part of a probe.
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the verdict, the two captures and the measured difference.
     */
    async verify_input(args = {}) {
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new ComputerUseError('computer_env verify_input: 需要 "x" 和 "y"（点击的屏幕坐标）。')
      }
      const region = parseRegion(args.region)
      const handle = optionalHandle(args.handle)
      if (region === null && handle === null) {
        throw new ComputerUseError(
          'computer_env verify_input: 需要 "region"（盯着看的屏幕区域）或 "handle"（整窗）。没有它就只有一个百分比，说不出哪里变了。',
        )
      }
      const button = typeof args.button === 'string' && args.button !== '' ? args.button : 'left'
      if (!['left', 'right', 'middle'].includes(button)) {
        throw new ComputerUseError('computer_env verify_input: "button" 只能是 left、right 或 middle。')
      }
      const gapMs = args.gapMs === undefined || args.gapMs === null ? 60 : Math.round(Number(args.gapMs))
      if (!Number.isFinite(gapMs) || gapMs < 0 || gapMs > 2000) {
        throw new ComputerUseError('computer_env verify_input: "gapMs" 要在 0..2000 之间（按下与抬起之间的间隔）。')
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const base = join(config.screenshotDir, `verify-input-${stamp}`)
      mkdirSync(config.screenshotDir, { recursive: true })

      const params = { X: Math.round(x), Y: Math.round(y), Button: button, GapMs: gapMs, Path: base }
      if (region !== null) {
        params.Region = `${region.x},${region.y},${region.width},${region.height}`
      } else {
        const target = await windowByHandle(handle)
        if (target === null) throw new ComputerUseError(`computer_env verify_input: 找不到句柄为 ${handle} 的窗口。`)
        const box = {
          x: Number(target.x ?? 0),
          y: Number(target.y ?? 0),
          width: Number(target.width ?? 0),
          height: Number(target.height ?? 0),
        }
        if (box.width <= 0 || box.height <= 0) throw new ComputerUseError(`computer_env verify_input: 窗口 ${handle} 没有面积，无法比较。`)
        params.Region = `${box.x},${box.y},${box.width},${box.height}`
      }

      const raw = await desktopAction('verify-input', params, { timeoutMs: 120_000 })
      return {
        action: 'verify_input',
        verdict: raw.verdict ?? null,
        reason: raw.reason ?? '',
        desktop: raw.desktop ?? null,
        dpi: raw.dpi ?? null,
        target: raw.target ?? { x: Math.round(x), y: Math.round(y), button, gapMs },
        cursor: raw.cursor ?? null,
        owner: raw.owner ?? null,
        foregroundBefore: raw.foregroundBefore ?? null,
        foregroundAfter: raw.foregroundAfter ?? null,
        foregroundStable: raw.foregroundStable === true,
        region: raw.region ?? null,
        frame: raw.frame ?? null,
        inject: raw.inject ?? null,
        note:
          raw.note ??
          'verdict 只描述这一次读数。要靠它下结论，就再做一次已知会变的对照（同一个窗口里换一个会变的控件），两者一起才说明问题在哪。',
      }
    },

    /**
     * Measure where a screenshot's pixels really are, by drawing a reference cursor mark and finding it.
     *
     * Every conversion elsewhere in this plugin is arithmetic over sizes Windows reported, and arithmetic
     * cannot see a capture path that resamples, a remote session that scales on its way to the client, or a
     * helper whose DPI awareness differs from the one assumed. This action can, because it measures the
     * whole pipeline at once: put a mark where the pointer is, capture, find the mark, and compare.
     *
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the measurement, and the space it produces.
     */
    async calibrate(args = {}) {
      const raw = await spaceReport()
      const space = buildPixelSpace({
        awareness: raw.awareness,
        physical: {
          x: raw.logicalX ?? 0,
          y: raw.logicalY ?? 0,
          width: raw.deviceCapsWidth ?? raw.logicalWidth,
          height: raw.deviceCapsHeight ?? raw.logicalHeight,
        },
        logical: {
          x: raw.logicalX ?? 0,
          y: raw.logicalY ?? 0,
          width: raw.logicalWidth,
          height: raw.logicalHeight,
        },
        systemDpi: raw.deviceCapsDpi ?? raw.systemDpi,
        logicalDpi: 96,
      })

      const area = args.region !== undefined ? parseCalibrationArea(args.region) : null
      const wantsWindow = args.capture === 'window' || args.handle !== undefined

      if (wantsWindow) {
        // A window capture has its own origin, and on this machine it is not the window's: the framework
        // reports the harness at (40,20) and draws it somewhere else in the bitmap, so every coordinate
        // derived from a window capture is off by that difference until it is measured. This is the
        // measurement.
        const handle = Number(args.handle)
        if (!Number.isFinite(handle) || handle <= 0) {
          throw new ComputerUseError('computer_env calibrate: capture:"window" 需要 "handle"（窗口句柄）。')
        }
        const target = await windowByHandle(handle)
        if (target === null) throw new ComputerUseError(`computer_env calibrate: 找不到句柄为 ${handle} 的窗口。`)

        const measured = await measureWindowCapture({
          handle,
          window: { x: target.x, y: target.y, width: target.width, height: target.height },
          scratchDir: config.calibration?.scratchDir ?? undefined,
          inset: Number.isFinite(args.inset) ? args.inset : undefined,
          settleMs: Number.isFinite(args.settleMs) ? args.settleMs : undefined,
          keepScreenshots: args.keepScreenshots === true,
          move: (x, y) => desktopAction('move', { X: x, Y: y, Duration: 0.02 }),
          cursor: () => readCursor(),
          cursorMetrics: () => readCursor(),
          capture: ({ path, drawCursor, handle: captureHandle }) =>
            capture(path, drawCursor ? { handle: captureHandle, drawCursor: true } : { handle: captureHandle }),
        })
        const removed = measured.cleanup === null ? 0 : measured.cleanup()
        const verdict = []
        if (!measured.ok) verdict.push('有探针没测到：先看 errors 与 probes 里的 reason。')
        if (Math.abs(measured.bitmapOrigin.x) > 2 || Math.abs(measured.bitmapOrigin.y) > 2) {
          verdict.push(
            `窗口位图的原点与窗口原点相差 (${measured.bitmapOrigin.x}, ${measured.bitmapOrigin.y}) px：` +
              '用 computer_window 的 x/y 当截图原点，每个坐标都会偏这么多。',
          )
        } else {
          verdict.push('窗口位图原点与窗口原点一致：窗口截图可以直接用 GetWindowRect 换算。')
        }
        if (measured.scale.x !== 1 || measured.scale.y !== 1) {
          verdict.push(`位图被缩放了 ${measured.scale.x}x / ${measured.scale.y}y，图片距离要先乘这个比例。`)
        }

        // `cleanup` is a function and cannot cross a JSON boundary, and an explicit `undefined` key does
        // not either: `JSON.stringify` drops it, so the object that came back was not the object that
        // went out, and the caller rejected the whole result as "not lossless JSON". Removing the key
        // is the fix; keeping it with an undefined value is not.
        const { cleanup: discardedCleanup, ...measuredFields } = measured
        void discardedCleanup
        return toJsonSafe({
          action: 'calibrate',
          capture: 'window',
          ...measuredFields,
          screenshotsRemoved: removed,
          verdict,
          note: '本动作移动了真实指针（每个探针一次，测完复位），并写了两张窗口截图，默认删除。',
        })
      }

      const result = await measureImageMapping({
        space,
        area,
        scratchDir: config.calibration?.scratchDir ?? undefined,
        inset: Number.isFinite(args.inset) ? args.inset : undefined,
        settleMs: Number.isFinite(args.settleMs) ? args.settleMs : undefined,
        keepScreenshots: args.keepScreenshots === true,
        verify: args.verify !== false,
        move: (x, y) => desktopAction('move', { X: x, Y: y, Duration: 0.02 }),
        cursor: () => readCursor(),
        cursorMetrics: () => readCursor(),
        capture: ({ path, drawCursor }) => (drawCursor ? capture(path, { drawCursor: true }) : capture(path)),
      })

      const removed = result.cleanup === null ? 0 : result.cleanup()
      if (result.space !== null) {
        // Recorded together with the desktop it was measured against, so a later call can tell whether the
        // measurement still applies. A scale change between here and then makes every coordinate in it mean
        // something else.
        setMeasuredSpace(result.space, space)
        logger.info(
          `computer-use: 标定完成，残差 ${result.residualPx} px，比例 ${result.mapping.imagePerPointerX}x` +
            `${result.mapping.imagePerPointerX === 1 ? '（1:1）' : ''}，${result.space.pointerSpace} 空间`,
        )
      } else {
        logger.warn(`computer-use: 标定没有得到可用的坐标空间：${result.spaceError}`)
      }

      const verdict = []
      if (!result.ok) {
        verdict.push('有探针没测到：读数不完整，先看 errors 与 probes 里的 reason。')
      }
      if (result.residualPx !== null && result.residualPx > 3) {
        verdict.push('残差偏大：换算出的点击坐标可信度下降，建议在静止画面重标。')
      }
      if (result.mapping.scale === 'assumed') {
        verdict.push('只测到一个位置：只修正了平移，比例仍是假设的 1。')
      }
      if (Math.abs(result.mapping.imagePerPointerX - 1) < 0.002 && Math.abs(result.mapping.imagePerPointerY - 1) < 0.002) {
        verdict.push('实测比例是 1:1：这台机器上截图坐标与点击坐标同尺度，图片上的点可以直接用。')
      }
      if (result.space !== null) {
        verdict.push('已记录本次标定：computer_screen {action:"structure"} 在同样的截图尺寸下会直接用它。')
      }

      // Same reason as the window branch above: a function or an undefined-valued key does not survive
      // serialisation, and the caller checks that it does.
      const { cleanup: discardedResultCleanup, ...resultFields } = result
      void discardedResultCleanup
      return toJsonSafe({
        action: 'calibrate',
        ...resultFields,
        screenshotsRemoved: removed,
        area: area ?? { x: space.logical.x, y: space.logical.y, width: space.logical.width, height: space.logical.height },
        verdict,
        inUse: measuredSpace !== null,
        note:
          '本动作移动了真实指针（每个探针一次，测完复位），并为每个探针写了两张截图，' +
          '默认删除。keepScreenshots:true 会留下它们，供人看这次测量是怎么得出的。',
      })
    },
  }
}

/**
 * Accept a calibration region as an object or as an `x,y,width,height` string.
 * @param {object|string} value - the region.
 * @returns {{x: number, y: number, width: number, height: number}} the rectangle.
 * @throws {ComputerUseError} when the shape is wrong.
 */
function parseCalibrationArea(value) {
  let area
  if (typeof value === 'string') {
    const parts = value.split(',').map((part) => Number(part.trim()))
    if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
      throw new ComputerUseError(`computer_env calibrate: region 必须是 "x,y,width,height"，收到 ${JSON.stringify(value)}`)
    }
    area = { x: parts[0], y: parts[1], width: parts[2], height: parts[3] }
  } else if (value !== null && typeof value === 'object') {
    area = { x: Number(value.x ?? 0), y: Number(value.y ?? 0), width: Number(value.width), height: Number(value.height) }
  } else {
    throw new ComputerUseError(`computer_env calibrate: region 必须是对象或 "x,y,width,height" 字符串。`)
  }
  if (!(area.width > 0) || !(area.height > 0)) {
    throw new ComputerUseError(`computer_env calibrate: region 的 width 与 height 必须为正数。`)
  }
  return { x: Math.round(area.x), y: Math.round(area.y), width: Math.round(area.width), height: Math.round(area.height) }
}
