/**
 * Where a shared dependency lives: **the plugin's own directory first, the shared directory as the
 * fallback.**
 *
 * The family keeps one directory per user for the static dependencies every plugin borrows:
 *
 * ```
 * ~/.dsh-plugins/
 *   ffmpeg/bin/            ffmpeg.exe, ffprobe.exe, ffplay.exe (dsh-ffmpeg owns the install)
 *   ocr/<source>/          the offline OCR engine, with its 7zr.exe under tools/ (dsh-ocr)
 *   models/yamnet/         YAMNet ONNX + class map (dsh-video-audio)
 *   models/u2netp/         the matting model (video-factory)
 *   models/yolo/           YOLOv8n ONNX detector (dsh-screen-recorder), read here as well
 *   lib/onnxruntime-web/   the ONNX WASM runtime, shared by matting, audio events and the detector
 * ```
 *
 * That directory is the **fallback**, not the first choice. A plugin that carries its own copy — an
 * offline package, a checkout with `vendor/` filled in, a hand-placed ffmpeg — uses what it already
 * has, and only reaches for the shared directory when it has nothing of its own. That ordering is what
 * makes a copied plugin self-contained *and* keeps a machine with a normal install working unchanged.
 *
 * The search, most specific first:
 *
 *   1. `<plugin>/`          the plugin's own directory: `models/`, `ffmpeg/`, `ocr/`, `lib/`
 *   2. `<plugin>/vendor/`   the same thing under `vendor/`, which is where the family kept it before
 *                           the shared directory existed
 *   3. the shared directory: `DSH_PLUGIN_HOME` when it is set, otherwise `~/.dsh-plugins/`
 *
 * **Resolution is not an env var.** Roots 1 and 2 come from where this module sits, so a moved or
 * copied plugin keeps working. `DSH_PLUGIN_HOME` moves the shared directory — the safety net — for the
 * machine whose home directory is not where the assets should go. It does not outrank the plugin's own
 * copy: forcing a different copy means removing or renaming the one in the plugin directory.
 *
 * Two rules keep this honest:
 *
 * - **The exported `SHARED_*` constants are the shared directory's paths**, not the result of the
 *   search. They are computed at import and never touch the filesystem. A caller that wants "whichever
 *   copy is actually installed" asks {@link resolveShared} or {@link sharedCandidates} at call time —
 *   the OCR engine in particular can be installed *while this process is running*, so a path frozen at
 *   import would go stale exactly when it mattered.
 * - **Nothing here writes anything.** Installers own that; every reader reports `source`, the rule that
 *   answered, so "which copy am I using" is a fact rather than a guess.
 *
 * This module is deliberately self-contained and duplicated in each plugin: the six are independent
 * packages, and a plugin installed on its own must not need a checkout of the others.
 *
 * @module dsh-computer-use/core/home
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

/** This plugin's package root, resolved from this module so a `link:` install still works. */
export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The directory name every plugin in this family shares. */
export const HOME_DIR_NAME = '.dsh-plugins'

/** Environment variable that overrides where the shared directory is, for one machine. */
export const HOME_ENV = 'DSH_PLUGIN_HOME'

/**
 * The per-user shared directory.
 *
 * One per user, so two users on one machine cannot see or overwrite each other's 200 MB, and a machine
 * that moves keeps working.
 */
export const USER_SHARED_ROOT = resolve(join(homedir(), HOME_DIR_NAME))

/**
 * The shared directory named by `DSH_PLUGIN_HOME`, or null when it is unset or blank.
 *
 * Blank is treated as unset rather than as "the current directory": an empty variable is almost always
 * an unset one that a shell passed through, and resolving it to `cwd` would put the shared assets
 * wherever the process happened to start.
 *
 * @returns {string|null} the absolute override root.
 */
function readEnvRoot() {
  const value = process.env[HOME_ENV]
  return typeof value === 'string' && value.trim() !== '' ? resolve(value.trim()) : null
}

/** The shared directory `DSH_PLUGIN_HOME` names, or null. */
export const ENV_SHARED_ROOT = readEnvRoot()

/**
 * The shared directory in force: the override when there is one, otherwise the per-user home.
 *
 * This is the fallback tier for readers, and the one place a *writer* belongs — an installer, the
 * scripts library, tray evidence — because it is the one root that exists for this user whether or not
 * the plugin carries anything of its own.
 */
export const SHARED_ROOT = ENV_SHARED_ROOT ?? USER_SHARED_ROOT

/**
 * Every place a shared dependency may live, most specific first.
 *
 * `source` is the name of the rule, not a description: it is what a status report prints, and it is the
 * difference between "the engine was found" and "the engine was found in the shared directory".
 *
 * @type {ReadonlyArray<{root: string, source: 'plugin'|'plugin-vendor'|'env'|'home'}>}
 */
export const SHARED_ROOTS = Object.freeze([
  { root: PLUGIN_ROOT, source: 'plugin' },
  { root: join(PLUGIN_ROOT, 'vendor'), source: 'plugin-vendor' },
  { root: SHARED_ROOT, source: ENV_SHARED_ROOT === null ? 'home' : 'env' },
])

/**
 * A path below the shared directory when the plugin has nothing of its own.
 *
 * Used for anything this plugin *writes*, and for the exported `SHARED_*` constants. When the same
 * relative path exists in the plugin's own directory, the search answers instead — see
 * {@link resolveShared}.
 *
 * @param {...string} parts - path segments below the root.
 * @returns {string} the absolute path.
 */
export function sharedPath(...parts) {
  return resolveShared(...parts).path
}

/**
 * Every root's version of one relative path, in search order, with whether it is there.
 *
 * This is the call-time form: it asks the filesystem now, so a dependency installed after this process
 * started is found. The two questions it answers are "where would I look" and "where is it".
 *
 * @param {...string} parts - path segments below each root.
 * @returns {{path: string, root: string, source: string, exists: boolean}[]} one entry per root.
 */
export function sharedCandidates(...parts) {
  return SHARED_ROOTS.map((entry) => {
    const path = resolve(entry.root, ...parts)
    return { path, root: entry.root, source: entry.source, exists: existsSync(path) }
  })
}

/**
 * The first root that actually holds one thing, else the shared directory.
 *
 * The fallback matters as much as the search: a caller asking for a path that does not exist yet still
 * has to get somewhere to create it, and that somewhere is the shared directory rather than the plugin
 * directory — a plugin's own tree is not where a user's scripts should be written. The returned object
 * carries every candidate tried, so a failure can name all of them instead of one — which is the
 * difference between "not installed" and "installed somewhere I did not look".
 *
 * @param {string[]} parts - path segments below each root.
 * @param {{root: string, source: string}[]} [roots] - the roots to search, in order. Defaults to {@link SHARED_ROOTS}.
 * @param {(path: string) => boolean} [exists] - the existence test. Defaults to `existsSync`.
 * @returns {{path: string, root: string, source: string, exists: boolean, tried: {path: string, source: string, exists: boolean}[]}} the resolution.
 */
export function pickShared(parts, roots = SHARED_ROOTS, exists = existsSync) {
  const tried = []
  for (const entry of roots) {
    const path = resolve(entry.root, ...parts)
    const present = exists(path)
    tried.push({ path, source: entry.source, exists: present })
    if (present) return { path, root: entry.root, source: entry.source, exists: true, tried }
  }
  const fallback = ENV_SHARED_ROOT === null ? 'home' : 'env'
  return { path: resolve(SHARED_ROOT, ...parts), root: SHARED_ROOT, source: fallback, exists: false, tried }
}

/**
 * The first root that holds one relative path, else the shared directory.
 *
 * @param {...string} parts - path segments below each root.
 * @returns {{path: string, root: string, source: string, exists: boolean, tried: {path: string, source: string, exists: boolean}[]}} the resolution.
 */
export function resolveShared(...parts) {
  return pickShared(parts)
}

/** The shared ffmpeg directory: holds `bin/` and a `SOURCE.json`. */
export const SHARED_FFMPEG_DIR = resolve(SHARED_ROOT, 'ffmpeg')

/** The shared ffmpeg binary directory: what an install writes. */
export const SHARED_FFMPEG_BIN = resolve(SHARED_ROOT, 'ffmpeg', 'bin')

/** The shared OCR engine directory. */
export const SHARED_OCR_DIR = resolve(SHARED_ROOT, 'ocr')

/** The shared models directory. */
export const SHARED_MODELS_DIR = resolve(SHARED_ROOT, 'models')

/** The shared YAMNet directory. */
export const SHARED_YAMNET_DIR = resolve(SHARED_ROOT, 'models', 'yamnet')

/** The shared matting model directory. */
export const SHARED_MATTE_DIR = resolve(SHARED_ROOT, 'models', 'u2netp')

/**
 * The shared object-detector directory.
 *
 * `dsh-screen-recorder` installs a pinned YOLOv8n ONNX here, and it is the same file this plugin's
 * `computer_screen {action:"structure"}` wants: a screenshot is a frame, and the detector that finds a
 * person in a recording finds a button's icon in a still. Sharing the file rather than downloading a
 * second copy is the whole point of this layout, and it is also why nothing here installs it — this
 * plugin reads that directory, and an offline copy carries its own.
 */
export const SHARED_YOLO_DIR = resolve(SHARED_ROOT, 'models', 'yolo')

/** The shared library directory. The ONNX WASM runtime lives here. */
export const SHARED_LIB_DIR = resolve(SHARED_ROOT, 'lib')

/** The shared ONNX WASM runtime directory. */
export const SHARED_RUNTIME_DIR = resolve(SHARED_ROOT, 'lib', 'onnxruntime-web')

/**
 * The executable name for one ffmpeg-family tool on this platform.
 *
 * Only Windows carries this family today — every ffmpeg installer here downloads a `win64` build — so
 * on any other platform the name is one nothing will match, which is what a non-Windows host should
 * conclude from a directory of `.exe` files.
 *
 * @param {'ffmpeg'|'ffprobe'|'ffplay'} stem - which binary.
 * @returns {string} the file name.
 */
export function binaryName(stem) {
  return process.platform === 'win32' ? `${stem}.exe` : stem
}

/**
 * Where the shared directory came from, and where else this plugin will look.
 *
 * A report that has to be checkable needs both halves: the shared directory in force (the fallback),
 * and the plugin's own directory, which is asked first. `sharedRoot` and `source` keep their original
 * meaning — the shared directory and the rule that produced it — so existing readers keep working.
 *
 * @returns {{sharedRoot: string, source: 'env'|'home', envVar: string, homeDir: string, pluginRoot: string, roots: {root: string, source: string}[]}} the layout in force.
 */
export function sharedHomeState() {
  const fromEnv = ENV_SHARED_ROOT !== null
  return {
    sharedRoot: SHARED_ROOT,
    source: fromEnv ? 'env' : 'home',
    envVar: HOME_ENV,
    homeDir: homedir(),
    pluginRoot: PLUGIN_ROOT,
    roots: SHARED_ROOTS.map((entry) => ({ root: entry.root, source: entry.source })),
  }
}

/** How many directory levels above this plugin a sibling checkout can be found. */
export const SIBLING_OFFSETS = [['..'], ['..', '..']]
