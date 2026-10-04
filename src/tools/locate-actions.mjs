/**
 * `computer_locate` actions.
 *
 * Every action here takes its own capture: one screenshot, one recognition, and the results are
 * mapped from the image's own coordinates into screen coordinates before they are returned. The
 * mapping is the part that must not be skipped — with a window capture the origin is not (0,0), and
 * a coordinate that ignored that lands a click one window-origin away from its target.
 *
 * @module computer-use/tools/locate-actions
 */
import { join, resolve } from 'node:path'
import { clickText, screenshot as capture } from '../core/index.mjs'
import { findLines, parseRegion, recogniseImage } from '../core/ocr.mjs'
import { ComputerUseError } from './shared.mjs'

/** A collision-free scratch name for a capture the caller did not name. */
function defaultCapturePath(directory) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(directory, `look-${stamp}.png`)
}

/**
 * Build the `computer_locate` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {Record<string, Function>} action handlers.
 */
export function createLocateActions(config, logger) {
  /**
   * Take the capture one of the reading actions works from, and return it with its screen origin.
   * @param {object} args - the tool arguments.
   * @param {object} context - the tool context.
   * @param {string} action - the calling action, for error messages.
   * @returns {Promise<object>} the capture result.
   */
  async function captureFor(args, context, action) {
    const region = parseRegion(args.region)
    if (region !== null && args.handle !== undefined) {
      throw new ComputerUseError(`computer_locate ${action}: 请二选一：handle（整窗）或 region（屏幕区域）。`)
    }
    const target =
      typeof args.path === 'string' && args.path !== ''
        ? resolve(context.cwd, args.path)
        : defaultCapturePath(config.screenshotDir)
    const options = region !== null ? { region } : args.handle !== undefined ? { handle: Number(args.handle) } : {}
    return capture(target, options)
  }

  /** The recognition settings shared by every action here. */
  function readOptions(args) {
    return {
      scale: args.scale ?? config.ocr.scale,
      language: typeof args.language === 'string' && args.language !== '' ? args.language : config.ocr.language,
      timeoutMs: config.ocr.timeoutMs,
    }
  }

  return {
    /**
     * Read every line of text on screen, a window or a region.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the lines, in screen coordinates.
     */
    async read(args, context) {
      const shot = await captureFor(args, context, 'read')
      const result = await recogniseImage(shot.path, readOptions(args))
      const originX = Number(shot.x ?? 0)
      const originY = Number(shot.y ?? 0)
      const lines = result.lines.map((line) => ({
        text: line.text,
        score: line.score,
        x: originX + line.x,
        y: originY + line.y,
        width: line.width,
        height: line.height,
        box: (line.box ?? []).map(([bx, by]) => [originX + bx, originY + by]),
      }))
      logger.info(`computer-use: 读到 ${lines.length} 行（${result.engine}, ${result.elapsedMs} ms）`)
      return {
        action: 'read',
        shot: shot.path,
        origin: { x: originX, y: originY },
        engine: result.engine,
        language: result.language,
        lineCount: lines.length,
        elapsedMs: result.elapsedMs,
        lines,
        text: result.text,
        note: 'score 恒为 null：Windows 识别器不报置信度。坐标已是屏幕坐标。',
      }
    },

    /**
     * Look for one or more strings and return every matching line with its centre.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the matches, in screen coordinates.
     */
    async find(args, context) {
      const needles = (Array.isArray(args.needle) ? args.needle : [args.needle]).filter(
        (needle) => typeof needle === 'string' && needle.trim() !== '',
      )
      if (needles.length === 0) {
        throw new ComputerUseError('computer_locate find: 需要 "needle"（要找的文字，可给数组）。')
      }
      const shot = await captureFor(args, context, 'find')
      const result = await recogniseImage(shot.path, readOptions(args))
      const originX = Number(shot.x ?? 0)
      const originY = Number(shot.y ?? 0)
      const matches = findLines(result.lines, needles, { match: args.exact === true ? 'exact' : 'contains' }).map((match) => ({
        needle: match.needle,
        text: match.text,
        lineIndex: match.lineIndex,
        score: match.score,
        left: originX + match.x,
        top: originY + match.y,
        width: match.width,
        height: match.height,
        x: originX + match.center.x,
        y: originY + match.center.y,
      }))
      return {
        action: 'find',
        found: matches.length > 0,
        needles,
        matches,
        shot: shot.path,
        origin: { x: originX, y: originY },
        lineCount: result.lines.length,
        elapsedMs: result.elapsedMs,
        note:
          matches.length === 0
            ? '没找到不等于不存在：识别器对小字与混排文本会读错。缩小 region 并放大重试，或截图自己看。'
            : 'x/y 是匹配行中心点的屏幕坐标；同一标签可能有多处，按阅读顺序返回。',
      }
    },

    /**
     * Find a label and click it, refusing when the label is not found.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the outcome.
     */
    async click_text(args, context) {
      const needle = Array.isArray(args.needle) ? args.needle[0] : args.needle
      if (typeof needle !== 'string' || needle.trim() === '') {
        throw new ComputerUseError('computer_locate click_text: 需要 "needle"（一个字符串；多处匹配用 index 选择）。')
      }
      const options = {
        ...readOptions(args),
        exact: args.exact === true,
        index: Number.isFinite(Number(args.index)) ? Number(args.index) : 0,
        button: typeof args.button === 'string' && args.button !== '' ? args.button : 'left',
        screenshotPath: typeof args.path === 'string' && args.path !== '' ? resolve(context.cwd, args.path) : defaultCapturePath(config.screenshotDir),
      }
      if (args.handle !== undefined) options.handle = Number(args.handle)
      if (args.region !== undefined) options.region = parseRegion(args.region)

      const outcome = await clickText(needle, options)
      return {
        action: 'click_text',
        needle,
        shot: options.screenshotPath,
        ...outcome,
        note: outcome.clicked
          ? '点击已发出，并且指针落地经过校验。应用有没有反应，要另外看。'
          : '没有点击：找不到目标时本动作不会退而求其次。',
      }
    },
  }
}
