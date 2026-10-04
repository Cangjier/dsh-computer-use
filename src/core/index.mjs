/**
 * Public surface of the deterministic core.
 *
 * The core knows nothing about DSH: it takes plain arguments, returns plain objects, and can be
 * exercised by `node --test` or driven from a script without a harness in the loop. Everything the
 * `computer_*` tools do goes through here, so the tool layer stays a description of *when* to act
 * rather than *how* the operating system is touched.
 *
 * @module computer-use/core
 */
export * from './automation.mjs'
export {
  AUTO_TARGET_LONG_SIDE,
  DEFAULT_LANGUAGE,
  DEFAULT_TIMEOUT_MS,
  OcrError,
  findLines,
  imageSize,
  normaliseText,
  parseRegion,
  recogniseImage,
  recogniseViaWinRT,
  resolveScale,
} from './ocr.mjs'
