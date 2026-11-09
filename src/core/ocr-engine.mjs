/**
 * The shared offline OCR engine, driven as a long-lived child process.
 *
 * This plugin has always had one recogniser — Windows' own, wrapped in `src/bin/ocr.ps1` — and it
 * said so in the header of `ocr.mjs`: a heavier offline engine reads small mixed-script text better
 * and costs about nine times as much, and that trade "belongs to whoever is reading documents, not
 * to whoever is driving a window". That reasoning was right about the trade and wrong about the
 * consequence, because it treated the engine as absent when it is in fact already installed:
 * `dsh-ocr` puts a 44 MB RapidOCR tree in `~/.dsh-plugins/ocr`, one copy per user, and this plugin
 * was failing to look at it. On a real screenshot Windows read `TypeScript` as `TvoeScriDt`; the
 * engine next door reads it correctly, and a wrong reading is a click in the wrong place.
 *
 * So the engine is used when it is there, and Windows remains the zero-install fallback. Nothing is
 * downloaded, vendored, or licensed here: the tree is somebody else's install, shared by path, and
 * this module only knows how to talk to it.
 *
 * ## The protocol, and why the process is kept alive
 *
 * The engine reads one JSON object per line on stdin — `{"image_path": "..."}` — and answers one
 * JSON object per line on stdout, with `code` 100 for success, 101 for "no text in this picture",
 * and anything else an error that names itself. Loading the models costs about a third of a second,
 * which is more than a small recognition takes; a calibration loop that reads five screenshots would
 * spend most of its time loading PP-OCRv4 over and over. The child is therefore kept between calls
 * and reaped after an idle period, which is the difference between a 0.33 s floor per call and one
 * 0.33 s cost in total.
 *
 * ## Coordinates
 *
 * The engine answers in the pixels of the image it was given, and the image given to it is the file
 * the caller named — no crop and no upscale happen here. So a box comes back already in the
 * caller's own coordinates, which is the single rule that keeps "read the text" and "click the
 * label" from disagreeing. It is the same rule the Windows path follows, and it is why neither needs
 * to tell the caller which engine answered before its coordinates can be used.
 *
 * @module computer-use/core/ocr-engine
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { sharedCandidates } from './home.mjs'

/** Raised when the engine cannot be found, started, or understood. */
export class OcrEngineError extends Error {
  /**
   * @param {string} message - what is wrong and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'OcrEngineError'
  }
}

/**
 * One installation of the shared engine: the machine-wide copy, the offline bundle's copy, or a
 * `vendor/ocr` left by the layout that predates both.
 *
 * `source` is carried so a status report can say *where* the engine was found rather than only that one
 * exists: the layouts have different owners, and "which copy am I using" is the first question when a
 * machine has several. `explicit` means a caller named the directory itself.
 *
 * @typedef {object} EngineLayout
 * @property {string} executable - the engine program.
 * @property {string} directory - the package directory, which is also the working directory.
 * @property {string|null} modelsDirectory - the directory holding the ONNX files.
 * @property {'explicit'|'plugin'|'plugin-vendor'|'env'|'home'} source - the rule that found it.
 */

/** Recogniser files per language, exactly as the package ships them. */
export const ENGINE_LANGUAGES = Object.freeze({
  ch: { rec: 'rec_ch_PP-OCRv4_infer.onnx', keys: 'dict_chinese.txt' },
  cht: { rec: 'rec_chinese_cht_PP-OCRv3_infer.onnx', keys: 'dict_chinese_cht.txt' },
  en: { rec: 'rec_en_PP-OCRv3_infer.onnx', keys: 'dict_chinese.txt' },
  japan: { rec: 'rec_japan_PP-OCRv3_infer.onnx', keys: 'dict_japan.txt' },
  korean: { rec: 'rec_korean_PP-OCRv3_infer.onnx', keys: 'dict_korean.txt' },
  cyrillic: { rec: 'rec_cyrillic_PP-OCRv3_infer.onnx', keys: 'dict_cyrillic.txt' },
})

/**
 * Map the language names this plugin's tools accept onto the engine's own.
 *
 * The tool-facing names are locale tags (`zh-Hans-CN`, `en-US`) because that is what the Windows
 * recogniser is given, while the engine names its recognisers `ch`, `en`, `japan`. Translating here
 * means a caller writes one language name and both engines understand it.
 */
export const LANGUAGE_ALIASES = Object.freeze({
  'zh-hans-cn': 'ch',
  'zh-cn': 'ch',
  zh: 'ch',
  ch: 'ch',
  chs: 'ch',
  'zh-hant-tw': 'cht',
  'zh-tw': 'cht',
  'zh-hk': 'cht',
  cht: 'cht',
  cht_traditional: 'cht',
  'en-us': 'en',
  'en-gb': 'en',
  en: 'en',
  english: 'en',
  'ja-jp': 'japan',
  japan: 'japan',
  ja: 'japan',
  japanese: 'japan',
  'ko-kr': 'korean',
  korean: 'korean',
  ko: 'korean',
  ru: 'cyrillic',
  cyrillic: 'cyrillic',
})

/** The engine's status code for "recognition succeeded". */
export const ENGINE_OK = 100

/** The engine's status code for "the picture holds no text", which is a result and not a failure. */
export const ENGINE_NO_TEXT = 101

/** How long the child is kept after its last call before it is reaped. */
export const ENGINE_IDLE_MS = 60_000

/**
 * The directory names the engine ships its package under, one per upstream source.
 *
 * Both are tried because the two packages are drop-in equivalents for this plugin: whichever one an
 * offline bundle carries is the one that answers.
 */
export const ENGINE_PACKAGE_DIRS = Object.freeze(['rapidocr-json', 'paddleocr-ppocrv5'])

/**
 * Every package directory the engine would be looked for in, in search order.
 *
 * Separate from {@link findEngine} because a *miss* has to be explainable: the search path can be
 * printed, so "no engine" comes with the list of places that were empty rather than with a single
 * path the caller may not have expected.
 *
 * @param {string[]} [directories] - extra package directories to try, ahead of the known ones.
 * @returns {string[]} absolute candidate directories.
 */
export function engineSearchPath(directories = []) {
  return [
    ...directories,
    ...sharedCandidates('ocr').flatMap((entry) => ENGINE_PACKAGE_DIRS.map((name) => join(entry.path, name))),
  ]
}

/**
 * Find an installed copy of the shared engine.
 *
 * The search path is the plugin's shared-dependency search (see `home.mjs`): an explicit directory a
 * caller named, then the plugin's own — `ocr/` or `vendor/ocr` next to the plugin, which is what an
 * offline copy carries — and only then the shared directory, `~/.dsh-plugins/ocr`, that `dsh-ocr`
 * installs into. An offline copy therefore uses what it carried, and a machine that has an engine
 * installed still works when the plugin carries nothing.
 *
 * Resolved per call rather than at import: the engine can be installed while this process is running,
 * and a path frozen at startup would miss exactly the install that was just performed.
 *
 * @param {string[]} [directories] - extra package directories to try, ahead of the known ones.
 * @returns {EngineLayout|null} the layout, or null when no engine is installed.
 */
export function findEngine(directories = []) {
  const candidates = [
    ...directories.map((directory) => ({ directory, source: 'explicit' })),
    ...sharedCandidates('ocr').flatMap((entry) =>
      ENGINE_PACKAGE_DIRS.map((name) => ({ directory: join(entry.path, name), source: entry.source })),
    ),
  ]
  for (const candidate of candidates) {
    const executable = ['RapidOCR-json.exe', 'RapidOCR_json.exe', 'PaddleOCR-json.exe', 'PaddleOCR_json.exe']
      .map((name) => join(candidate.directory, name))
      .find((path) => existsSync(path))
    if (executable === undefined) continue
    const modelsDirectory = join(candidate.directory, 'models')
    return {
      executable,
      directory: candidate.directory,
      modelsDirectory: existsSync(modelsDirectory) ? modelsDirectory : null,
      source: candidate.source,
    }
  }
  return null
}

/**
 * Build the engine's command line from the files that actually exist.
 *
 * The package's own `cmd.txt` names `ch_PP-OCRv4_rec_infer.onnx`, which is not the file it ships
 * (`rec_ch_PP-OCRv4_infer.onnx`) — a documented mismatch in the upstream package. Arguments are
 * therefore assembled from names that are checked on disk, and anything missing is left at the
 * engine's default rather than passed as a name that does not resolve: a wrong name makes the engine
 * exit, and the caller then sees "OCR failed" instead of "the recogniser is not installed".
 *
 * @param {EngineLayout} layout - the installation.
 * @param {object} [options] - `{ language, maxSideLen, angleCls, threads }`.
 * @returns {string[]} the arguments after the executable.
 */
export function engineArguments(layout, options = {}) {
  const args = []
  if (layout?.modelsDirectory) args.push(`--models=${layout.modelsDirectory}`)

  const has = (name) => (layout?.modelsDirectory ? existsSync(join(layout.modelsDirectory, name)) : false)
  const det = ['ch_PP-OCRv4_det_infer.onnx', 'ch_PP-OCRv3_det_infer.onnx'].find(has)
  if (det !== undefined) args.push(`--det=${det}`)
  if (has('ch_ppocr_mobile_v2.0_cls_infer.onnx')) args.push('--cls=ch_ppocr_mobile_v2.0_cls_infer.onnx')

  const language = ENGINE_LANGUAGES[resolveLanguage(options.language)] ?? ENGINE_LANGUAGES.ch
  if (has(language.rec)) args.push(`--rec=${language.rec}`)
  if (has(language.keys)) args.push(`--keys=${language.keys}`)

  if (Number.isFinite(options.maxSideLen) && options.maxSideLen > 0) {
    args.push(`--maxSideLen=${Math.round(options.maxSideLen)}`)
  }
  // The angle classifier is worth its cost on a sideways dialog and useless on an upright one, so it
  // is on unless a caller turns it off. Both flags are the direction vote, and they must agree.
  const angle = options.angleCls === false ? 0 : 1
  args.push(`--doAngle=${angle}`, `--mostAngle=${angle}`)
  if (Number.isFinite(options.threads) && options.threads > 0) args.push(`--numThread=${Math.round(options.threads)}`)
  return args
}

/**
 * Resolve a caller's language name to an engine language key.
 * @param {unknown} language - a locale tag (`zh-Hans-CN`), an engine key (`ch`), or nothing.
 * @returns {string} the engine key, defaulting to Simplified Chinese, which also covers Latin text.
 */
export function resolveLanguage(language) {
  if (typeof language !== 'string' || language.trim() === '') return 'ch'
  const key = language.trim().toLowerCase()
  if (ENGINE_LANGUAGES[key] !== undefined) return key
  if (LANGUAGE_ALIASES[key] !== undefined) return LANGUAGE_ALIASES[key]
  // A tag this table has never seen: fall back on its primary subtag before giving up, so `fr-FR`
  // at least lands on the Latin dictionary rather than on Chinese.
  const primary = key.split('-')[0]
  if (LANGUAGE_ALIASES[primary] !== undefined) return LANGUAGE_ALIASES[primary]
  return 'en'
}

/**
 * The messages the engine's status codes mean.
 *
 * Written out rather than inherited from the engine's own output because a status code is the one
 * thing a caller can act on, and "failed" with no reason is the least useful sentence a tool can
 * return. These are the engine's documented codes.
 */
const STATUS_TEXT = {
  101: '图片里没有识别到文字',
  200: '图片路径不存在',
  201: '图片路径无法转换为 UTF-16',
  202: '图片存在但打不开，通常是权限问题',
  203: '图片无法解码，可能不是图片或已损坏',
  299: '引擎内部未知错误',
  300: 'Base64 内容无法解析',
  301: 'Base64 内容无法解码为图片',
  400: '引擎解析输入 JSON 失败',
  401: '引擎输出无法编码为 JSON',
  402: '引擎解析输入字段失败',
  403: '输入里没有有效任务',
}

/**
 * Turn one engine answer into the shape the rest of this plugin uses.
 *
 * Pure, so the mapping from the engine's four-point polygon to the rectangle the tools click on can
 * be tested without an engine, a process, or a screenshot. The rectangle is the axis-aligned bound
 * of the polygon, and the polygon is kept because a rotated label's bounding box alone would place a
 * click outside the text.
 *
 * @param {object} raw - the parsed engine answer.
 * @param {object} [options] - `{ minScore }`.
 * @returns {{engine: string, code: number, lines: object[], text: string, dropped: number}} the result.
 * @throws {OcrEngineError} when the engine reported a failure.
 */
export function decodeEngineResult(raw, options = {}) {
  const code = Number(raw?.code)
  if (code === ENGINE_NO_TEXT) return { engine: 'rapidocr', code, lines: [], text: '', dropped: 0 }
  if (code !== ENGINE_OK) {
    const detail = typeof raw?.data === 'string' && raw.data.trim() !== '' ? `：${raw.data.trim()}` : ''
    throw new OcrEngineError(`共享 OCR 引擎返回 ${code}（${STATUS_TEXT[code] ?? '未知状态码'}）${detail}`)
  }
  if (!Array.isArray(raw?.data)) {
    throw new OcrEngineError(`OCR 报成功却没有结果数组：${JSON.stringify(raw).slice(0, 200)}`)
  }

  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0
  const lines = []
  for (const item of raw.data) {
    const text = typeof item?.text === 'string' ? item.text : ''
    if (text.trim() === '') continue
    const box = Array.isArray(item?.box) ? item.box : []
    const xs = []
    const ys = []
    for (const point of box) {
      if (!Array.isArray(point) || point.length < 2) continue
      const x = Number(point[0])
      const y = Number(point[1])
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      xs.push(x)
      ys.push(y)
    }
    const x = xs.length > 0 ? Math.min(...xs) : 0
    const y = ys.length > 0 ? Math.min(...ys) : 0
    const width = xs.length > 0 ? Math.max(...xs) - x : 0
    const height = ys.length > 0 ? Math.max(...ys) - y : 0
    lines.push({
      text,
      score: typeof item?.score === 'number' ? Number(item.score.toFixed(4)) : null,
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      box: box
        .filter((point) => Array.isArray(point) && point.length >= 2)
        .map((point) => [Math.round(Number(point[0])), Math.round(Number(point[1]))]),
    })
  }

  lines.sort((left, right) => left.y - right.y || left.x - right.x)
  const kept = lines.filter((line) => line.score === null || line.score >= minScore)
  return {
    engine: 'rapidocr',
    code,
    lines,
    text: kept.map((line) => line.text).join('\n'),
    dropped: lines.length - kept.length,
  }
}

/**
 * A single long-lived engine process.
 *
 * One request at a time: the engine is a single-threaded program reading one line and answering one
 * line, so concurrency here would interleave two answers with no way to tell them apart. Requests
 * are therefore queued, and the queue is a promise chain rather than a worker pool.
 */
class EngineProcess {
  /**
   * @param {EngineLayout} layout - the installation to run.
   * @param {object} [options] - `{ idleMs, language, maxSideLen, threads }`.
   */
  constructor(layout, options = {}) {
    this.layout = layout
    this.options = options
    this.child = null
    this.reader = null
    this.pending = null
    this.stderrTail = ''
    this.queue = Promise.resolve()
    this.idleTimer = null
    this.started = 0
    this.requests = 0
  }

  /**
   * Recognise one image, queueing behind whatever is already running.
   * @param {string} imagePath - the image.
   * @param {object} [options] - `{ timeoutMs, minScore }`.
   * @returns {Promise<object>} the decoded result.
   */
  recognise(imagePath, options = {}) {
    const run = () => this.#recogniseNow(imagePath, options)
    const result = this.queue.then(run, run)
    // The queue must not become a rejection chain: one failed recognition would otherwise poison
    // every later call. The failure still reaches the caller through `result`.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /**
   * Start the child and wait for it to be ready to take a line.
   *
   * Readiness is not guessed from a delay: the engine prints its banner on stdout when the models
   * are loaded, which is exactly the moment a request can be sent. Waiting for that line is what
   * makes the first call neither too early (the engine drops input it is not ready for) nor padded
   * with a sleep long enough for a slow machine.
   *
   * @param {number} timeoutMs - how long to wait for the banner.
   * @returns {Promise<void>}
   * @throws {OcrEngineError} when the engine cannot be started or does not announce itself.
   */
  #ensureStarted(timeoutMs) {
    if (this.child !== null) return Promise.resolve()
    const layout = this.layout
    return new Promise((resolveStart, rejectStart) => {
      let settled = false
      const child = spawn(layout.executable, engineArguments(layout, this.options), {
        cwd: layout.directory,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.child = child
      this.started = Date.now()
      this.requests = 0
      this.stderrTail = ''

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.#kill()
        rejectStart(
          new OcrEngineError(
            `共享 OCR 引擎 ${Math.round(timeoutMs / 1000)} 秒内没有就绪：${layout.executable}。` +
              '首次调用要加载 PP-OCRv4 模型，正常约 0.3–0.5 秒；一直不就绪通常是缺 DLL 或模型文件。',
          ),
        )
      }, timeoutMs)

      this.reader = createInterface({ input: child.stdout })
      this.reader.on('line', (line) => {
        const text = line.replace(/^\uFEFF/, '').trim()
        if (text === '') return
        // The banner: the engine is loaded and can take a request. Anything before that is discarded,
        // because an answer cannot have arrived before a request was sent.
        if (!settled && this.pending === null && !text.startsWith('{')) {
          settled = true
          clearTimeout(timer)
          resolveStart()
          return
        }
        const pending = this.pending
        if (pending === null) {
          // A JSON line with nothing outstanding: either a late banner or engine noise. Ignored
          // rather than treated as an answer, because attributing it to the next request would
          // hand a caller somebody else's result.
          return
        }
        this.pending = null
        pending.resolve(text)
      })

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        this.stderrTail = `${this.stderrTail}${chunk}`.slice(-2000)
      })

      child.on('error', (error) => {
        clearTimeout(timer)
        this.child = null
        if (!settled) {
          settled = true
          rejectStart(new OcrEngineError(`无法启动共享 OCR 引擎：${error.message}`))
          return
        }
        const pending = this.pending
        this.pending = null
        pending?.reject(new OcrEngineError(`共享 OCR 引擎进程出错：${error.message}`))
      })

      child.on('close', (code) => {
        clearTimeout(timer)
        const pending = this.pending
        this.pending = null
        this.child = null
        this.reader?.close()
        this.reader = null
        const detail = this.stderrTail.trim().slice(-400)
        if (!settled) {
          settled = true
          rejectStart(new OcrEngineError(`共享 OCR 引擎启动后立即退出（退出码 ${code}）：${detail || '(无输出)'}`))
          return
        }
        pending?.reject(
          new OcrEngineError(`共享 OCR 引擎在识别过程中退出（退出码 ${code}）：${detail || '(无输出)'}`),
        )
      })
    })
  }

  /**
   * Send one image and wait for its answer.
   * @param {string} imagePath - the image.
   * @param {object} options - `{ timeoutMs, minScore }`.
   * @returns {Promise<object>} the decoded result.
   */
  async #recogniseNow(imagePath, options) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000
    this.#clearIdle()
    await this.#ensureStarted(timeoutMs)
    this.requests += 1

    const answer = await new Promise((resolveAnswer, rejectAnswer) => {
      const timer = setTimeout(() => {
        this.pending = null
        // A timed-out request leaves an unread answer in the pipe, which would be handed to the next
        // caller as its own result. The child is therefore killed rather than left running, and the
        // next call starts a clean one.
        this.#kill()
        rejectAnswer(new OcrEngineError(`共享 OCR 识别超过 ${Math.round(timeoutMs / 1000)} 秒未返回：${imagePath}`))
      }, timeoutMs)
      this.pending = {
        resolve: (line) => {
          clearTimeout(timer)
          resolveAnswer(line)
        },
        reject: (error) => {
          clearTimeout(timer)
          rejectAnswer(error)
        },
      }
      // The request itself. The path is escaped as JSON, which is the protocol's own framing, so a
      // directory with a quote or a backslash in it cannot break the line.
      this.child.stdin.write(`${JSON.stringify({ image_path: imagePath })}\n`, 'utf8', (error) => {
        if (error === null || error === undefined) return
        clearTimeout(timer)
        this.pending = null
        rejectAnswer(new OcrEngineError(`无法向共享 OCR 引擎写入请求：${error.message}`))
      })
    })

    this.#scheduleIdle()
    let parsed
    try {
      parsed = JSON.parse(answer)
    } catch (error) {
      throw new OcrEngineError(`共享 OCR 引擎的输出不是合法 JSON：${error instanceof Error ? error.message : String(error)}（${answer.slice(0, 200)}）`)
    }
    return decodeEngineResult(parsed, options)
  }

  /** Start the idle countdown that reaps the child. */
  #scheduleIdle() {
    this.#clearIdle()
    const idleMs = Number.isFinite(this.options.idleMs) ? this.options.idleMs : ENGINE_IDLE_MS
    if (idleMs <= 0) return
    this.idleTimer = setTimeout(() => this.close(), idleMs)
    // A pending timer must not hold the host process open: this plugin is used inside a long-lived
    // agent, and an OCR engine should not be the reason it cannot exit.
    this.idleTimer.unref?.()
  }

  /** Cancel the idle countdown. */
  #clearIdle() {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  /** Stop the child, if one is running. */
  close() {
    this.#clearIdle()
    this.#kill()
  }

  /** Kill the child and forget it, without waiting for the exit. */
  #kill() {
    const child = this.child
    this.child = null
    this.reader?.close()
    this.reader = null
    if (child !== null) {
      try {
        child.stdin.end()
        child.kill()
      } catch {
        // The process is already gone; there is nothing to do about that here.
      }
    }
  }

  /** What this process has done, for a status report. */
  stats() {
    return {
      running: this.child !== null,
      requests: this.requests,
      startedAt: this.started > 0 ? new Date(this.started).toISOString() : null,
    }
  }
}

/** The one shared process, created on first use and reused. */
let shared = null

/**
 * Recognise an image with the shared engine, starting it if necessary.
 *
 * @param {EngineLayout} layout - the installation to use.
 * @param {string} imagePath - the image.
 * @param {object} [options] - `{ language, maxSideLen, threads, idleMs, timeoutMs, minScore }`.
 * @returns {Promise<object>} `{ engine, code, lines, text, dropped, elapsedMs, reused }`.
 * @throws {OcrEngineError} when the engine fails.
 */
export async function recogniseWithEngine(layout, imagePath, options = {}) {
  if (!existsSync(imagePath)) throw new OcrEngineError(`OCR 的输入图片不存在：${imagePath}`)
  if (!existsSync(layout.executable)) {
    throw new OcrEngineError(`共享 OCR 引擎不存在：${layout.executable}`)
  }
  if (shared === null || shared.layout.executable !== layout.executable) {
    shared?.close()
    shared = new EngineProcess(layout, options)
  }

  const started = Date.now()
  const reused = shared.requests > 0
  const result = await shared.recognise(imagePath, options)
  return { ...result, elapsedMs: Date.now() - started, reused }
}

/**
 * Report the shared engine without starting it.
 *
 * `exists` answers "is there an engine on disk", `arguments` shows the command line a call would
 * build — which is the fastest way to see that a recogniser file is missing — `process` says whether
 * the child is currently up, and `searched` lists every directory that was tried, so a miss names the
 * places that were empty instead of one path the caller may not have expected.
 *
 * @param {string[]} [directories] - extra package directories to look in.
 * @returns {{found: boolean, layout: EngineLayout|null, arguments: string[], languages: string[], process: object|null, searched: string[]}} the report.
 */
export function engineStatus(directories = []) {
  const layout = findEngine(directories)
  return {
    found: layout !== null,
    layout,
    arguments: layout === null ? [] : engineArguments(layout),
    languages: Object.keys(ENGINE_LANGUAGES),
    process: shared === null ? null : shared.stats(),
    searched: engineSearchPath(directories),
  }
}

/**
 * Stop the shared engine, if one is running.
 *
 * Exported for tests, which must not leave a 16 MB process behind, and for a caller that knows the
 * machine is about to be used for something else.
 * @returns {void}
 */
export function closeEngine() {
  shared?.close()
  shared = null
}
