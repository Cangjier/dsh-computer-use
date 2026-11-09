/**
 * Reading text — and where it sits — off a screenshot, with two recognisers behind one contract.
 *
 * Two engines answer here, and the order between them is the point:
 *
 *   1. **The shared offline engine** (`~/.dsh-plugins/ocr`, installed by `dsh-ocr`, driven by
 *      `ocr-engine.mjs`). PP-OCRv4 through ONNX Runtime: it reads small mixed-script text correctly,
 *      which is what makes it worth a persistent process and a third of a second of model loading.
 *   2. **`Windows.Media.Ocr`**, through `src/bin/ocr.ps1`. It needs nothing installed and answers a
 *      full screen in about 140–200 ms, and it is what a machine without the shared engine gets.
 *
 * The engine is tried first *because it is already on this machine*. The header here used to argue
 * that a heavier offline engine's trade belongs to whoever is reading documents rather than to
 * whoever is driving a window, and that reasoning was sound about the trade and wrong about the
 * situation: the 44 MB tree is installed next door and shared, so the choice is not "fast or
 * accurate" but "use the engine that is already there". Measured on this screen, Windows read
 * `TypeScript` as `TvoeScriDt`; the engine reads it correctly, and a misread label is a click in the
 * wrong place — the one failure this plugin exists to avoid.
 *
 * What does **not** change between them is the coordinate rule, and it is the rule that matters:
 * a line's `x/y/width/height` are always in the pixels of the file the caller named. The engine is
 * handed the file unchanged, and the Windows wrapper undoes its own internal crop and upscale, so
 * both answer in the same space and a caller never has to know which one answered before using a
 * coordinate.
 *
 * Two hard-won details live in the Windows wrapper and are worth knowing from here:
 *
 *   1. **Coordinates come back in the ORIGINAL image's space.** The script crops and upscales
 *      internally, then divides the engine's boxes back down and adds the crop offset. Getting
 *      that arithmetic backwards is silent: every located control is clicked somewhere else.
 *   2. **A line's box spans all of its words.** WinRT splits CJK text into one word per glyph, so
 *      a box taken from the first word is one character wide and its centre misses the control.
 *
 * The text itself is a locator and a hint, not ground truth at very small sizes — which is why
 * `read` reports the engine that answered, and why a caller that needs certainty reads back.
 *
 * @module computer-use/core/ocr
 */
import { spawn } from 'node:child_process'
import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clampRegion, crop, readPngFile, writePngFile } from './png.mjs'
import {
  OcrEngineError,
  closeEngine as closeEngineInternal,
  engineSearchPath,
  engineStatus,
  findEngine,
  recogniseWithEngine,
  resolveLanguage as resolveEngineLanguage,
} from './ocr-engine.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..', '..')

/** The WinRT wrapper this module drives. */
export const OCR_SCRIPT = resolve(PLUGIN_ROOT, 'src', 'bin', 'ocr.ps1')

/**
 * This plugin's own `vendor/ocr`, the layout that existed before the shared home.
 *
 * The offline engine is installed by `dsh-ocr`, into `~/.dsh-plugins/ocr` — one 44 MB copy per user,
 * shared with this plugin. A copy left here by an older layout is still found, because the search path
 * in `home.mjs` includes it; this constant is kept as the name of that one location.
 */
export const LEGACY_OCR_DIR = resolve(PLUGIN_ROOT, 'vendor', 'ocr')

/** Engine executables this plugin recognises, so a status report can name what it found. */
export const OFFLINE_ENGINE_EXECUTABLES = ['RapidOCR-json.exe', 'RapidOCR_json.exe', 'PaddleOCR-json.exe', 'PaddleOCR_json.exe']

/**
 * Find an offline OCR engine, along the plugin's shared-dependency search path.
 *
 * A thin alias for {@link findEngine} in `ocr-engine.mjs`, kept because it is the name the rest of
 * this plugin and its tests already use. The search itself lives with the client that speaks the
 * engine's protocol, so there is one answer to "where is the engine" rather than two — and it covers
 * an `ocr/` (or `vendor/ocr`) that travels with the plugin, and the shared `~/.dsh-plugins/ocr` as the
 * fallback.
 *
 * @returns {{path: string, directory: string, source: string}|null} the engine, or null.
 */
export function findOfflineEngine() {
  const layout = findEngine()
  if (layout === null) return null
  return { path: layout.executable, directory: layout.directory, source: layout.source }
}

/**
 * Long side `scale: "auto"` aims for, in pixels.
 *
 * A small crop of 11 px UI text has to be enlarged before the engine can read it, and three
 * times is the ceiling: past that, interpolation invents more detail than it recovers.
 */
export const AUTO_TARGET_LONG_SIDE = 1000

/** Generous patience for one recognition: a full screen measures in the low hundreds of ms. */
export const DEFAULT_TIMEOUT_MS = 30_000

/** The language the wrapper uses when the caller names none. */
export const DEFAULT_LANGUAGE = 'zh-Hans-CN'

/** Raised when text cannot be read off an image. */
export class OcrError extends Error {
  constructor(message) {
    super(message)
    this.name = 'OcrError'
  }
}

/**
 * Accept a region as an object or as an `x,y,width,height` string.
 *
 * Both spellings exist because a model writing tool arguments naturally emits the string it read
 * in a screenshot description, while code emits the object. One parser means one set of error
 * messages.
 *
 * @param {object|string|null|undefined} value - the caller's region.
 * @returns {{x: number, y: number, width: number, height: number}|null} a normalized region, or null when absent.
 * @throws {OcrError} when the shape is wrong or the numbers are not positive.
 */
export function parseRegion(value) {
  if (value === undefined || value === null || value === '') return null
  let region
  if (typeof value === 'string') {
    const parts = value.split(',').map((part) => Number(part.trim()))
    if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
      throw new OcrError(`region 字符串必须是 "x,y,width,height"，收到 ${JSON.stringify(value)}`)
    }
    region = { x: parts[0], y: parts[1], width: parts[2], height: parts[3] }
  } else if (typeof value === 'object') {
    region = {
      x: Number(value.x ?? 0),
      y: Number(value.y ?? 0),
      width: Number(value.width),
      height: Number(value.height),
    }
  } else {
    throw new OcrError(`region 必须是对象或 "x,y,width,height" 字符串，收到 ${typeof value}`)
  }

  if (!(region.width > 0) || !(region.height > 0)) {
    throw new OcrError(`region 的 width 与 height 必须为正数，收到 ${JSON.stringify(value)}`)
  }
  return {
    x: Math.max(0, Math.round(region.x)),
    y: Math.max(0, Math.round(region.y)),
    width: Math.round(region.width),
    height: Math.round(region.height),
  }
}

/**
 * Decide the upscale factor for one image.
 * @param {object} options - `{ scale, width, height }`, dimensions in pixels.
 * @returns {number} the factor, 1 when nothing should change.
 */
export function resolveScale(options = {}) {
  const scale = options.scale
  if (scale === 'auto') {
    const long = Math.max(Number(options.width ?? 0), Number(options.height ?? 0))
    if (!(long > 0)) return 1
    return Math.min(3, Math.max(1, Math.round((AUTO_TARGET_LONG_SIDE / long) * 100) / 100))
  }
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

/**
 * Normalise text for matching: lower case, and with the spacing the engine may insert between CJK
 * glyphs removed, so `音 频` matches `音频`.
 * @param {string} value - the text.
 * @returns {string} the comparable form.
 */
export function normaliseText(value) {
  return String(value).toLowerCase().replace(/\s+/g, '')
}

/**
 * Find needles among recognised lines. Pure.
 *
 * Matching ignores case and whitespace because the recogniser inserts spaces between CJK glyphs on
 * some inputs and not others; nothing else is normalised, so a caller who wants a fuzzy match can
 * post-process the lines itself.
 *
 * @param {object[]} lines - recognised lines with `{ text, x, y, width, height }`.
 * @param {string|string[]} needles - text to look for.
 * @param {object} [options] - `{ match: 'contains'|'exact' }`.
 * @returns {object[]} matches, in reading order, each with its box and centre.
 */
export function findLines(lines, needles, options = {}) {
  const wanted = (Array.isArray(needles) ? needles : [needles])
    .filter((needle) => typeof needle === 'string' && needle.trim() !== '')
    .map((needle) => ({ raw: needle, key: normaliseText(needle) }))
  if (wanted.length === 0) return []

  const exact = options.match === 'exact'
  const matches = []
  lines.forEach((line, index) => {
    const key = normaliseText(line.text)
    for (const needle of wanted) {
      const hit = exact ? key === needle.key : key.includes(needle.key)
      if (!hit) continue
      matches.push({
        needle: needle.raw,
        lineIndex: index,
        text: line.text,
        score: line.score ?? null,
        x: line.x,
        y: line.y,
        width: line.width,
        height: line.height,
        center: { x: Math.round(line.x + line.width / 2), y: Math.round(line.y + line.height / 2) },
      })
    }
  })
  return matches.sort((left, right) => left.y - right.y || left.x - right.x)
}

/**
 * Read an image's pixel dimensions from its own header.
 *
 * `scale: "auto"` needs the size before it can decide a factor, and reading two integers out of
 * the file is cheaper and more portable than starting a media probe: this plugin has no ffmpeg
 * dependency, and a screenshot is always a PNG produced a moment earlier by its own capture path.
 *
 * @param {string} path - the image.
 * @returns {{width: number, height: number}|{}} the dimensions, or an empty object when the format is not recognised.
 */
export function imageSize(path) {
  let handle
  try {
    handle = openSync(path, 'r')
    const buffer = Buffer.alloc(131_072)
    const read = readSync(handle, buffer, 0, buffer.length, 0)
    const bytes = buffer.subarray(0, read)

    // PNG: 8-byte signature, then the IHDR chunk with width and height as big-endian uint32.
    if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    // GIF: "GIF8", then two little-endian uint16.
    if (bytes.length > 10 && bytes.subarray(0, 4).toString('latin1') === 'GIF8') {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
    }
    // BMP: "BM", then a little-endian int32 pair.
    if (bytes.length > 26 && bytes.subarray(0, 2).toString('latin1') === 'BM') {
      return { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) }
    }
    // JPEG: walk the marker chain to the frame header that carries the dimensions.
    if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1
          continue
        }
        const marker = bytes[offset + 1]
        // SOF0..SOF15 carry the frame size; DHT/JPG/DAC share the range but are not frames.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) }
        }
        const length = bytes.readUInt16BE(offset + 2)
        if (length < 2) break
        offset += 2 + length
      }
    }
    return {}
  } catch {
    return {}
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}

/**
 * Crop one rectangle out of a PNG file and write it as its own file.
 *
 * This is how "read only this part of the image" is honoured. The shared engine is handed a file and
 * reads all of it — it has no crop of its own — so a region has to become a real, smaller image
 * before either recogniser sees it. Doing it here rather than letting the Windows wrapper crop
 * internally is what makes the two engines answer in the same space: the returned `region` is the
 * box that was actually cut, already clipped to the image, and adding its origin back to a line's
 * coordinates puts that line in the caller's own pixel space.
 *
 * Only PNG is decoded: this plugin carries a PNG codec and no JPEG one, and reading a JPEG whole
 * when a region was asked for would answer a different question than the one that was asked. So a
 * non-PNG is refused, loudly, with the two ways out.
 *
 * @param {string} imagePath - the PNG to cut from.
 * @param {{x: number, y: number, width: number, height: number}} region - the rectangle to keep.
 * @param {string} outPath - where to write the crop. The caller owns the directory.
 * @returns {{path: string, region: object, width: number, height: number, source: {width: number, height: number}}}
 *   the file written, the box that was actually cut, and the source's dimensions.
 * @throws {OcrError} when the file is not a decodable PNG, or the region lies outside it.
 */
export function cropImageRegion(imagePath, region, outPath) {
  let image
  try {
    image = readPngFile(imagePath)
  } catch (error) {
    throw new OcrError(
      `只看一部分（region）需要 PNG 输入：${imagePath} 不是本插件能解码的 PNG` +
        `（${error instanceof Error ? error.message : String(error)}）。去掉 region 读整张图，或先把要读的部分裁成 PNG。`,
    )
  }
  if (region.x >= image.width || region.y >= image.height) {
    throw new OcrError(
      `region 落在图片之外：图片是 ${image.width}x${image.height}，region 起点是 (${region.x}, ${region.y})。`,
    )
  }
  const box = clampRegion(region, image)
  writePngFile(outPath, crop(image, box))
  return {
    path: outPath,
    region: box,
    width: box.width,
    height: box.height,
    source: { width: image.width, height: image.height },
  }
}

/**
 * Turn the caller's options into the wrapper's command line.
 * @param {string} imagePath - the image to read.
 * @param {object} options - `{ region, scale, language }`.
 * @param {{width?: number, height?: number}} dimensions - the image size, when it is known.
 * @returns {string[]} the PowerShell arguments.
 */
export function winrtArguments(imagePath, options = {}, dimensions = {}) {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, '-Path', imagePath]

  let scale = options.scale
  if (scale === 'auto') {
    const width = Number(options.region?.width ?? dimensions.width ?? 0)
    const height = Number(options.region?.height ?? dimensions.height ?? 0)
    scale = Math.max(1, Math.round(resolveScale({ scale: 'auto', width, height })))
  }
  if (Number.isFinite(scale) && scale > 1) args.push('-Scale', String(Math.round(scale)))
  if (typeof options.language === 'string' && options.language !== '') args.push('-Language', options.language)
  if (options.region !== undefined && options.region !== null) {
    const { x = 0, y = 0, width, height } = options.region
    args.push('-Region', `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`)
  }
  return args
}

/**
 * Read text with Windows' own recogniser, through `src/bin/ocr.ps1`.
 *
 * @param {string} imagePath - the image.
 * @param {object} [options] - `{ region, scale, language, timeoutMs }`.
 * @returns {Promise<object>} `{ engine, source, language, lines, text, elapsedMs, dropped }`.
 * @throws {OcrError} when the helper is missing, times out, or fails.
 */
export async function recogniseViaWinRT(imagePath, options = {}) {
  if (!existsSync(imagePath)) throw new OcrError(`OCR 的输入图片不存在：${imagePath}`)
  if (!existsSync(OCR_SCRIPT)) throw new OcrError(`找不到 WinRT OCR 脚本：${OCR_SCRIPT}`)

  // `auto` needs the size, so it is read only when it was actually asked for and the region does
  // not already say how big the picture is.
  let dimensions = {}
  if (options.scale === 'auto' && !(options.region?.width > 0 && options.region?.height > 0)) {
    dimensions = imageSize(imagePath)
  }
  const args = winrtArguments(imagePath, options, dimensions)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const started = Date.now()
  const result = await new Promise((resolveRun, rejectRun) => {
    const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      rejectRun(new OcrError(`WinRT OCR 超过 ${Math.round(timeoutMs / 1000)} 秒未返回`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      rejectRun(new OcrError(`无法启动 WinRT OCR：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        rejectRun(new OcrError(`WinRT OCR 失败（退出码 ${code}）：${stderr.trim().slice(0, 400)}`))
        return
      }
      resolveRun(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim())
    })
  })

  if (result === '') throw new OcrError('WinRT OCR 没有输出')
  let parsed
  try {
    parsed = JSON.parse(result)
  } catch (error) {
    throw new OcrError(`WinRT OCR 的输出不是合法 JSON：${error.message}`)
  }
  const lines = (Array.isArray(parsed.lines) ? parsed.lines : []).map((line) => ({
    text: line.text,
    score: null,
    x: line.x,
    y: line.y,
    width: line.width,
    height: line.height,
    box: [
      [line.x, line.y],
      [line.x + line.width, line.y],
      [line.x + line.width, line.y + line.height],
      [line.x, line.y + line.height],
    ],
  }))
  return {
    engine: 'winrt',
    source: 'windows',
    language: parsed.language ?? null,
    elapsedMs: Date.now() - started,
    code: 100,
    lines,
    text: lines.map((line) => line.text).join('\n'),
    dropped: 0,
  }
}

/**
 * Read text off an image with the shared offline engine.
 *
 * The engine is given the file unchanged, so every box it returns is already in the caller's own
 * pixel space — there is no crop to undo and no upscale to divide out, and that is deliberate. The
 * Windows wrapper does its own prepare step internally and corrects for it; keeping both engines'
 * corrections inside their own adapters is what lets a caller use a coordinate without asking which
 * one answered.
 *
 * @param {string} imagePath - the image.
 * @param {object} [options] - `{ language, maxSideLen, timeoutMs, minScore }`.
 * @returns {Promise<object>} the result, shaped exactly as {@link recogniseViaWinRT}'s.
 * @throws {OcrEngineError} when no engine is installed, or it fails.
 */
export async function recogniseViaEngine(imagePath, options = {}) {
  if (!existsSync(imagePath)) throw new OcrError(`OCR 的输入图片不存在：${imagePath}`)
  const layout = findEngine()
  if (layout === null) {
    throw new OcrEngineError(
      `没有找到共享 OCR 引擎（找过 ${engineSearchPath().join(' 与 ')}）。` +
        '它由 dsh-ocr 安装：text_setup {action:"install"}；随插件的副本放在 <插件>\\ocr 或 <插件>\\vendor\\ocr。' +
        '没有引擎时会自动退到 Windows 自带识别器。',
    )
  }

  const result = await recogniseWithEngine(layout, resolve(imagePath), {
    language: resolveEngineLanguage(options.language),
    maxSideLen: options.maxSideLen,
    threads: options.threads,
    timeoutMs: options.timeoutMs,
    minScore: options.minScore,
  })

  return {
    engine: 'rapidocr',
    source: layout.source,
    language: options.language ?? null,
    elapsedMs: result.elapsedMs,
    code: result.code,
    reused: result.reused,
    executable: layout.executable,
    lines: result.lines,
    text: result.text,
    dropped: result.dropped,
  }
}

/**
 * Read text off an image, choosing an engine.
 *
 * `engine` is `auto` (the shared engine, falling back to Windows), `local` (the shared engine only,
 * failing loudly when it is absent) or `winrt` (Windows only). The fallback is reported rather than
 * silent: a caller that gets the weaker reading is told so through `engine` and `fault`, because a
 * misread label is a click in the wrong place and the caller is the only one who can decide whether
 * that matters for what it is about to do.
 *
 * @param {string} imagePath - the image.
 * @param {object} [options] - `{ region, scale, language, engine, timeoutMs, minScore, maxSideLen }`.
 * @returns {Promise<object>} `{ region, scale, language, engine, source, lines, text, elapsedMs, fault }`.
 *   `fault` is present, with a reason, when the fallback was used.
 * @throws {OcrError} when neither engine can read the image, or `engine: "local"` was asked for.
 */
export async function recogniseImage(imagePath, options = {}) {
  const engine = options.engine ?? 'auto'

  if (engine === 'winrt') {
    const result = await recogniseViaWinRT(imagePath, options)
    return { ...result, region: options.region ?? null, scale: options.scale ?? 'auto', fault: null }
  }
  if (engine === 'local') {
    const result = await recogniseViaEngine(imagePath, options)
    return { ...result, region: options.region ?? null, scale: options.scale ?? 'auto', fault: null }
  }
  if (engine !== 'auto') {
    throw new OcrError(`engine 只能是 auto、local 或 winrt，收到 ${JSON.stringify(engine)}`)
  }

  try {
    const result = await recogniseViaEngine(imagePath, options)
    return { ...result, region: options.region ?? null, scale: options.scale ?? 'auto', fault: null }
  } catch (error) {
    // The fallback exists for a machine with no engine; an engine that IS installed and fails is a
    // different situation, and swallowing its error would hide a broken install behind readings from
    // a weaker recogniser. So the fallback happens, but the reason travels with the result.
    const result = await recogniseViaWinRT(imagePath, options)
    return {
      ...result,
      region: options.region ?? null,
      scale: options.scale ?? 'auto',
      fault: {
        reason: error instanceof Error ? error.message : String(error),
        kind: error instanceof OcrEngineError ? 'engine' : 'unknown',
        note: '本次读数来自 Windows 自带识别器，小字与混排文本可能读错；坐标仍然可用，文字请当线索而不是结论。',
      },
    }
  }
}

/**
 * Report the shared offline engine without starting it, for a caller that wants to know which
 * recogniser will answer before it asks a question.
 * @param {string[]} [directories] - extra package directories to look in.
 * @returns {object} the engine report.
 */
export function ocrEngineStatus(directories) {
  return engineStatus(directories)
}

/**
 * Stop the shared engine if this process started one.
 *
 * Exported because the engine is a child process with an idle timer: a caller that knows the session is
 * over should not have to wait for the timer, and a test that started one must not leave it behind.
 * @returns {void}
 */
export function closeEngine() {
  closeEngineInternal()
}

export { OcrEngineError, findEngine, resolveEngineLanguage as resolveLanguage }
