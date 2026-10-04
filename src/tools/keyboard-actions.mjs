/**
 * `computer_keyboard` actions.
 *
 * The core already tries the keyboard transports in order and reports which one ran, falling through
 * on failure — which is what makes Chinese text work at all, since the device transports refuse it.
 * What is added here is the focus guard: naming a window raises it and checks it before a single
 * character is sent.
 *
 * @module computer-use/tools/keyboard-actions
 */
import { desktop, sendKey, typeText } from '../core/index.mjs'
import { ComputerUseError } from './shared.mjs'

/**
 * Build the `computer_keyboard` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createKeyboardActions(config, logger) {
  /**
   * Raise the named window and refuse when it did not come forward.
   * @param {string|number|undefined} handle - the caller's handle, if any.
   * @param {string} action - the calling action, for error messages.
   * @returns {Promise<object|null>} the verified foreground window, or null when no handle was given.
   */
  async function ensureFocused(handle, action) {
    if (handle === undefined || handle === null) return null
    const wanted = Number(handle)
    if (!Number.isFinite(wanted) || wanted <= 0) {
      throw new ComputerUseError(`computer_keyboard ${action}: "handle" 必须是正整数窗口句柄（用 computer_window {action:"windows"} 取）。`)
    }
    await desktop('focus', { X: wanted })
    const front = await desktop('foreground')
    if (Number(front.handle) !== wanted) {
      throw new ComputerUseError(
        `computer_keyboard ${action}: 拒绝输入：目标窗口 ${wanted} 不在前台（当前是 ${front.handle} "${front.title}"）。` +
          '按键会送到前台窗口，送错就会打进别的程序。',
      )
    }
    return front
  }

  /** The transport override, when the caller named one. */
  function transportOf(args) {
    return typeof args.transport === 'string' && args.transport !== '' && args.transport !== 'auto' ? args.transport : undefined
  }

  return {
    /**
     * Type text into the focused window, or into a named one.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} which path typed it.
     */
    async type(args) {
      if (typeof args.text !== 'string' || args.text === '') {
        throw new ComputerUseError('computer_keyboard type: 需要 "text"（要输入的文字）。')
      }
      const front = await ensureFocused(args.handle, 'type')
      const options = {}
      const transport = transportOf(args)
      if (transport !== undefined) options.transport = transport

      const result = await typeText(args.text, options)
      logger.info(`computer-use: 输入 ${args.text.length} 个字符，通道 ${result.transport}`)
      return {
        action: 'type',
        length: args.text.length,
        foreground: front,
        ...result,
        note: '没有任何到达校验：文字是否落进字段，要用 computer_locate {action:"read"} 读回来确认。',
      }
    },

    /**
     * Press one key or one chord.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} which path sent it.
     */
    async key(args) {
      if (typeof args.chord !== 'string' || args.chord === '') {
        throw new ComputerUseError('computer_keyboard key: 需要 "chord"（例如 "ENTER"、"^a"、"%{F4}"、"^+s"）。')
      }
      const front = await ensureFocused(args.handle, 'key')
      const options = {}
      const transport = transportOf(args)
      if (transport !== undefined) options.transport = transport

      const result = await sendKey(args.chord, options)
      logger.info(`computer-use: 发送按键 ${args.chord}，通道 ${result.transport}`)
      return {
        action: 'key',
        chord: args.chord,
        foreground: front,
        ...result,
        note: '一次一个和弦：下一个动作要看得到这一步的结果。',
      }
    },
  }
}
