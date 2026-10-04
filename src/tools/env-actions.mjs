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
import { existsSync } from 'node:fs'
import {
  DESKTOP_SCRIPT,
  INPUT_TRANSPORTS,
  OCR_SCRIPT,
  TRANSPORT_PREFERENCE,
  VIRTUAL_HID_CLIENT,
  desktop,
  verifyVirtualHidInput,
  virtualKeyboardAvailable,
  virtualMouseAvailable,
} from '../core/index.mjs'
import { ComputerUseError } from './shared.mjs'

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
      if (!existsSync(VIRTUAL_HID_CLIENT)) {
        problems.push('虚拟 HID 客户端不存在：设备输入通道不可用，输入会回退到 SendInput。')
      }

      let screen = null
      let cursor = null
      let foreground = null
      try {
        screen = await desktop('screen')
      } catch (error) {
        problems.push(`读取屏幕尺寸失败：${message(error)}`)
      }
      try {
        cursor = await desktop('cursor')
      } catch (error) {
        problems.push(`读取指针位置失败：${message(error)}`)
      }
      try {
        foreground = await desktop('foreground')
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
          note: '可用性只代表设备能被打开、驱动有应答；输入是否真的到达，只有 click 的落点校验和 computer_env {action:"verify_pointer"} 能回答。',
        },
        paths: paths(),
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
      const buildSteps = [
        `powershell -File ${componentDir}/build.ps1   # 构建客户端与驱动（需要 WDK）`,
        `powershell -File ${componentDir}/clean-install.ps1   # 先删驱动包再装，否则旧设备节点删不掉`,
        '重启：已安装的驱动要重启后才进入输入栈',
        'computer_env {action:"verify_pointer"}   # 唯一能证明设备真的产生了输入的一步',
      ]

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
            install: buildSteps,
          },
          {
            id: 'virtualkbd',
            kind: 'keyboard',
            what: '自研 VHF 虚拟 HID 键盘；作为真实设备进入输入栈。注意 type 只支持 ASCII，中文会明确失败并回退。',
            available: virtualKeyboard.available,
            reason: virtualKeyboard.reason,
            install: buildSteps,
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
        clientPresent: existsSync(VIRTUAL_HID_CLIENT),
        componentDir,
        note: '可用性不等于能工作：报告来自打开设备与驱动应答。要证明输入真的到达，用 verify_pointer。',
      }
    },

    /**
     * The pointer canary: move the real pointer, read it back, put it back.
     * @returns {Promise<object>} the verdict, cached for this process.
     */
    async verify_pointer() {
      if (!existsSync(VIRTUAL_HID_CLIENT)) {
        throw new ComputerUseError(
          `computer_env verify_pointer: 虚拟 HID 客户端不存在（${VIRTUAL_HID_CLIENT}）。` +
            '先运行 components/vhfkey/build.ps1，再运行 clean-install.ps1，重启后再验证。',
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
  }
}
