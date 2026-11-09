/**
 * `computer_ocr_read` actions.
 *
 * One action, and it is a read in the strict sense: a file goes in, lines with their boxes come out,
 * and nothing on the desktop is touched — no capture, no pointer, no focus. Two things are worth
 * being careful about and are handled here rather than left to the caller:
 *
 *   1. **A file has no screen origin.** A capture taken by `computer_screen` carries the rectangle it
 *      covers; a file handed in from anywhere else does not. So the coordinates returned are pixels
 *      of the image itself, and the note says so — inventing an origin would produce a plausible
 *      number that clicks somewhere else.
 *   2. **A region has to become a real image.** The shared engine has no crop of its own: it reads
 *      the file it is given, whole. So `region` is cut by this plugin's PNG codec first, and the
 *      box that was actually cut is added back to every line — which is what keeps a cropped reading
 *      in the caller's own coordinate space.
 *
 * The file-reading half is injected, the way `vision.mjs` injects its recogniser, so the wiring can
 * be driven in a test without an engine, a desktop or a real image.
 *
 * @module computer-use/tools/ocr-read-actions
 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cropImageRegion, imageSize, parseRegion, recogniseImage } from '../core/ocr.mjs'
import { ComputerUseError } from './shared.mjs'

/** Every `engine` value the core understands, so a typo costs nothing. */
const ENGINES = ['auto', 'local', 'winrt']

/** A collision-free scratch name for a crop the caller did not name. */
function defaultCropPath(directory) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(directory, `ocr-crop-${stamp}.png`)
}

/**
 * Build the `computer_ocr_read` action table.
 *
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @param {object} [dependencies] - the file-reading half, injected for tests:
 *   `{ recogniseImage, cropImageRegion, imageSize }`.
 * @returns {Record<string, Function>} action handlers.
 */
export function createOcrReadActions(config, logger, dependencies = {}) {
  const recognise = dependencies.recogniseImage ?? recogniseImage
  const cropToFile = dependencies.cropImageRegion ?? cropImageRegion
  const sizeOf = dependencies.imageSize ?? imageSize

  return {
    /**
     * Read every line of text off an image file, with boxes in that image's own pixels.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the lines, their joined text, and which recogniser answered.
     */
    async read(args, context) {
      const requested = typeof args.image === 'string' ? args.image.trim() : ''
      if (requested === '') {
        throw new ComputerUseError(
          'computer_ocr_read read: 需要 "image"（要读文字的图片文件路径）。目标是当前屏幕上的东西时用 computer_locate：它自己截图，并给出屏幕坐标。',
        )
      }
      const image = resolve(context.cwd, requested)
      if (!existsSync(image)) {
        throw new ComputerUseError(`computer_ocr_read read: 图片不存在：${image}（相对路径按 cwd=${context.cwd} 解析）。`)
      }

      // Arguments first, then the world: a typo in engine must cost nothing and must not leave a
      // crop behind on its way to a failure.
      const engine = args.engine === undefined || args.engine === null ? 'auto' : args.engine
      if (!ENGINES.includes(engine)) {
        throw new ComputerUseError(
          `computer_ocr_read read: "engine" 只能是 ${ENGINES.join('、')}，收到 ${JSON.stringify(args.engine)}。`,
        )
      }
      if (
        args.minScore !== undefined &&
        args.minScore !== null &&
        (!Number.isFinite(Number(args.minScore)) || Number(args.minScore) < 0 || Number(args.minScore) > 1)
      ) {
        throw new ComputerUseError('computer_ocr_read read: "minScore" 要在 0..1 之间。')
      }

      const region = parseRegion(args.region)
      const options = {
        engine,
        scale: config.ocr.scale,
        language: typeof args.language === 'string' && args.language !== '' ? args.language : config.ocr.language,
        timeoutMs: config.ocr.timeoutMs,
      }
      if (Number.isFinite(Number(args.minScore))) options.minScore = Number(args.minScore)

      // The picture that is actually recognised is the crop when there is one, and the box that was
      // cut is the origin every returned coordinate is shifted by.
      let target = image
      let origin = { x: 0, y: 0 }
      let cropPath = null
      if (region !== null) {
        cropPath = defaultCropPath(config.screenshotDir)
        mkdirSync(dirname(cropPath), { recursive: true })
        const cropped = cropToFile(image, region, cropPath)
        target = cropped.path
        origin = { x: cropped.region.x, y: cropped.region.y }
      }

      const result = await recognise(target, options)
      const lines = result.lines.map((line) => ({
        text: line.text,
        score: line.score ?? null,
        x: origin.x + line.x,
        y: origin.y + line.y,
        width: line.width,
        height: line.height,
        box: (line.box ?? []).map(([bx, by]) => [origin.x + bx, origin.y + by]),
      }))
      const size = sizeOf(image)
      logger.info(
        `computer-use: 读图 ${image}${cropPath === null ? '' : `（裁 ${region.x},${region.y},${region.width},${region.height}）`}` +
          ` → ${lines.length} 行（${result.engine}, ${result.elapsedMs} ms）`,
      )

      const notes = [
        'x/y/width/height 是这张图片自己的像素，不是屏幕坐标：图片不记录它是屏幕的哪一块，所以这些坐标不能直接拿去点。要点击读到的位置，用 computer_locate（它自己截图并返回屏幕坐标），或拿 computer_screen {action:"screenshot"} 当时报的 origin 自己换算。',
      ]
      if (cropPath !== null) notes.push('crop 是这次真正被识别的那张裁剪图，值得自己看一眼；region 是裁剪时实际用的框（已按图片边界收敛）。')
      if (result.fault) notes.push('本次读数来自 Windows 自带识别器（原因见 fault）：小字与混排文本可能读错，文字请当线索而不是结论，坐标仍然可用。')
      if (result.dropped > 0) notes.push(`minScore 丢掉了 ${result.dropped} 行低置信度的结果。`)

      return {
        action: 'read',
        image,
        crop: cropPath,
        region,
        origin,
        width: size.width ?? null,
        height: size.height ?? null,
        engine: result.engine,
        source: result.source ?? null,
        language: result.language ?? options.language,
        lineCount: lines.length,
        dropped: result.dropped ?? 0,
        elapsedMs: result.elapsedMs,
        lines,
        text: result.text,
        fault: result.fault ?? null,
        note: notes.join(' '),
      }
    },
  }
}
