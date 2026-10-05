/**
 * The `computer-use` Host plugin: seeing the screen, pointing at it, typing into it, and reading
 * text back off it, as ordinary DSH tools.
 *
 * The plugin is a plain ESM module with no harness import, so a profile can install it without a
 * build step and without a dependency edge on the harness packages it composes with. It validates
 * its own config, because validating through the Loader would require the dependency this module
 * exists to avoid.
 *
 * Division of labour, which the rest of the code depends on:
 *   DSH decides what to do on screen — which window, which control, in what order, from what it
 *   saw last time.
 *   This plugin only acts and reports: it moves the real pointer, types real keys, and returns
 *   what it observed. Every action is a single step, so each one is separately recorded and
 *   separately failable.
 *
 * Two consequences are built in rather than left to the caller: real input occupies the machine
 * while it runs, and injected input fails silently — a click always "succeeds". So actions return
 * what they observed, and the one action that locates a label refuses to click when it cannot find
 * it.
 *
 * @module computer-use
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INPUT_TRANSPORTS } from './src/core/automation.mjs'
import { DEFAULT_SCRIPTS_DIR, SCRIPT_LIMITS } from './src/core/script.mjs'
import { registerTools } from './src/tools/index.mjs'

/** Stable Cordis plugin name. */
export const name = 'computer-use'

/** Services required before tools can be registered. */
export const inject = ['tools']

const HERE = dirname(fileURLToPath(import.meta.url))

/** The plugin's own repository root: where its scripts and the virtual HID client live. */
export const PLUGIN_ROOT = HERE

/** Default recogniser language: Simplified Chinese, which still reads Latin text correctly. */
export const DEFAULT_OCR_LANGUAGE = 'zh-Hans-CN'

/** Default patience for one screen reading; a full screen measures in the low hundreds of ms. */
export const DEFAULT_OCR_TIMEOUT_MS = 30_000

/** Default patience for one PowerShell action: capture and input all answer in milliseconds. */
export const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000

/**
 * Read an optional string field, allowing null to mean "use the default".
 * @param {object} raw - the raw config object.
 * @param {string} key - field name.
 * @param {string|null} fallback - value used when the field is absent or null.
 * @param {string} where - path used in the error message.
 * @returns {string|null} the resolved value.
 */
function optionalString(raw, key, fallback, where) {
  const value = raw[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new TypeError(`computer-use: ${where} must be a string or null`)
  return value
}

/**
 * Read a positive number field.
 * @param {object} raw - the raw config object.
 * @param {string} key - field name.
 * @param {number} fallback - value used when the field is absent.
 * @param {string} where - path used in the error message.
 * @returns {number} the resolved value.
 */
function optionalPositiveNumber(raw, key, fallback, where) {
  const value = raw[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`computer-use: ${where} must be a positive number`)
  }
  return value
}

/**
 * Read the transport preference: null means the built-in order, and anything else must name
 * transports this plugin actually implements.
 * @param {object} raw - the `input` block.
 * @returns {string[]|null} the order, or null for the built-in one.
 */
function optionalPreference(raw) {
  const value = raw.preference
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('computer-use: config.input.preference must be a non-empty array of transport names or null')
  }
  for (const entry of value) {
    if (!INPUT_TRANSPORTS.includes(entry)) {
      throw new TypeError(
        `computer-use: config.input.preference lists ${JSON.stringify(entry)}, which is not one of ${INPUT_TRANSPORTS.join(', ')}`,
      )
    }
  }
  return [...value]
}

/**
 * Validate and normalize the row's config.
 *
 * Misconfiguration fails loud here, at activation, rather than surfacing later as a confusing tool
 * error — which matters more than usual here, because the failure mode of this plugin is silent:
 * input that goes nowhere still reports success.
 *
 * @param {object} [raw] - the row's `config`.
 * @returns {object} the normalized config.
 * @throws {TypeError} when a field has the wrong type.
 */
export function normalizeConfig(raw) {
  const config = raw ?? {}
  const input = config.input ?? {}
  const ocr = config.ocr ?? {}
  const detector = config.detector ?? {}
  const calibration = config.calibration ?? {}
  const projectRoot = optionalString(config, 'projectRoot', HERE, 'config.projectRoot')
  const screenshotDir = optionalString(config, 'screenshotDir', null, 'config.screenshotDir')

  let scale = ocr.scale
  if (scale === undefined || scale === null) scale = 'auto'
  if (scale !== 'auto' && (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0)) {
    throw new TypeError('computer-use: config.ocr.scale must be "auto" or a positive number')
  }

  const minScore = detector.minScore
  if (minScore !== undefined && minScore !== null && (typeof minScore !== 'number' || minScore < 0 || minScore > 1)) {
    throw new TypeError('computer-use: config.detector.minScore must be a number in 0..1 or null')
  }

  return {
    projectRoot,
    // Screenshots are scratch, not deliverables: defaulting them into the plugin's own tmp/ keeps
    // a caller that forgets to name a file from scattering PNGs through the working directory.
    screenshotDir: screenshotDir === null ? resolve(projectRoot, 'tmp', 'screens') : screenshotDir,
    scriptTimeoutMs: optionalPositiveNumber(config, 'scriptTimeoutMs', DEFAULT_SCRIPT_TIMEOUT_MS, 'config.scriptTimeoutMs'),
    input: {
      preference: optionalPreference(input),
    },
    ocr: {
      language: optionalString(ocr, 'language', DEFAULT_OCR_LANGUAGE, 'config.ocr.language'),
      scale,
      timeoutMs: optionalPositiveNumber(ocr, 'timeoutMs', DEFAULT_OCR_TIMEOUT_MS, 'config.ocr.timeoutMs'),
    },
    // The detector is read from the shared plugin home, so the only things worth configuring are how
    // sure it has to be and which copy to use — never whether to download one, which is not this
    // plugin's to do.
    detector: {
      minScore: minScore ?? null,
      modelPath: optionalString(detector, 'modelPath', null, 'config.detector.modelPath'),
      threads: optionalPositiveNumber(detector, 'threads', 1, 'config.detector.threads'),
    },
    // Calibration writes two screenshots per probe and moves the real pointer. Its scratch directory is
    // configurable because a caller may want the evidence somewhere it can find it again.
    calibration: {
      scratchDir: optionalString(calibration, 'scratchDir', null, 'config.calibration.scratchDir'),
    },
    // The tray actions keep more evidence per call than anything else here — a before and an after for
    // every hover and every menu — because each of their conclusions is a comparison and the pair is
    // what makes it checkable. That is also why the directory is worth being able to move.
    tray: {
      scratchDir: optionalString(config.tray ?? {}, 'scratchDir', null, 'config.tray.scratchDir'),
    },
    vision: {
      // Classifier thresholds, left null so `vision.mjs` supplies its own measured defaults rather than
      // this module inventing a second set that can drift from them.
      thresholds: config.vision?.thresholds ?? null,
      minRegionPixels: optionalPositiveNumber(config.vision ?? {}, 'minRegionPixels', 64, 'config.vision.minRegionPixels'),
    },
    // Scripts are the caller's routines, so where they live is the caller's business: the shared plugin
    // home by default (they survive a plugin update or a fresh clone), a project directory when a
    // scenario belongs beside the code it drives.
    scripts: {
      dir: optionalString(config.scripts ?? {}, 'dir', DEFAULT_SCRIPTS_DIR, 'config.scripts.dir') ?? DEFAULT_SCRIPTS_DIR,
      timeoutMs: optionalPositiveNumber(config.scripts ?? {}, 'timeoutMs', SCRIPT_LIMITS.timeoutMs, 'config.scripts.timeoutMs'),
      maxSteps: optionalPositiveNumber(config.scripts ?? {}, 'maxSteps', SCRIPT_LIMITS.maxSteps, 'config.scripts.maxSteps'),
    },
  }
}

/**
 * Mount the tools.
 *
 * Registration is wrapped so a failure to reach the `tools` service is logged clearly instead of
 * looking like a silent no-op: a plugin that loads but exposes nothing is the hardest kind of
 * failure to notice — and this plugin's whole surface is about actions that can fail silently.
 *
 * @param {object} ctx - plugin context.
 * @param {object} rawConfig - the row's config.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  let config
  try {
    config = normalizeConfig(rawConfig)
  } catch (error) {
    ctx.logger.error(`computer-use: 配置无效，插件未注册任何工具：${error.message}`)
    return
  }

  ctx.inject(['tools'], (toolsCtx) => {
    const outcome = registerTools(toolsCtx, config, ctx.logger)
    if (outcome.registered.length === 0) {
      ctx.logger.error('computer-use: 没有注册任何工具，插件实际上不可用')
    }
  })
}
