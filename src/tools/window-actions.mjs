/**
 * `computer_window` actions.
 *
 * Two of these are guards rather than conveniences: `foreground` reports where input will really
 * go, and `focus` reports whether the window actually came forward. Everything else here is a
 * lookup or arithmetic.
 *
 * @module computer-use/tools/window-actions
 */
import {
  CONTENT_OFFSET,
  clientToScreen,
  desktop,
  findWindow,
  windowByHandle,
  windows as listWindows,
} from '../core/index.mjs'
import { ComputerUseError } from './shared.mjs'

/** Require a window handle that can actually be compared with the ones Windows reports. */
function requireHandle(value) {
  const handle = Number(value)
  if (!Number.isFinite(handle) || handle <= 0) {
    throw new ComputerUseError('computer_window: 需要 "handle"（正整数窗口句柄，用 action "windows" 取）。')
  }
  return handle
}

/** Require a {x,y} point. */
function requirePoint(value, where) {
  if (value === null || typeof value !== 'object' || !Number.isFinite(Number(value.x)) || !Number.isFinite(Number(value.y))) {
    throw new ComputerUseError(`computer_window ${where}: 需要 {x,y} 数字坐标。`)
  }
  return { x: Number(value.x), y: Number(value.y) }
}

/**
 * Build the `computer_window` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createWindowActions(config, logger) {
  return {
    /**
     * List visible top-level windows.
     * @returns {Promise<object>} the list.
     */
    async windows() {
      const list = await listWindows()
      return { action: 'windows', count: list.length, windows: list }
    },

    /**
     * Find a window by title, process id or minimum width.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the first match, or null.
     */
    async find(args) {
      const query = {}
      if (typeof args.title === 'string' && args.title !== '') query.title = args.title
      if (Number.isFinite(Number(args.pid))) query.pid = Number(args.pid)
      if (Number.isFinite(Number(args.minWidth))) query.minWidth = Number(args.minWidth)
      if (Object.keys(query).length === 0) {
        throw new ComputerUseError('computer_window find: 至少给一个条件：title、pid 或 minWidth。')
      }
      const window = await findWindow(query)
      return { action: 'find', query, window, note: window === null ? '没有匹配的窗口——这是一个事实，不是错误；用 windows 列出全部再挑句柄。' : null }
    },

    /**
     * Report the foreground window.
     * @returns {Promise<object>} the window.
     */
    async foreground() {
      const front = await desktop('foreground')
      return { action: 'foreground', ...front }
    },

    /**
     * Raise a window and report whether it really came forward.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the outcome.
     */
    async focus(args) {
      const handle = requireHandle(args.handle)
      const target = await windowByHandle(handle)
      if (target === null) throw new ComputerUseError(`computer_window focus: 找不到句柄为 ${handle} 的窗口。`)
      await desktop('focus', { X: handle })
      const front = await desktop('foreground')
      const focused = Number(front.handle) === handle
      return {
        action: 'focus',
        requested: { handle, title: target.title },
        foreground: front,
        focused,
        note: focused
          ? '窗口已在前台。'
          : '窗口没有到前台：接下来发给它的按键会落在别的程序上。有些窗口会拒绝激活，也有些会稍后自己把前台还回去。',
      }
    },

    /**
     * The content offset between a window's corner and its content area.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the offset, or the aim of the measuring click.
     */
    async calibrate(args) {
      // Arguments are validated before the world is consulted, so a malformed call never spawns a
      // process or looks a window up.
      const handle = requireHandle(args.handle)
      const client = requirePoint(args.client, 'calibrate')
      const target = await windowByHandle(handle)
      if (target === null) throw new ComputerUseError(`computer_window calibrate: 找不到句柄为 ${handle} 的窗口。`)
      const windowOrigin = { x: Number(target.x), y: Number(target.y) }
      const provisional = args.offset === undefined ? CONTENT_OFFSET : requirePoint(args.offset, 'calibrate offset')
      const aim = clientToScreen(windowOrigin, client, provisional)

      if (args.arrived !== undefined) {
        const arrived = requirePoint(args.arrived, 'calibrate arrived')
        return {
          action: 'calibrate',
          mode: 'compute',
          offset: { x: aim.x - windowOrigin.x - arrived.x, y: aim.y - windowOrigin.y - arrived.y },
          aim,
          arrived,
          client,
          windowOrigin,
          note: '窗口自那次点击以来不能移动过，否则这个偏移是错的。把它传给 click_client 的 "offset"。',
        }
      }

      // The measuring form. Focus is checked first, because a click sent while another window is in
      // front would measure that other window.
      await desktop('focus', { X: handle })
      const front = await desktop('foreground')
      if (Number(front.handle) !== handle) {
        throw new ComputerUseError(
          `computer_window calibrate: 拒绝测量：目标窗口 ${handle} 不在前台（当前是 ${front.handle} "${front.title}"）。`,
        )
      }
      await desktop('move', { X: aim.x, Y: aim.y, Duration: 0.05 })
      await desktop('click', { X: aim.x, Y: aim.y, Button: 'left', Count: 1 })
      logger.info(`computer-use: 校准点击落在 ${aim.x},${aim.y}`)
      return {
        action: 'calibrate',
        mode: 'probe',
        aim,
        provisional,
        client,
        windowOrigin,
        note:
          '已按暂定偏移发出一次真实点击。让应用告诉你它收到的 client 坐标，再带 "arrived" 调用一次本动作，就得到该窗口的 offset。' +
          '应用从不报告落点时，无法区分「偏移算错」和「点击根本没到」——那种情况先用 verify_pointer。',
      }
    },
  }
}
