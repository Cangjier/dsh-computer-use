/**
 * Reading text — and where it sits — off a screenshot, with the recogniser Windows already has.
 *
 * This plugin deliberately ships **one** OCR path: `Windows.Media.Ocr`, reached through
 * `src/bin/ocr.ps1`, because that is the engine an automation loop actually wants. It needs
 * nothing installed, it answers a full screen in about 140–200 ms, and it returns a bounding box
 * per line, which is what turns "the button says 开始演示" into a coordinate to click. A heavier
 * offline engine reads small mixed-script text better and takes about nine times as long; that
 * trade belongs to whoever is reading documents, not to whoever is driving a window, so it is not
 * part of this plugin.
 *
 * Two hard-won details live in the PowerShell wrapper and are worth knowing from here:
 *
 *   1. **Coordinates come back in the ORIGINAL image's space.** The script crops and upscales
 *      internally, then divides the engine's boxes back down and adds the crop offset. Getting
 *      that arithmetic backwards is silent: every located control is clicked somewhere else.
 *   2. **A line's box spans all of its words.** WinRT splits CJK text into one word per glyph, so
 *      a box taken from the first word is one character wide and its centre misses the control.
 *
 * The text itself is a locator and a hint, not ground truth: on a real screen, `TypeScript` came
 * back as `TvoeScriDt` at small sizes.
 *
 * @module computer-use/core/ocr
 */
import { spawn } from 'node:child_process'
import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..', '..')

/** The WinRT wrapper this module drives. */
export const OCR_SCRIPT = resolve(PLUGIN_ROOT, 'src', 'bin', 'ocr.ps1')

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
 * Read text off an image.
 *
 * One engine exists here, so this is `recogniseViaWinRT` under the name callers use. The name is
 * kept because it is the seam a second engine would slot into, and because it is what the
 * automation layer calls.
 *
 * @param {string} imagePath - the image.
 * @param {object} [options] - `{ region, scale, language, timeoutMs }`.
 * @returns {Promise<object>} as {@link recogniseViaWinRT}.
 */
export async function recogniseImage(imagePath, options = {}) {
  return recogniseViaWinRT(imagePath, options)
}
