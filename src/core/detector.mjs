/**
 * Object detection on a screenshot, with the YOLO model the family already shares.
 *
 * A screenshot is a frame, and the same YOLOv8n ONNX that finds a person in a recording finds a
 * button's icon, a dialog, or a browser window in a still. The model is not downloaded or vendored
 * here — `dsh-screen-recorder` installs one pinned copy at `~/.dsh-plugins/models/yolo/yolov8n.onnx`
 * and the ONNX WASM runtime lives beside it at `~/.dsh-plugins/lib/onnxruntime-web`, so this module
 * is entirely about **reading** those two and about the one thing a still image needs that a video
 * frame does not: no ffmpeg, because the pixels are already decoded.
 *
 * Those two are read along the plugin's shared-dependency search path (`home.mjs`): the plugin's own
 * directory is asked first, so an offline copy that carries them finds them there, and the shared
 * `~/.dsh-plugins` is the fallback. Both are resolved per call, never cached as a path.
 *
 * That is the whole reason this is a separate module rather than a call into the recorder's
 * detector: the recorder's pipeline reads frames through ffmpeg, and a desktop screenshot has
 * already been read by `png.mjs` into exactly the RGB bytes a tensor is built from. Reaching for
 * ffmpeg to decode a PNG that is already in memory would add a process, a temporary file and a
 * failure mode to every detection.
 *
 * ## What a detection is, and what it is not
 *
 * The output is boxes in **image pixels**, with a class name and a score, in the same space OCR
 * reports in, so a caller converts one kind of evidence exactly like the other. COCO's 80 classes
 * are everyday objects, not interface controls: this finds *a person*, *a laptop*, *a tv*, *a chair*,
 * and nothing called "button". It is therefore an input to structure, not a substitute for it — the
 * classical segmenter in `vision.mjs` finds the rectangles a screen is made of, and the detector says
 * what some of them are pictures of.
 *
 * Every load is lazy and cached for the process, so a machine with no model pays nothing until
 * something asks to detect.
 *
 * @module computer-use/core/detector
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SHARED_LIB_DIR, pickShared } from './home.mjs'
import { resize, toRgb24 } from './png.mjs'

/** Raised when detection cannot run, or a model output cannot be read. */
export class DetectorError extends Error {
  /**
   * @param {string} message - what failed and what to do about it.
   */
  constructor(message) {
    super(message)
    this.name = 'DetectorError'
  }
}

/**
 * The detector this module reads, with everything needed to describe it honestly.
 *
 * The bytes and digest are the values `dsh-screen-recorder` pinned when it installed the file; they
 * are recorded here so a report can say which model it is and a caller can check the copy it has.
 * Nothing here enforces the digest: this plugin does not own the install, and refusing to use a
 * model somebody else installed because its digest moved would break the shared-file arrangement the
 * whole layout is for. The digest is reported, not policed.
 */
export const DETECTOR_MODEL = Object.freeze({
  name: 'yolov8n',
  file: 'yolov8n.onnx',
  label: 'YOLOv8n（COCO 80 类目标检测，ONNX）',
  bytes: 12_816_851,
  sha256: '7c535d68ea6e1ab58525e8e9d5b880a6424b3bb0f47276639aa037e394b70e72',
  license: 'AGPL-3.0（模型上游为 Ultralytics YOLOv8）',
  classes: 80,
  inputSide: 640,
})

/** The 80 COCO class names, in the order YOLOv8 emits them. */
export const COCO_CLASSES = Object.freeze([
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard', 'tennis racket', 'bottle',
  'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple', 'sandwich', 'orange',
  'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch', 'potted plant', 'bed',
  'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone', 'microwave', 'oven',
  'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush',
])

/** The Chinese names for the classes a desktop screenshot actually produces, for readable output. */
export const CLASS_LABELS_ZH = Object.freeze({
  person: '人', bicycle: '自行车', car: '汽车', motorcycle: '摩托车', bus: '公交车', truck: '卡车',
  bench: '长椅', cat: '猫', dog: '狗', backpack: '背包', umbrella: '雨伞', handbag: '手提包',
  bottle: '瓶子', cup: '杯子', bowl: '碗', chair: '椅子', couch: '沙发', 'potted plant': '盆栽',
  bed: '床', 'dining table': '桌子', toilet: '马桶', tv: '显示器/电视', laptop: '笔记本',
  mouse: '鼠标', remote: '遥控器', keyboard: '键盘', 'cell phone': '手机', microwave: '微波炉',
  oven: '烤箱', sink: '水槽', refrigerator: '冰箱', book: '书', clock: '钟表', vase: '花瓶',
  scissors: '剪刀', 'teddy bear': '玩偶', 'hair drier': '吹风机', toothbrush: '牙刷',
})

/** Where the ONNX runtime's three files live below the primary shared library directory. */
export const RUNTIME_PACKAGE_DIR = join(SHARED_LIB_DIR, 'onnxruntime-web', 'node_modules', 'onnxruntime-web')

/** The runtime's three files, below its package directory. */
const RUNTIME_FILES = Object.freeze({
  entry: ['dist', 'ort.wasm.mjs'],
  binary: ['dist', 'ort-wasm-simd-threaded.wasm'],
  loader: ['dist', 'ort-wasm-simd-threaded.mjs'],
})

/**
 * Resolve the runtime's entry and binary, whether or not they exist.
 *
 * Both paths are returned even when nothing is there, so an error can name the file that was
 * expected instead of saying "the runtime is missing" and leaving the reader to guess where it
 * should have been. A copy only counts when the loader entry and the WASM binary are **both** there: a
 * half-unpacked runtime must not shadow a working one further down the search path.
 *
 * @returns {{entry: string, binary: string, loader: string, packageDir: string, source: string, exists: boolean, tried: object[]}} the resolution.
 */
export function resolveRuntime() {
  const resolved = pickShared(
    ['lib', 'onnxruntime-web', 'node_modules', 'onnxruntime-web'],
    undefined,
    (path) => existsSync(join(path, ...RUNTIME_FILES.entry)) && existsSync(join(path, ...RUNTIME_FILES.binary)),
  )
  const packageDir = resolved.path
  return {
    entry: join(packageDir, ...RUNTIME_FILES.entry),
    binary: join(packageDir, ...RUNTIME_FILES.binary),
    loader: join(packageDir, ...RUNTIME_FILES.loader),
    packageDir,
    source: resolved.source,
    exists: resolved.exists,
    tried: resolved.tried,
  }
}

/**
 * Resolve the detector model: a configured path first, then the shared search path.
 *
 * @param {object} [config] - normalized plugin config.
 * @returns {{path: string, source: string, exists: boolean, bytes: number|null, tried: object[]}} the resolution.
 */
export function resolveDetectorModel(config = {}) {
  const configured = config?.detector?.modelPath
  if (typeof configured === 'string' && configured.trim() !== '') {
    const path = resolve(configured.trim())
    return { path, source: 'config', exists: existsSync(path), bytes: sizeOf(path), tried: [] }
  }
  const resolved = pickShared(['models', 'yolo', DETECTOR_MODEL.file])
  return {
    path: resolved.path,
    source: resolved.source,
    exists: resolved.exists,
    bytes: sizeOf(resolved.path),
    tried: resolved.tried,
  }
}

/**
 * The size of a file, or null.
 * @param {string} path - the file.
 * @returns {number|null} bytes.
 */
function sizeOf(path) {
  try {
    return statSync(path).size
  } catch {
    return null
  }
}

/**
 * Whether detection can run right now, and what is missing when it cannot.
 *
 * The two things are reported separately because they are owned by different plugins and are fixed
 * differently: the model by `dsh-screen-recorder`, the runtime by `dsh-video-audio`. "Detection is
 * unavailable" with no reason sends a reader to the wrong one half the time.
 *
 * @param {object} [config] - normalized plugin config.
 * @returns {{available: boolean, model: object, runtime: object, missing: string[], reason: string|null}} the state.
 */
export function detectorState(config = {}) {
  const model = resolveDetectorModel(config)
  const runtime = resolveRuntime()
  const missing = []
  if (!model.exists) missing.push('model')
  if (!runtime.exists) missing.push('runtime')

  const reasons = []
  if (!model.exists) {
    reasons.push(
      `目标检测模型不在 ${model.path}（找过 ${model.tried.map((entry) => entry.path).join('、')}）：` +
        '它由 dsh-screen-recorder 安装（该插件的 screen_setup {action:"install_detector"}）；随插件的副本放在 <插件>\\models\\yolo。',
    )
  }
  if (!runtime.exists) {
    reasons.push(
      `ONNX 推理运行时不在 ${runtime.entry}（找过 ${runtime.tried.map((entry) => entry.path).join('、')}）：` +
        '它由 dsh-video-audio 安装（audio_setup {action:"install"}）；随插件的副本放在 <插件>\\lib\\onnxruntime-web。',
    )
  }

  return {
    available: missing.length === 0,
    model: {
      name: DETECTOR_MODEL.name,
      path: model.path,
      source: model.source,
      exists: model.exists,
      bytes: model.bytes,
      expectedBytes: DETECTOR_MODEL.bytes,
      license: DETECTOR_MODEL.license,
      classes: DETECTOR_MODEL.classes,
    },
    runtime: {
      entry: runtime.entry,
      binary: runtime.binary,
      source: runtime.source,
      exists: runtime.exists,
    },
    missing,
    reason: reasons.length === 0 ? null : reasons.join(' '),
  }
}

/** Cached inference session. A promise, so concurrent callers share one load. */
let sessionPromise = null

/**
 * Load (once) the ONNX session for the detector.
 *
 * @param {object} [config] - normalized plugin config.
 * @returns {Promise<{session: object, ort: object, inputName: string, inputType: string, side: number, outputName: string}>} the session and its input contract.
 * @throws {DetectorError} when the model or the runtime is not available.
 */
export async function loadDetector(config = {}) {
  if (sessionPromise !== null) return sessionPromise

  sessionPromise = (async () => {
    const state = detectorState(config)
    if (!state.available) throw new DetectorError(state.reason ?? '目标检测不可用')

    const runtime = resolveRuntime()
    const ort = await import(pathToFileURL(runtime.entry).href)
    const threads = Number(config?.detector?.threads) > 0 ? Number(config.detector.threads) : 1
    ort.env.wasm.numThreads = threads
    ort.env.wasm.proxy = false
    // Named explicitly: the threaded loader is resolved relative to a document by default, and this
    // process has no document.
    ort.env.wasm.wasmPaths = {
      wasm: pathToFileURL(runtime.binary).href,
      mjs: pathToFileURL(runtime.loader).href,
    }

    const session = await ort.InferenceSession.create(readFileSync(state.model.path), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    })
    const input = session.inputMetadata?.[0] ?? { name: session.inputNames[0], shape: [], type: 'float32' }
    const dims = Array.isArray(input.shape) ? input.shape : []
    const side = Number(dims[dims.length - 1])
    if (!Number.isFinite(side) || side <= 0) {
      throw new DetectorError(`模型的输入形状无法解析：${JSON.stringify(dims)}`)
    }
    return {
      session,
      ort,
      inputName: input.name,
      inputType: input.type ?? 'float32',
      side,
      outputName: session.outputNames[0],
    }
  })()

  try {
    return await sessionPromise
  } catch (error) {
    // A failed load must not be cached: the usual cause is a model installed a minute later, and a
    // cached rejection would make the install look like it did nothing.
    sessionPromise = null
    throw error
  }
}

/**
 * Release the cached session.
 * @returns {void}
 */
export function disposeDetector() {
  sessionPromise = null
}

/**
 * Decode a half-precision float.
 * @param {number} h - the 16-bit pattern.
 * @returns {number} the value.
 */
export function halfToFloat(h) {
  const sign = (h & 0x8000) >> 15
  const exponent = (h & 0x7c00) >> 10
  const mantissa = h & 0x03ff
  if (exponent === 0) return (sign ? -1 : 1) * 2 ** -14 * (mantissa / 1024)
  if (exponent === 31) return mantissa ? NaN : sign ? -Infinity : Infinity
  return (sign ? -1 : 1) * 2 ** (exponent - 15) * (1 + mantissa / 1024)
}

/**
 * Encode a float as half precision.
 * @param {number} value - the value, expected in 0..1.
 * @returns {number} the 16-bit pattern.
 */
export function floatToHalf(value) {
  const buffer = new Float32Array(1)
  const view = new Int32Array(buffer.buffer)
  buffer[0] = value
  const bits = view[0]
  const sign = (bits >> 16) & 0x8000
  let exponent = ((bits >> 23) & 0xff) - 127 + 15
  const mantissa = bits & 0x7fffff
  if (((bits >> 23) & 0xff) === 255) return sign | 0x7c00
  if (exponent <= 0) return sign
  if (exponent >= 31) return sign | 0x7c00
  exponent = (exponent << 10) | (mantissa >> 13)
  return sign | exponent
}

/**
 * Letterbox geometry: where an image of `width × height` sits inside a square input.
 *
 * Padding is split as evenly as an odd remainder allows, with the extra pixel going to the right and
 * the bottom — the same choice the decoder undoes, so the two cannot disagree by the one pixel that
 * an odd difference produces.
 *
 * @param {number} width - the image's width.
 * @param {number} height - its height.
 * @param {number} side - the model's square input side.
 * @returns {{padX: number, padY: number, side: number}} the padding.
 */
export function letterbox(width, height, side) {
  return {
    padX: Math.max(0, Math.floor((side - width) / 2)),
    padY: Math.max(0, Math.floor((side - height) / 2)),
    side,
  }
}

/**
 * Build the model's CHW input tensor from RGB24 pixels, letterboxed and normalised.
 *
 * @param {Buffer|Uint8Array} pixels - RGB24 bytes, `width * height * 3` long.
 * @param {object} geometry - the geometry.
 * @param {number} geometry.width - the image width.
 * @param {number} geometry.height - the image height.
 * @param {number} geometry.side - the square input side.
 * @param {number} geometry.padX - horizontal padding.
 * @param {number} geometry.padY - vertical padding.
 * @param {'float32'|'float16'} [geometry.type] - the tensor's dtype.
 * @returns {Float32Array|Uint16Array} the tensor, in 0..1.
 */
export function buildInputTensor(pixels, geometry) {
  const { width, height, side, padX, padY, type = 'float32' } = geometry
  const plane = side * side
  const data = type === 'float16' ? new Uint16Array(3 * plane) : new Float32Array(3 * plane)
  const put = type === 'float16' ? floatToHalf : (value) => value
  for (let y = 0; y < height; y += 1) {
    const targetRow = (y + padY) * side
    for (let x = 0; x < width; x += 1) {
      const source = (y * width + x) * 3
      const target = targetRow + x + padX
      data[target] = put(pixels[source] / 255)
      data[plane + target] = put(pixels[source + 1] / 255)
      data[2 * plane + target] = put(pixels[source + 2] / 255)
    }
  }
  return data
}

/**
 * Intersection over union of two boxes.
 * @param {{x: number, y: number, width: number, height: number}} a - the first box.
 * @param {{x: number, y: number, width: number, height: number}} b - the second.
 * @returns {number} the ratio, 0 when they do not overlap.
 */
export function iou(a, b) {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  if (intersection <= 0) return 0
  const union = a.width * a.height + b.width * b.height - intersection
  return union <= 0 ? 0 : intersection / union
}

/**
 * Keep the best box of each class, dropping the ones it overlaps.
 * @param {object[]} candidates - detections, best first.
 * @param {number} threshold - IoU above which a lower-scoring box of the same class is dropped.
 * @param {number} [maxDetections] - stop after this many survivors.
 * @returns {object[]} the survivors.
 */
export function nonMaxSuppression(candidates, threshold, maxDetections = 50) {
  const kept = []
  for (const candidate of candidates) {
    let dropped = false
    for (const survivor of kept) {
      if (survivor.classId !== candidate.classId) continue
      if (iou(survivor.box, candidate.box) > threshold) {
        dropped = true
        break
      }
    }
    if (dropped) continue
    kept.push(candidate)
    if (kept.length >= maxDetections) break
  }
  return kept
}

/**
 * Decide which of the two trailing dimensions carries the channels.
 *
 * YOLO heads emit `4+nc` (v8) or `5+nc` (v5) values per box, so a real detector's channel axis holds
 * between 5 and about a thousand values while the row axis holds thousands. The axis inside that
 * range is the channel axis; deciding by "which is smaller" instead breaks on a tiny export, which is
 * exactly what a test fixture produces.
 *
 * @param {number[]} dims - the output tensor's dimensions.
 * @returns {{channelMajor: boolean, reason: string}} the layout and why.
 * @throws {DetectorError} when the shape is not a YOLO output.
 */
export function decideLayout(dims) {
  if (!Array.isArray(dims) || dims.length !== 3 || !dims.every((value) => Number.isFinite(value) && value > 0)) {
    throw new DetectorError(`不是 YOLO 的输出张量：dims=${JSON.stringify(dims)}`)
  }
  const [, first, second] = dims
  const plausible = (value) => value >= 5 && value <= 1024
  if (plausible(first) && !plausible(second)) return { channelMajor: true, reason: `dims[1]=${first} 在通道范围内` }
  if (plausible(second) && !plausible(first)) return { channelMajor: false, reason: `dims[2]=${second} 在通道范围内` }
  if (plausible(first) && plausible(second)) {
    return first < second
      ? { channelMajor: true, reason: '两个维度都在通道范围内，取较小的一个作为通道' }
      : { channelMajor: false, reason: '两个维度都在通道范围内，取较小的一个作为通道' }
  }
  throw new DetectorError(`输出张量的两个维度都不像通道数：dims=${JSON.stringify(dims)}`)
}

/**
 * Decode a YOLO output tensor into boxes in **image pixels**.
 *
 * Both layouts are accepted, so the export an operator happens to have does not decide whether this
 * works. The letterbox padding and the read scale are folded back in here, which is why a caller
 * never sees an input-space coordinate.
 *
 * @param {object} request - the decode.
 * @param {Float32Array|Uint16Array|number[]} request.data - the raw output.
 * @param {number[]} request.dims - its dimensions.
 * @param {string} [request.type] - its dtype.
 * @param {number} request.padX - the letterbox's horizontal padding, in input pixels.
 * @param {number} request.padY - its vertical padding.
 * @param {number} request.factor - image pixels per read pixel.
 * @param {number} request.imageWidth - the image's width.
 * @param {number} request.imageHeight - its height.
 * @param {number} [request.minScore] - drop detections below this. Default 0.3.
 * @param {number} [request.iou] - NMS IoU threshold. Default 0.45.
 * @param {number} [request.maxDetections] - keep at most this many. Default 50.
 * @param {string[]} [request.labels] - class names, defaulting to COCO when the tensor has 80.
 * @returns {{objects: object[], candidates: number, layout: string, classCount: number}} the detections.
 * @throws {DetectorError} when the tensor shape is not a YOLO output.
 */
export function decodeDetections(request) {
  const dims = Array.isArray(request.dims) ? request.dims.map(Number) : []
  if (dims.length < 2) throw new DetectorError(`不是 YOLO 的输出张量：dims=${JSON.stringify(dims)}`)
  const type = request.type ?? 'float32'
  const minScore = Number.isFinite(request.minScore) ? request.minScore : 0.3
  const iouThreshold = Number.isFinite(request.iou) ? request.iou : 0.45
  const maxDetections = Number.isFinite(request.maxDetections) ? request.maxDetections : 50
  const { data } = request

  const layout = decideLayout(dims)
  const channelMajor = layout.channelMajor
  const channels = channelMajor ? dims[1] : dims[2]
  const rows = channelMajor ? dims[2] : dims[1]
  const hasObjectness = !channelMajor || channels === 85 || channels === 6
  const classCount = hasObjectness ? channels - 5 : channels - 4
  if (classCount < 1) throw new DetectorError(`输出里没有类别维度：channels=${channels}`)
  const labels =
    Array.isArray(request.labels) && request.labels.length === classCount
      ? request.labels
      : classCount === COCO_CLASSES.length
        ? COCO_CLASSES
        : null

  const value = (row, channel) =>
    channelMajor ? elementAt(data, channel * rows + row, type) : elementAt(data, row * channels + channel, type)

  const candidates = []
  for (let row = 0; row < rows; row += 1) {
    let bestClass = -1
    let bestScore = 0
    const offset = hasObjectness ? 5 : 4
    for (let index = 0; index < classCount; index += 1) {
      const score = value(row, offset + index)
      if (score > bestScore) {
        bestScore = score
        bestClass = index
      }
    }
    const confidence = hasObjectness ? value(row, 4) * bestScore : bestScore
    if (confidence < minScore || bestClass < 0) continue
    const cx = value(row, 0)
    const cy = value(row, 1)
    const width = value(row, 2)
    const height = value(row, 3)
    const left = (cx - width / 2 - request.padX) * request.factor
    const top = (cy - height / 2 - request.padY) * request.factor
    candidates.push({
      classId: bestClass,
      label: labels === null ? `class_${bestClass}` : labels[bestClass],
      score: Number(confidence.toFixed(4)),
      box: clampBox(
        { x: left, y: top, width: width * request.factor, height: height * request.factor },
        request.imageWidth,
        request.imageHeight,
      ),
    })
  }

  candidates.sort((a, b) => b.score - a.score)
  const kept = nonMaxSuppression(candidates, iouThreshold, maxDetections)
  return {
    objects: kept.map((entry) => ({
      ...entry,
      labels_zh: CLASS_LABELS_ZH[entry.label] ?? null,
      center: {
        x: Math.round(entry.box.x + entry.box.width / 2),
        y: Math.round(entry.box.y + entry.box.height / 2),
      },
    })),
    candidates: candidates.length,
    layout: channelMajor ? 'channel-major' : 'row-major',
    layoutReason: layout.reason,
    classCount,
  }
}

/**
 * Read one element of a model output, whichever dtype it is.
 * @param {Float32Array|Uint16Array|number[]} data - the raw output.
 * @param {number} index - the element index.
 * @param {string} type - the tensor's dtype.
 * @returns {number} the value.
 */
function elementAt(data, index, type) {
  const raw = data[index]
  if (type !== 'float16') return Number(raw)
  return halfToFloat(raw)
}

/**
 * Clip a box to the frame and round it, so every reported box is inside the picture it came from.
 * @param {{x: number, y: number, width: number, height: number}} box - the raw box.
 * @param {number} frameWidth - the frame's width.
 * @param {number} frameHeight - the frame's height.
 * @returns {{x: number, y: number, width: number, height: number}} integers inside the frame.
 */
function clampBox(box, frameWidth, frameHeight) {
  const left = Math.max(0, Math.min(box.x, frameWidth))
  const top = Math.max(0, Math.min(box.y, frameHeight))
  const right = Math.max(left, Math.min(box.x + box.width, frameWidth))
  const bottom = Math.max(top, Math.min(box.y + box.height, frameHeight))
  return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) }
}

/**
 * Detect objects in an image already decoded in memory.
 *
 * The image is scaled down to the model's input side and letterboxed, so the whole picture is looked
 * at rather than a crop of it, and the boxes that come back are in the original image's pixels.
 *
 * @param {object} request - the request.
 * @param {{width: number, height: number, data: Buffer}} request.image - an RGBA image.
 * @param {object} [request.config] - normalized plugin config.
 * @param {number} [request.minScore] - confidence floor. Defaults to the config's, then 0.3.
 * @param {number} [request.iou] - NMS threshold.
 * @param {number} [request.maxDetections] - keep at most this many.
 * @returns {Promise<object>} `{ objects, candidates, layout, classCount, model, readSize, inferenceMs, elapsedMs }`.
 * @throws {DetectorError} when the model or runtime is unavailable, or the output cannot be read.
 */
export async function detectImage(request) {
  const image = request.image
  if (!image || !(image.width > 0) || !(image.height > 0)) {
    throw new DetectorError('detectImage 需要一张已解码的 RGBA 图像（{width, height, data}）。')
  }
  const loaded = await loadDetector(request.config ?? {})
  const side = Number.isFinite(request.maxSide) ? Math.round(request.maxSide) : loaded.side
  const started = Date.now()

  // The whole image, scaled to fit the square. That is what a letterbox does, done in one resample
  // instead of a resample plus a copy into a padded canvas.
  const scale = Math.min(side / image.width, side / image.height)
  const readWidth = Math.max(1, Math.min(side, Math.round(image.width * scale)))
  const readHeight = Math.max(1, Math.min(side, Math.round(image.height * scale)))
  const scaled = resize(image, readWidth, readHeight)
  const pixels = toRgb24(scaled)
  const geometry = letterbox(readWidth, readHeight, side)
  const tensor = buildInputTensor(pixels, {
    ...geometry,
    width: readWidth,
    height: readHeight,
    type: loaded.inputType,
  })
  const feeds = {
    [loaded.inputName]: new loaded.ort.Tensor(loaded.inputType ?? 'float32', tensor, [1, 3, side, side]),
  }

  const inferenceStarted = Date.now()
  const output = await loaded.session.run(feeds)
  const inferenceMs = Date.now() - inferenceStarted
  const result = output[loaded.outputName]
  const decoded = decodeDetections({
    data: result.data,
    dims: result.dims,
    type: result.type,
    padX: geometry.padX,
    padY: geometry.padY,
    factor: image.width / readWidth,
    imageWidth: image.width,
    imageHeight: image.height,
    minScore: Number.isFinite(request.minScore) ? request.minScore : request.config?.detector?.minScore,
    iou: Number.isFinite(request.iou) ? request.iou : request.config?.detector?.iou,
    maxDetections: request.maxDetections,
  })

  return {
    good: true,
    objects: decoded.objects,
    candidates: decoded.candidates,
    layout: decoded.layout,
    classCount: decoded.classCount,
    model: {
      name: DETECTOR_MODEL.name,
      path: resolveDetectorModel(request.config ?? {}).path,
      license: DETECTOR_MODEL.license,
      classes: DETECTOR_MODEL.classes,
    },
    image: { width: image.width, height: image.height },
    readSize: { width: readWidth, height: readHeight },
    modelSize: side,
    inferenceMs,
    elapsedMs: Date.now() - started,
  }
}
