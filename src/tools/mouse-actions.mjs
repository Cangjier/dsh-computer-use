/**
 * `computer_mouse` actions.
 *
 * `click` and `click_client` come straight from the core, guards included. `move` and `scroll` are
 * built here out of the same primitives, with the same arrival check `click` uses: a transport that
 * cannot position the pointer is skipped rather than trusted, because a device that accepts a report
 * and moves nothing is indistinguishable from success at the API level.
 *
 * @module computer-use/tools/mouse-actions
 */
import {
  TRANSPORT_PREFERENCE,
  click as coreClick,
  clickClient as coreClickClient,
  desktop,
  virtualMouseInput,
} from '../core/index.mjs'
import { ComputerUseError } from './shared.mjs'

/** Three pixels of slack: absolute positioning quantises the desktop onto 0..32767 and rounds. */
const ARRIVAL_TOLERANCE = 3

/** Turn any thrown value into a message worth showing a caller. */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Require a finite number. */
function requireNumber(value, where) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new ComputerUseError(`computer_mouse: ${where} 需要数字。`)
  return number
}

/**
 * Build the `computer_mouse` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createMouseActions(config, logger) {
  /**
   * Move the pointer and confirm it arrived, trying the mouse transports in order.
   * @param {number} x - screen x.
   * @param {number} y - screen y.
   * @param {string|undefined} requested - a transport the caller insisted on.
   * @returns {Promise<{x: number, y: number, transport: string}>} where the pointer was confirmed.
   */
  async function movePointer(x, y, requested) {
    const order = requested ? [requested] : TRANSPORT_PREFERENCE.mouse
    const failures = []
    for (const transport of order) {
      try {
        if (transport === 'virtualmouse') {
          await virtualMouseInput('move', { x, y })
        } else if (transport === 'sendinput') {
          await desktop('move', { X: Math.round(x), Y: Math.round(y), Duration: 0.05 })
        } else {
          throw new ComputerUseError(`未知的输入传输：${transport}`)
        }
        const at = await desktop('cursor')
        if (Math.abs(at.x - Math.round(x)) > ARRIVAL_TOLERANCE || Math.abs(at.y - Math.round(y)) > ARRIVAL_TOLERANCE) {
          throw new ComputerUseError(`指针未到达目标（停在 ${at.x},${at.y}）`)
        }
        return { x: at.x, y: at.y, transport }
      } catch (error) {
        failures.push(`${transport}: ${message(error)}`)
      }
    }
    throw new ComputerUseError(`所有鼠标传输都没能把指针放到 ${Math.round(x)},${Math.round(y)}：${failures.join(' | ')}`)
  }

  return {
    /**
     * Move the pointer and confirm it arrived.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} where the pointer is.
     */
    async move(args) {
      const x = requireNumber(args.x, '"x"')
      const y = requireNumber(args.y, '"y"')
      const at = await movePointer(x, y, args.transport)
      return { action: 'move', ...at }
    },

    /**
     * Click a screen coordinate, optionally declaring which window it is meant for.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} where the click went.
     */
    async click(args) {
      const x = requireNumber(args.x, '"x"')
      const y = requireNumber(args.y, '"y"')
      const spec = { x, y }
      if (args.handle !== undefined) spec.handle = Number(args.handle)
      if (typeof args.button === 'string' && args.button !== '') spec.button = args.button
      if (Number.isFinite(Number(args.count))) spec.count = Number(args.count)
      if (args.double === true) spec.double = true
      if (typeof args.transport === 'string' && args.transport !== '' && args.transport !== 'auto') spec.transport = args.transport

      const at = await coreClick(spec)
      return { action: 'click', button: spec.button ?? 'left', count: spec.double === true ? 2 : spec.count ?? 1, ...at }
    },

    /**
     * Click a position given in a window's client coordinates.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} the outcome, with the conversion echoed.
     */
    async click_client(args) {
      const handle = Number(args.handle)
      if (!Number.isFinite(handle) || handle <= 0) {
        throw new ComputerUseError('computer_mouse click_client: 需要 "handle"（窗口句柄）。')
      }
      const client = args.client
      if (client === null || typeof client !== 'object' || !Number.isFinite(Number(client.x)) || !Number.isFinite(Number(client.y))) {
        throw new ComputerUseError('computer_mouse click_client: 需要 "client" {x,y}（客户区坐标，不是屏幕坐标）。')
      }
      const options = {}
      if (typeof args.button === 'string' && args.button !== '') options.button = args.button
      if (Number.isFinite(Number(args.count))) options.count = Number(args.count)
      if (args.double === true) options.double = true
      if (args.offset !== undefined && args.offset !== null) options.offset = { x: Number(args.offset.x), y: Number(args.offset.y) }
      if (typeof args.transport === 'string' && args.transport !== '' && args.transport !== 'auto') options.transport = args.transport

      const outcome = await coreClickClient(handle, { x: Number(client.x), y: Number(client.y) }, options)
      return { action: 'click_client', ...outcome }
    },

    /**
     * Scroll the window under the pointer.
     * @param {object} args - the tool arguments.
     * @returns {Promise<object>} what was scrolled and how.
     */
    async scroll(args) {
      const notches = Math.round(requireNumber(args.notches, '"notches"'))
      let at = null
      if (args.at !== undefined && args.at !== null) {
        const x = requireNumber(args.at.x, '"at.x"')
        const y = requireNumber(args.at.y, '"at.y"')
        at = await movePointer(x, y, args.transport)
      }

      const order = args.transport ? [args.transport] : TRANSPORT_PREFERENCE.mouse
      const failures = []
      for (const transport of order) {
        try {
          if (transport === 'virtualmouse') {
            await virtualMouseInput('scroll', { notches })
            return { action: 'scroll', notches, at, transport }
          }
          if (transport === 'sendinput') {
            await desktop('scroll', { Amount: notches })
            return { action: 'scroll', notches, at, transport }
          }
          throw new ComputerUseError(`未知的输入传输：${transport}`)
        } catch (error) {
          failures.push(`${transport}: ${message(error)}`)
        }
      }
      throw new ComputerUseError(`所有能滚轮的传输都失败：${failures.join(' | ')}`)
    },
  }
}
