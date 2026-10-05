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
import { clickImage, clickText, findImage, screenshot as capture } from '../core/index.mjs'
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

  /**
   * The settings the two picture actions work from.
   *
   * Everything that can be rejected from the arguments alone is rejected here, before a capture is
   * taken: a call with a missing template or a nonsense score must cost nothing and must not touch
   * the screen, and a caller that mixed up "handle" with "region" has to hear about it rather than
   * get a capture of the wrong thing.
   *
   * @param {object} args - the tool arguments.
   * @param {object} context - the tool context.
   * @param {string} action - the calling action, for error messages.
   * @returns {{templatePath: string, options: object}} the template and the core options.
   */
  function imageOptions(args, context, action) {
    const templatePath = typeof args.template === 'string' ? args.template.trim() : ''
    if (templatePath === '') {
      throw new ComputerUseError(
        `computer_locate ${action}: 需要 "template"（要查找的图片文件路径，PNG）。目标是图标/按钮/logo 时用它；目标是文字时用 find / click_text。`,
      )
    }
    const region = parseRegion(args.region)
    if (region !== null && args.handle !== undefined) {
      throw new ComputerUseError(`computer_locate ${action}: 请二选一：handle（整窗）或 region（屏幕区域）。`)
    }
    if (args.minScore !== undefined && args.minScore !== null && (!Number.isFinite(Number(args.minScore)) || Number(args.minScore) < 0 || Number(args.minScore) > 1)) {
      throw new ComputerUseError(`computer_locate ${action}: "minScore" 要在 0..1 之间。`)
    }

    const options = {
      screenshotPath:
        typeof args.path === 'string' && args.path !== '' ? resolve(context.cwd, args.path) : defaultCapturePath(config.screenshotDir),
      mark: args.mark !== false,
    }
    if (args.minScore !== undefined && args.minScore !== null) options.minScore = Number(args.minScore)
    if (args.imageScale !== undefined && args.imageScale !== null) options.scales = args.imageScale
    if (Number.isFinite(Number(args.maxMatches))) options.maxMatches = Math.max(1, Math.round(Number(args.maxMatches)))
    if (args.handle !== undefined) options.handle = Number(args.handle)
    if (region !== null) options.region = region
    if (args.context === true) {
      options.context = true
      options.ocr = { language: config.ocr.language, timeoutMs: config.ocr.timeoutMs, scale: config.ocr.scale }
    }
    return { templatePath: resolve(context.cwd, templatePath), options }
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

    /**
     * Look for a picture on screen and return every place it matches.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the matches, in screen coordinates.
     */
    async image(args, context) {
      const { templatePath, options } = imageOptions(args, context, 'image')
      const located = await findImage(templatePath, options)
      logger.info(
        `computer-use: 找图 ${templatePath} → ${located.matches.length} 处` +
          `${located.best === null ? '' : `（最高 ${located.best.score.toFixed(3)}）`}，${located.elapsedMs} ms`,
      )
      return {
        action: 'image',
        template: located.template,
        found: located.found,
        matches: located.matches,
        best: located.best,
        faults: located.faults,
        shot: located.shot,
        marked: located.marked,
        context: located.context,
        scales: located.scales,
        elapsedMs: located.elapsedMs,
        note: located.found
          ? `x/y 是匹配框中心点的屏幕坐标，score 是去均值的归一化相关（1 = 同一张图）。` +
            `${located.context === null ? '给了 context:true 就会把同一张截图上的文字也读回，附在每个命中的 nearbyText 上。' : 'nearbyText 是这次读到的、落在这个命中框里的文字。'}` +
            '点击之前先看一眼 marked 那张图。'
          : '没找到不等于不存在：先看 best 的分数。0.6~0.85 之间说明形状相近但渲染不同（缩放、主题、状态），可显式给 imageScale:"auto" 或调低 minScore；0.5 上下说明它不在这张图上。',
      }
    },

    /**
     * Look for a picture and click it, refusing to click when it is not there.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the outcome.
     */
    async click_image(args, context) {
      const { templatePath, options } = imageOptions(args, context, 'click_image')
      options.index = Number.isFinite(Number(args.index)) ? Number(args.index) : 0
      if (typeof args.button === 'string' && args.button !== '') options.button = args.button

      const outcome = await clickImage(templatePath, options)
      return {
        action: 'click_image',
        template: templatePath,
        clicked: outcome.clicked,
        target: outcome.target,
        at: outcome.at,
        reason: outcome.reason,
        shot: options.screenshotPath,
        marked: outcome.located?.marked ?? null,
        best: outcome.located?.best ?? null,
        context: outcome.located?.context ?? null,
        note: outcome.clicked
          ? '点击已发出，指针落地经过校验。命中框与分数在 target 里：分数低于 0.95 时值得再截一张图确认点对了。'
          : '没有点击：找不到目标时本动作不会退而求其次，也不会点“最像”的那个。',
      }
    },
  }
}
