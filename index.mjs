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
  const projectRoot = optionalString(config, 'projectRoot', HERE, 'config.projectRoot')
  const screenshotDir = optionalString(config, 'screenshotDir', null, 'config.screenshotDir')

  let scale = ocr.scale
  if (scale === undefined || scale === null) scale = 'auto'
  if (scale !== 'auto' && (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0)) {
    throw new TypeError('computer-use: config.ocr.scale must be "auto" or a positive number')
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
