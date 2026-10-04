/**
 * `computer_screen` actions.
 *
 * Thin by design: the core already knows how to ask the helper for a capture, a pointer position or
 * the display metrics. What is added here is the argument shape a model actually writes — a region
 * as either a string or an object, and a unique default file name so two captures in a row do not
 * overwrite each other.
 *
 * @module computer-use/tools/screen-actions
 */
import { join, resolve } from 'node:path'
import { cursor as readCursor, screenSize, screenshot as capture } from '../core/index.mjs'
import { parseRegion } from '../core/ocr.mjs'
import { ComputerUseError } from './shared.mjs'

/** A collision-free scratch name for a capture the caller did not name. */
function defaultCapturePath(directory) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(directory, `shot-${stamp}.png`)
}

/**
 * Build the `computer_screen` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createScreenActions(config, logger) {
  return {
    /**
     * Capture the screen, one window, or a rectangle.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the capture and the rectangle it covers.
     */
    async screenshot(args, context) {
      const region = parseRegion(args.region)
      if (region !== null && args.handle !== undefined) {
        throw new ComputerUseError('computer_screen screenshot: 请二选一：handle（整窗）或 region（屏幕区域）。')
      }
      const target =
        typeof args.path === 'string' && args.path !== ''
          ? resolve(context.cwd, args.path)
          : defaultCapturePath(config.screenshotDir)

      const options = region !== null ? { region } : args.handle !== undefined ? { handle: Number(args.handle) } : {}
      const shot = await capture(target, options)
      logger.info(`computer-use: 截图 ${shot.path}（${shot.width}x${shot.height} @ ${shot.x},${shot.y}）`)
      return { action: 'screenshot', ...shot }
    },

    /**
     * Read the pointer position.
     * @returns {Promise<object>} the position.
     */
    async cursor() {
      const at = await readCursor()
      return { action: 'cursor', ...at }
    },

    /**
     * Read the display metrics.
     * @returns {Promise<object>} the metrics.
     */
    async size() {
      const size = await screenSize()
      return { action: 'size', ...size }
    },
  }
}
