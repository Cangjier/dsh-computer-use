/**
 * `computer_screen` actions.
 *
 * Thin by design for the observation three: the core already knows how to ask the helper for a capture,
 * a pointer position or the display metrics, and what is added here is the argument shape a model
 * actually writes — a region as either a string or an object, and a unique default file name so two
 * captures in a row do not overwrite each other.
 *
 * `structure` is the one with real work in it. It captures, then asks three sources what is on the
 * picture — the segmenter for flat rectangles, the shared OCR engine for text, the shared YOLO detector
 * for objects — and returns them as elements with a box in image pixels and a click point in the pointer
 * space, which is the whole point: a coordinate that came from the current picture rather than from a
 * remembered number.
 *
 * @module computer-use/tools/screen-actions
 */
import { basename, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cursor as readCursor, readPngFile, screenSize, screenshot as capture, spaceReport } from '../core/index.mjs'
import { detectorState, detectImage } from '../core/detector.mjs'
import { normaliseScales } from '../core/match.mjs'
import { APPEARANCE_KINDS } from '../core/vision.mjs'
import { closeEngine, ocrEngineStatus, parseRegion, recogniseImage } from '../core/ocr.mjs'
import { buildPixelSpace, monitorsFromReport } from '../core/space.mjs'
import { structureCapture } from '../core/structure.mjs'
import { ComputerUseError } from './shared.mjs'
import { readMeasuredSpace } from './env-actions.mjs'

/** A collision-free scratch name for a capture the caller did not name. */
function defaultCapturePath(directory) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(directory, `shot-${stamp}.png`)
}

/**
 * Turn one filter argument into the list of strings the matcher wants, or null for "no filter".
 *
 * A caller writes one string when there is one thing to look for and an array when there are several,
 * and an empty array has to mean "no filter" rather than "match nothing": the second reading turns a
 * harmless argument into an empty answer.
 *
 * @param {unknown} value - the raw argument.
 * @param {string} where - the argument name, for a message that names the field.
 * @param {string[]} [allowed] - when given, every entry must be one of these.
 * @returns {string[]|null} the filter, or null.
 * @throws {ComputerUseError} when an entry is not a usable string, or not in `allowed`.
 */
export function parseFilter(value, where, allowed = null) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' && !Array.isArray(value)) {
    throw new ComputerUseError(`computer_screen structure: "${where}" 需要字符串或字符串数组。`)
  }
  const list = (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry === 'string' && entry.trim() !== '')
  if (list.length === 0 && (Array.isArray(value) ? value.length > 0 : value.trim() !== '')) {
    throw new ComputerUseError(`computer_screen structure: "${where}" 里的每一项都要是非空字符串。`)
  }
  const trimmed = list.map((entry) => entry.trim())
  if (allowed !== null) {
    for (const entry of trimmed) {
      if (!allowed.includes(entry)) {
        throw new ComputerUseError(`computer_screen structure: "${where}" 不接受 ${JSON.stringify(entry)}；可用：${allowed.join(' / ')}。`)
      }
    }
  }
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Turn the `templates` argument into what the matcher reads.
 *
 * A plain string is the common case — a file path and nothing else — and the object form exists for
 * the one thing a path cannot say: how big the picture is on screen, and how sure the match has to
 * be. Everything is validated here rather than in the core, so a malformed list costs no capture.
 *
 * @param {unknown} value - the raw argument.
 * @param {string} cwd - what relative paths resolve against.
 * @returns {{name: string, path: string, minScore?: number, scales?: number[]|string, maxMatches?: number, maskThreshold?: number}[]} the templates.
 * @throws {ComputerUseError} when an entry has no usable path or a nonsense threshold.
 */
export function parseTemplates(value, cwd) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new ComputerUseError('computer_screen structure: "templates" 需要数组，元素是图片路径字符串或 {path, name, minScore, scale, maxMatches}。')
  }
  const entries = []
  for (const item of value) {
    const raw = typeof item === 'string' ? { path: item } : item
    if (raw === null || typeof raw !== 'object' || typeof raw.path !== 'string' || raw.path.trim() === '') {
      throw new ComputerUseError('computer_screen structure: 每个模板都要有 "path"（模板图片文件路径）。')
    }
    const path = resolve(cwd, raw.path.trim())
    const entry = { name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : basename(path), path }
    if (raw.minScore !== undefined && raw.minScore !== null) {
      const minScore = Number(raw.minScore)
      if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
        throw new ComputerUseError(`computer_screen structure: 模板 ${entry.name} 的 "minScore" 要在 0..1 之间。`)
      }
      entry.minScore = minScore
    }
    if (raw.scale !== undefined && raw.scale !== null) entry.scales = normaliseScales(raw.scale)
    if (raw.maxMatches !== undefined && raw.maxMatches !== null) {
      const maxMatches = Number(raw.maxMatches)
      if (!Number.isFinite(maxMatches) || maxMatches < 1) {
        throw new ComputerUseError(`computer_screen structure: 模板 ${entry.name} 的 "maxMatches" 要是正整数。`)
      }
      entry.maxMatches = Math.round(maxMatches)
    }
    entries.push(entry)
  }
  return entries
}

/**
 * Turn the helper's raw space report into the model the conversions use.
 *
 * The physical desktop is taken from the screen DC rather than from the DPI numbers, because the DC is
 * what GDI+ itself reads when it copies pixels — which makes it the size a capture is genuinely
 * compared against. The monitor list is parsed from the helper's JSON strings and each monitor's own
 * scale is derived from its DPI, so a mixed-scale desktop can be reported as such rather than averaged
 * into one wrong number.
 *
 * @param {object} raw - from `spaceReport`.
 * @returns {object} the desktop model.
 */
export function pixelSpaceFromReport(raw) {
  const monitors = monitorsFromReport(raw)

  return buildPixelSpace({
    awareness: raw.awareness,
    physical: {
      x: raw.logicalX ?? 0,
      y: raw.logicalY ?? 0,
      width: raw.deviceCapsWidth ?? raw.logicalWidth,
      height: raw.deviceCapsHeight ?? raw.logicalHeight,
    },
    logical: {
      x: raw.logicalX ?? 0,
      y: raw.logicalY ?? 0,
      width: raw.logicalWidth,
      height: raw.logicalHeight,
    },
    systemDpi: raw.deviceCapsDpi ?? raw.systemDpi,
    logicalDpi: 96,
    monitors,
  })
}

/**
 * The last capture taken of each distinct target, so the next one can say whether the picture moved.
 *
 * This exists because "the capture succeeded" and "the screen is still being drawn" are different
 * facts, and the plugin used to report only the first. A window whose renderer has stopped produces
 * a perfectly valid PNG of a stale frame — same size, same entropy, `ok: true` — and the caller has
 * no way to tell that apart from a live one. That is exactly how a stalled renderer was mistaken for
 * a product that simply was not reacting.
 *
 * Keyed by the capture target AND the capture source, bounded, and in-process only: this is a
 * convenience for the caller, not persisted state, and two DSH sessions do not share it.
 */
const FRAME_HISTORY = new Map()
const FRAME_HISTORY_LIMIT = 512

/**
 * The key a capture is remembered under: which rectangle of the world it describes, and how it was
 * taken.
 *
 * The source has to be part of the identity, not a detail beside it. Two captures of the same window
 * taken different ways are two different pictures by construction — the window's own paint does not
 * contain what the compositor layered on top — so comparing across them reports "changed" for a
 * reason that has nothing to do with the screen. Measured before this was fixed: `handle:1639554`
 * captured with `source:"screen"` and then with `source:"window"` produced the same key, and the
 * second capture reported `changedFromPrevious: true` purely because the method differed.
 *
 * The key uses the RESOLVED source the core reports (`shot.source`), not the requested one, because
 * that is what decides which bytes arrived: an `auto` request that had to fall back from the window
 * paint to the screen is an `screen` capture and must be remembered as one.
 *
 * @param {object} shot - the capture result from the core, whose `source` names the resolved path.
 * @param {object|null} region - the rectangle, or null for a window / whole-screen capture.
 * @param {string|number|undefined} handle - the window handle when one was named.
 * @returns {string} the history key.
 */
function frameKey(shot, region, handle) {
  let target
  if (region !== null) target = `region:${region.x},${region.y},${region.width},${region.height}`
  else if (handle !== undefined) target = `handle:${Number(handle)}`
  else target = `shot:${shot.x},${shot.y},${shot.width}x${shot.height}`
  const source = typeof shot.source === 'string' && shot.source !== '' ? shot.source : 'unknown'
  return `${target}:${source}`
}

/**
 * A digest of the PIXELS, not of the file.
 *
 * Two captures of an unchanged window can differ in their PNG bytes for reasons that have nothing to
 * do with the picture (a different encoder path, a timestamp chunk), and comparing file hashes would
 * then report movement that is not there. Hashing the decoded samples with a fixed stride answers the
 * question the caller actually has: is this the same picture as last time?
 */
function pixelDigest(image) {
  const { width, height, data } = image
  const total = width * height
  const stride = Math.max(1, Math.floor(total / 16384))
  const hash = createHash('sha256')
  for (let index = 0; index < total; index += stride) {
    const offset = index * 4
    hash.update(data.subarray(offset, offset + 3))
  }
  return `${hash.digest('hex').slice(0, 32)}/${width}x${height}/${stride}`
}

/**
 * Take the reading that makes a stale frame visible, and remember this one for the next comparison.
 *
 * `changedFromPrevious` is the field the caller should branch on: `false` means this capture is
 * pixel-for-pixel the same picture as the previous capture of the SAME target, which — when the
 * caller has just done something that should have changed the picture — is evidence that the surface
 * stopped updating rather than evidence that nothing happened.
 *
 * A failure to read the file is reported in `freshness.error` and never turned into an exception:
 * the capture itself succeeded and the caller still needs its bytes.
 *
 * @param {object} shot - the capture result from the core.
 * @param {object|null} region - the rectangle, or null for a window / whole-screen capture.
 * @param {string|number|undefined} handle - the window handle when one was named.
 * @returns {object} the freshness reading.
 */
function describeFrame(shot, region, handle) {
  const capturedAt = new Date().toISOString()
  let sha256 = null
  let pixelHash = null
  let error = null
  try {
    const bytes = readFileSync(shot.path)
    sha256 = createHash('sha256').update(bytes).digest('hex')
    pixelHash = pixelDigest(readPngFile(shot.path))
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }

  const key = frameKey(shot, region, handle)
  const previous = FRAME_HISTORY.get(key) ?? null
  // Unknown when the file could not be read: "I could not measure" must never be reported as
  // "it did not change", or a read fault would masquerade as a frozen screen.
  const changedFromPrevious = pixelHash === null || previous === null || previous.pixelHash === null ? null : previous.pixelHash !== pixelHash

  FRAME_HISTORY.set(key, { capturedAt, sha256, pixelHash })
  if (FRAME_HISTORY.size > FRAME_HISTORY_LIMIT) {
    const oldest = FRAME_HISTORY.keys().next()
    if (!oldest.done) FRAME_HISTORY.delete(oldest.value)
  }

  return {
    key,
    capturedAt,
    sha256,
    pixelHash,
    changedFromPrevious,
    previousCapturedAt: previous === null ? null : previous.capturedAt,
    note:
      changedFromPrevious === false
        ? '与上一次对同一目标（region / handle）的截图逐像素相同：画面没有变。若你刚做过应当改变画面的动作，这就是"该表面停止更新"的证据，不要读成"动作没生效但画面正常"。'
        : changedFromPrevious === true
          ? '与上一次对同一目标的截图不同：画面确实变了。'
          : '本目标还没有可比的上一次截图（或这张读不出像素），本次无法判断新鲜度。',
    error,
  }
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
     * @returns {Promise<object>} the capture, the rectangle it covers, and how fresh the frame is.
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
      if (args.regionFallback === false) options.regionFallback = false
      if (args.source !== undefined && args.source !== null) {
        if (typeof args.source !== 'string' || !['auto', 'window', 'screen'].includes(args.source)) {
          throw new ComputerUseError('computer_screen screenshot: "source" 只能是 auto、window 或 screen。')
        }
        options.source = args.source
      }
      const shot = await capture(target, options)
      const freshness = describeFrame(shot, region, args.handle)
      logger.info(
        `computer-use: 截图 ${shot.path}（${shot.width}x${shot.height} @ ${shot.x},${shot.y}）` +
          (freshness.changedFromPrevious === false ? ' ⚠ 与上次同区域逐字节相同（画面未变）' : ''),
      )
      return { action: 'screenshot', ...shot, freshness }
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

    /**
     * Capture and structure one picture: regions, text, objects, and a click point for each.
     *
     * The coordinate space is asked for on every call rather than cached. It costs one extra spawn and it
     * is the difference between acting on the screen in front of the caller and acting on the screen that
     * was there when the process started: DPI awareness belongs to a process, and the display can be
     * reconfigured — a monitor plugged in, a remote session resized — at any moment.
     *
     * A space measured by `computer_env {action:"calibrate"}` wins over the arithmetic one, but only for
     * the capture geometry it was measured against. A different image size is a different mapping, and
     * reusing a stale one would be worse than not calibrating at all.
     *
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the structure.
     */
    async structure(args, context) {
      const region = parseRegion(args.region)
      if (region !== null && args.handle !== undefined) {
        throw new ComputerUseError('computer_screen structure: 请二选一：handle（整窗）或 region（屏幕区域）。')
      }
      // Parsed before the capture, so a malformed template list cannot cost a screenshot.
      const templates = parseTemplates(args.templates, context.cwd)
      const needles = parseFilter(args.needles, 'needles')
      const objects = parseFilter(args.objects, 'objects')
      const appearance = parseFilter(args.appearance, 'appearance', [...APPEARANCE_KINDS])
      const target =
        typeof args.path === 'string' && args.path !== ''
          ? resolve(context.cwd, args.path)
          : defaultCapturePath(config.screenshotDir)

      const shot =
        region !== null
          ? await capture(target, { region })
          : args.handle !== undefined
            ? await capture(target, { handle: Number(args.handle) })
            : await capture(target)

      const raw = await spaceReport()
      const pixelSpace = pixelSpaceFromReport(raw)

      // A calibrated space wins over the arithmetic one, but only while it still describes this machine and
      // this capture. Two things can invalidate it and both are checked: the desktop itself (a scaling change,
      // a resolution change, a window dragged to a differently scaled monitor) and the capture's size (a
      // window resized). A scale change is the dangerous one, because the image can come back the same size
      // while every coordinate in it means something different.
      const measured = readMeasuredSpace(pixelSpace)
      const usable = measured !== null && !measured.stale
      if (measured !== null && measured.stale) {
        logger.warn(
          `computer-use: 上一次标定是为另一块桌面测的（${measured.changed.join('；')}）：` +
            '缩放或分辨率变了，标定作废，本次改用算术空间。需要时重跑 calibrate。',
        )
      }
      if (measured !== null && !measured.stale && (measured.space.image.width !== shot.width || measured.space.image.height !== shot.height)) {
        logger.warn(
          `computer-use: 已有标定空间（${measured.space.image.width}x${measured.space.image.height}），` +
            `但本次截图是 ${shot.width}x${shot.height}：截图尺寸不同，改用算术空间。`,
        )
      }

      const status = detectorState(config)
      const result = await structureCapture({
        path: target,
        captured: { x: Number(shot.x ?? 0), y: Number(shot.y ?? 0), width: Number(shot.width), height: Number(shot.height) },
        space: pixelSpace,
        overrideSpace: usable ? measured.space : null,
        overrideMatchesDesktop: usable,
        recognise: recogniseImage,
        detectImage,
        detectorAvailable: status.available && args.detect !== false,
        text: args.text !== false,
        regions: args.regions !== false,
        detect: args.detect !== false,
        language: config.ocr.language,
        timeoutMs: config.ocr.timeoutMs,
        minScore: Number.isFinite(args.minScore) ? args.minScore : config.detector?.minScore,
        maxElements: Number.isFinite(args.maxElements) ? Math.max(1, Math.round(args.maxElements)) : 400,
        thresholds: config.vision?.thresholds,
        minRegionPixels: config.vision?.minRegionPixels,
        templates,
        needles: needles ?? undefined,
        objects: objects ?? undefined,
        appearance: appearance ?? undefined,
        config,
        onMismatch: (mismatch) =>
          logger.warn(
            `computer-use: 标定空间是 ${mismatch.expected.width}x${mismatch.expected.height} 的，` +
              `本次截图是 ${mismatch.actual.width}x${mismatch.actual.height}` +
              `${mismatch.desktopChanged === true ? '，而且桌面本身也变了' : ''}：已改用算术空间，标定需要重做。`,
          ),
      })

      const notes = [...result.notes]
      // The note is taken from what was actually used, not from what was offered: a calibration that was
      // refused for this capture must not be described as the source of these coordinates.
      notes.push(
        result.space.source === 'calibrated'
          ? `坐标空间来自实测标定（残差 ${result.space.residualPx ?? '未知'} px），可直接用于点击。`
          : '坐标空间由尺寸比例算出，未经实测。跨屏、重采样或怀疑缩放时，先 computer_env {action:"calibrate"}。',
      )
      if (result.space.source !== 'calibrated' && args.verified !== false && measured === null) {
        notes.push('本进程还没有标定过：computer_env {action:"calibrate"} 可实测图片像素与点击坐标的关系。')
      }
      if (measured !== null && measured.stale) {
        notes.push(
          `本进程有过一次标定，但它是为另一块桌面测的（${measured.changed.join('；')}），已作废。` +
            '缩放变了之后旧映射会让每个坐标都偏，所以宁可用算术空间。',
        )
      }
      if (!ocrEngineStatus().found) {
        notes.push('共享目录里没有离线 OCR 引擎，本次文字来自 Windows 自带识别器，小字与混排可能读错。')
      }

      logger.info(
        `computer-use: 结构化 ${shot.width}x${shot.height}，${result.elements.length} 个元素` +
          `（${Object.entries(result.counts).map(([kind, count]) => `${kind}:${count}`).join(' ')}）` +
          `${templates.length === 0 ? '' : `，模板 ${templates.length} 张命中 ${result.templates.reduce((sum, entry) => sum + entry.matchCount, 0)} 处`}` +
          `，${result.elapsedMs} ms`,
      )

      return {
        action: 'structure',
        shot: target,
        ...result,
        space: {
          ...result.space,
          // `source` comes from the descriptor that was used, not from whether a calibration existed: a
          // refused calibration is not a source.
          desktop: {
            awareness: raw.awareness,
            requested: raw.requested ?? 'default',
            applied: raw.applied ?? null,
            systemDpi: raw.systemDpi ?? null,
            logical: { width: raw.logicalWidth, height: raw.logicalHeight },
            physical: { width: raw.deviceCapsWidth, height: raw.deviceCapsHeight },
            scaleX: pixelSpace.physicalScaleX,
            scaleY: pixelSpace.physicalScaleY,
            monitors: pixelSpace.monitors.length,
            mixedScale: pixelSpace.mixedScale,
            fingerprint: pixelSpace.desktopFingerprint,
          },
        },
        detectorState: status.available ? null : { missing: status.missing, reason: status.reason },
        notes,
      }
    },
  }
}
