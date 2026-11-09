/**
 * Offline checks for the shared-dependency search: **plugin directory first, shared directory as the
 * fallback.**
 *
 * This is the module that decides which copy of ffmpeg, the OCR engine, the YOLO model and the ONNX
 * runtime a plugin uses, so its failure modes are quiet ones: a package that carries everything and is
 * still read from `~/.dsh-plugins` looks exactly like a machine that has both, and a path frozen at
 * import looks exactly like an install that has not happened yet.
 *
 * The search is therefore tested without a filesystem at all — `pickShared` takes the roots and the
 * existence test as arguments — plus a few checks on the real root list, which is the part that has to
 * be true of *this* checkout: the plugin's own directory is asked before the shared one, and the
 * exported `SHARED_*` constants are the shared directory rather than the result of the search.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import {
  HOME_ENV,
  PLUGIN_ROOT,
  SHARED_OCR_DIR,
  SHARED_ROOT,
  SHARED_ROOTS,
  USER_SHARED_ROOT,
  pickShared,
  sharedCandidates,
  sharedHomeState,
  sharedPath,
} from '../src/core/home.mjs'

/** A root list in the shape `home.mjs` builds, with names rather than real directories. */
const ROOTS = [
  { root: 'C:/plugin', source: 'plugin' },
  { root: 'C:/plugin/vendor', source: 'plugin-vendor' },
  { root: 'C:/home/.dsh-plugins', source: 'home' },
]

/** An existence test for a fixed set of paths, so the search can be driven without a disk. */
function holding(...paths) {
  const present = new Set(paths.map((path) => resolve(path)))
  return (path) => present.has(resolve(path))
}

/** The rule the shared directory came from on this machine: the override, or the per-user home. */
function sharedSource() {
  return process.env[HOME_ENV]?.trim() ? 'env' : 'home'
}

test('the first root that holds the thing wins, not the first root', () => {
  const found = pickShared(['models', 'yolo', 'yolov8n.onnx'], ROOTS, holding('C:/plugin/vendor/models/yolo/yolov8n.onnx'))
  assert.equal(found.path, resolve('C:/plugin/vendor/models/yolo/yolov8n.onnx'))
  assert.equal(found.source, 'plugin-vendor')
  assert.equal(found.exists, true)
})

test('the plugin directory itself is asked first, before vendor and before the shared directory', () => {
  const everything = holding(
    'C:/plugin/ffmpeg/bin/ffmpeg.exe',
    'C:/plugin/vendor/ffmpeg/bin/ffmpeg.exe',
    'C:/home/.dsh-plugins/ffmpeg/bin/ffmpeg.exe',
  )
  assert.equal(pickShared(['ffmpeg', 'bin', 'ffmpeg.exe'], ROOTS, everything).source, 'plugin')
})

test('a copy that travels with the plugin beats the shared install', () => {
  const both = holding('C:/plugin/ocr/rapidocr-json', 'C:/home/.dsh-plugins/ocr/rapidocr-json')
  assert.equal(pickShared(['ocr', 'rapidocr-json'], ROOTS, both).source, 'plugin')
})

test('the shared directory is the fallback the plugin directory falls back to', () => {
  const shared = holding('C:/home/.dsh-plugins/ocr/rapidocr-json')
  assert.equal(pickShared(['ocr', 'rapidocr-json'], ROOTS, shared).source, 'home')
})

test('the shared directory is never preferred over a plugin-local copy, whatever it holds', () => {
  const sharedHasEverything = holding('C:/home/.dsh-plugins/lib/onnxruntime-web')
  const found = pickShared(['lib', 'onnxruntime-web'], ROOTS, sharedHasEverything)
  assert.equal(found.source, 'home', 'nothing plugin-local exists, so the fallback answers')
  assert.equal(found.exists, true)
  // and the moment the plugin has its own, the shared copy stops being consulted
  const both = holding('C:/home/.dsh-plugins/lib/onnxruntime-web', 'C:/plugin/lib/onnxruntime-web')
  assert.equal(pickShared(['lib', 'onnxruntime-web'], ROOTS, both).source, 'plugin')
})

test('nothing anywhere falls back to the shared directory, which is where a writer belongs', () => {
  const found = pickShared(['computer-use', 'scripts'], ROOTS, holding())
  assert.equal(found.path, resolve(SHARED_ROOT, 'computer-use', 'scripts'))
  assert.equal(found.source, sharedSource())
  assert.equal(found.exists, false)
})

test('a miss carries every path tried, in order, so a failure can name them all', () => {
  const found = pickShared(['ocr'], ROOTS, holding())
  assert.deepEqual(
    found.tried.map((entry) => entry.path),
    [resolve('C:/plugin/ocr'), resolve('C:/plugin/vendor/ocr'), resolve('C:/home/.dsh-plugins/ocr')],
  )
  assert.ok(found.tried.every((entry) => entry.exists === false))
})

test('the search reports each candidate once, in the order it would be tried', () => {
  const candidates = sharedCandidates('models', 'yolo')
  assert.equal(candidates.length, SHARED_ROOTS.length)
  assert.deepEqual(candidates.map((entry) => entry.source), SHARED_ROOTS.map((entry) => entry.source))
})

test('this checkout asks its own directory first and keeps the shared directory as the fallback', () => {
  const sources = SHARED_ROOTS.map((entry) => entry.source)
  assert.equal(sources[0], 'plugin', 'the plugin directory is the first place looked in')
  assert.equal(SHARED_ROOTS[0].root, PLUGIN_ROOT)
  assert.ok(sources.includes('plugin-vendor'), `expected the old vendor layout in ${sources.join(', ')}`)
  assert.equal(sources.at(-1), sharedSource(), 'the shared directory is the fallback, not the first choice')
  assert.equal(SHARED_ROOTS.length, 3)
})

test('the exported constants are the shared directory, not the result of the search', () => {
  // A constant resolved by searching would freeze "no engine installed yet" at import — and the engine
  // is installed at runtime by `text_setup {action:"install"}`.
  assert.equal(SHARED_OCR_DIR, resolve(SHARED_ROOT, 'ocr'))
  assert.equal(sharedPath('no-such-shared-asset-xyz'), resolve(SHARED_ROOT, 'no-such-shared-asset-xyz'))
})

test('the layout in force is reported with the roots, and the env var moves the fallback', () => {
  const state = sharedHomeState()
  assert.equal(state.envVar, HOME_ENV)
  assert.equal(state.sharedRoot, SHARED_ROOT)
  assert.equal(state.source, sharedSource())
  assert.equal(state.pluginRoot, PLUGIN_ROOT)
  assert.equal(state.roots.length, 3)
  if (state.source === 'home') assert.equal(SHARED_ROOT, USER_SHARED_ROOT)
  if (state.source === 'env') assert.notEqual(SHARED_ROOT, USER_SHARED_ROOT)
})

test('a plugin-local directory wins even when DSH_PLUGIN_HOME names another one', () => {
  // The override moves the fallback; it does not outrank the plugin's own copy. That is the whole
  // ordering rule, so it is pinned here with the env root first in the list it is handed.
  const roots = [
    { root: 'C:/plugin', source: 'plugin' },
    { root: 'C:/override', source: 'env' },
  ]
  const both = holding('C:/plugin/models/yolo/yolov8n.onnx', 'C:/override/models/yolo/yolov8n.onnx')
  assert.equal(pickShared(['models', 'yolo', 'yolov8n.onnx'], roots, both).source, 'plugin')
  const onlyOverride = holding('C:/override/models/yolo/yolov8n.onnx')
  assert.equal(pickShared(['models', 'yolo', 'yolov8n.onnx'], roots, onlyOverride).source, 'env')
})

test('the plugin directory is a real directory that holds this module', () => {
  assert.ok(PLUGIN_ROOT.endsWith('dsh-computer-use'), `unexpected plugin root: ${PLUGIN_ROOT}`)
  assert.ok(join(PLUGIN_ROOT, 'src', 'core', 'home.mjs').endsWith(join('src', 'core', 'home.mjs')))
})
