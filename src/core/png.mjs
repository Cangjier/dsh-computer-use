/**
 * Reading and writing PNG, with no dependency outside Node itself.
 *
 * The plugin captures screenshots as PNG through .NET, and the things that make those captures
 * useful — measuring exactly where the pointer was drawn, finding the rectangles a screen is made
 * of, feeding pixels to a detector — all need the bytes, not a path. Pulling in a decoder library
 * would put the first runtime dependency into a plugin that has so far needed none, and the family
 * cannot share one anyway: the shared ONNX runtime belongs to another plugin and knows nothing about
 * PNG.
 *
 * So this module is deliberately small and honest about its limits. It reads what Windows writes
 * (`System.Drawing.Bitmap.Save` emits 8-bit truecolour, filter type 2, one IDAT) and it reads the
 * other common shapes too, because a caller may well hand over a file from somewhere else. What it
 * will not do is guess: an interlaced file, a bit depth it cannot unpack, or a CRC that does not
 * match is an error naming the file, never a half-decoded picture that produces plausible
 * coordinates from nonsense pixels.
 *
 * Everything here is pure over bytes and returns new buffers. No global state, no caching, and
 * nothing that depends on the machine — which is what makes it testable, and what makes a captured
 * frame reproducible.
 *
 * @module computer-use/core/png
 */
import { deflateSync, inflateSync } from 'node:zlib'
import { readFileSync, writeFileSync } from 'node:fs'

/** The eight bytes every PNG starts with. */
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Raised when bytes are not a PNG this module can read, with the reason attached. */
export class PngError extends Error {
  /**
   * @param {string} message - what is wrong with the bytes.
   */
  constructor(message) {
    super(message)
    this.name = 'PngError'
  }
}

/**
 * An image held in memory as straight 8-bit RGBA.
 *
 * Every reader here normalises into this one shape, whatever the file's own colour type was, so a
 * consumer never has to ask "what layout is this?". `width * height * 4` bytes, row-major, top row
 * first, no padding between rows.
 *
 * @typedef {object} RgbaImage
 * @property {number} width - pixels across.
 * @property {number} height - pixels down.
 * @property {Buffer} data - `width * height * 4` bytes of RGBA.
 * @property {number} bitDepth - the file's bit depth, before normalisation.
 * @property {number} colorType - the file's colour type, before normalisation.
 * @property {boolean} [palette] - true when the file was palette-based.
 */

/**
 * Read a PNG from disk.
 * @param {string} path - the file.
 * @returns {RgbaImage} the decoded image.
 * @throws {PngError} when the file cannot be read or decoded.
 */
export function readPngFile(path) {
  let bytes
  try {
    bytes = readFileSync(path)
  } catch (error) {
    throw new PngError(`读不到 PNG：${path}（${error instanceof Error ? error.message : String(error)}）`)
  }
  const image = decodePng(bytes)
  return { ...image, path }
}

/**
 * Decode PNG bytes into RGBA.
 *
 * @param {Buffer|Uint8Array} bytes - the whole file.
 * @returns {RgbaImage} the decoded image.
 * @throws {PngError} on a malformed, truncated, interlaced, or unsupported file.
 */
export function decodePng(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PngError('不是 PNG：文件头不匹配。')
  }

  let offset = PNG_SIGNATURE.length
  let header = null
  let palette = null
  let transparency = null
  const idat = []
  let sawEnd = false

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    const start = offset + 8
    const end = start + length
    if (end + 4 > buffer.length) {
      throw new PngError(`PNG 在 ${type} 块处被截断：声明 ${length} 字节，文件里不够。`)
    }
    const body = buffer.subarray(start, end)
    const declared = buffer.readUInt32BE(end)
    const actual = crc32(buffer.subarray(offset + 4, end))
    if (declared !== actual) {
      throw new PngError(
        `PNG 的 ${type} 块 CRC 不符（文件里 ${declared}，算得 ${actual}）：文件已损坏，拒绝按坏数据继续。`,
      )
    }

    switch (type) {
      case 'IHDR':
        if (length < 13) throw new PngError('IHDR 块太短。')
        header = {
          width: body.readUInt32BE(0),
          height: body.readUInt32BE(4),
          bitDepth: body[8],
          colorType: body[9],
          compression: body[10],
          filter: body[11],
          interlace: body[12],
        }
        break
      case 'PLTE':
        palette = Buffer.from(body)
        break
      case 'tRNS':
        transparency = Buffer.from(body)
        break
      case 'IDAT':
        idat.push(Buffer.from(body))
        break
      case 'IEND':
        sawEnd = true
        break
      default:
        break
    }

    offset = end + 4
    if (sawEnd) break
  }

  if (header === null) throw new PngError('PNG 里没有 IHDR 块。')
  if (!sawEnd) throw new PngError('PNG 没有 IEND 块：文件不完整。')
  if (idat.length === 0) throw new PngError('PNG 里没有 IDAT 块，没有像素可读。')
  if (header.interlace !== 0) {
    throw new PngError('这是隔行扫描（Adam7）的 PNG：本模块不读它，请先转成非隔行。')
  }
  if (header.compression !== 0 || header.filter !== 0) {
    throw new PngError(`PNG 使用了未知的压缩/过滤方法（${header.compression}/${header.filter}）。`)
  }
  if (header.width <= 0 || header.height <= 0) throw new PngError(`PNG 尺寸无效：${header.width}x${header.height}`)

  let raw
  try {
    raw = inflateSync(Buffer.concat(idat))
  } catch (error) {
    throw new PngError(`PNG 的像素数据无法解压：${error instanceof Error ? error.message : String(error)}`)
  }

  const channels = channelsFor(header.colorType)
  const rowBytes = Math.ceil((header.width * channels * header.bitDepth) / 8)
  const expected = (rowBytes + 1) * header.height
  if (raw.length < expected) {
    throw new PngError(
      `PNG 的像素数据不完整：需要 ${expected} 字节（${header.width}x${header.height}, ${header.bitDepth}bit, 颜色类型 ${header.colorType}），只有 ${raw.length}。`,
    )
  }

  const unfiltered = unfilter(raw, header.height, rowBytes, channels, header.bitDepth)
  const data = toRgba({ header, unfiltered, rowBytes, channels, palette, transparency })

  return {
    width: header.width,
    height: header.height,
    data,
    bitDepth: header.bitDepth,
    colorType: header.colorType,
    palette: palette !== null,
  }
}

/**
 * The number of samples per pixel for a PNG colour type.
 * @param {number} colorType - the file's colour type.
 * @returns {number} channels per pixel.
 * @throws {PngError} for a colour type PNG does not define.
 */
function channelsFor(colorType) {
  switch (colorType) {
    case 0:
      return 1 // greyscale
    case 2:
      return 3 // truecolour
    case 3:
      return 1 // palette index
    case 4:
      return 2 // greyscale + alpha
    case 6:
      return 4 // truecolour + alpha
    default:
      throw new PngError(`未知的 PNG 颜色类型：${colorType}`)
  }
}

/**
 * Undo the per-row filters, in place over a copy of the data.
 *
 * PNG filters are why a decoder cannot be skipped: each row is stored as a difference from the row
 * above or from its own previous pixel, and reading the bytes without undoing that yields an image
 * that looks like noise while still being the right size — the worst kind of wrong, because every
 * downstream measurement would be plausible.
 *
 * @param {Buffer} raw - the inflated data, filter byte first on every row.
 * @param {number} height - rows.
 * @param {number} rowBytes - bytes per row, filters excluded.
 * @param {number} channels - channels per pixel, which with the bit depth decides the filter step.
 * @param {number} bitDepth - the file's bit depth.
 * @returns {Buffer} the unfiltered rows, still packed.
 * @throws {PngError} on an unknown filter type.
 */
function unfilter(raw, height, rowBytes, channels, bitDepth) {
  const out = Buffer.alloc(rowBytes * height)
  // The filter step is one whole PIXEL, not one sample: with the bit depth alone every 8-bit image
  // would get a step of 1, and Sub / Average / Paeth rows would decode as noise of exactly the right
  // size. It stayed hidden because the plugin's own captures come from System.Drawing, which writes
  // filter type 2 — the one filter that never consults the step. PNGs from anywhere else do use the
  // other four, and they are what a hand-made template is.
  const bytesPerPixel = Math.max(1, Math.ceil((channels * bitDepth) / 8))
  let previous = Buffer.alloc(rowBytes)
  let cursor = 0

  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor]
    cursor += 1
    const row = out.subarray(y * rowBytes, (y + 1) * rowBytes)
    raw.copy(row, 0, cursor, cursor + rowBytes)
    cursor += rowBytes

    switch (filter) {
      case 0:
        break
      case 1:
        for (let index = bytesPerPixel; index < rowBytes; index += 1) {
          row[index] = (row[index] + row[index - bytesPerPixel]) & 0xff
        }
        break
      case 2:
        for (let index = 0; index < rowBytes; index += 1) {
          row[index] = (row[index] + previous[index]) & 0xff
        }
        break
      case 3:
        for (let index = 0; index < rowBytes; index += 1) {
          const left = index >= bytesPerPixel ? row[index - bytesPerPixel] : 0
          row[index] = (row[index] + ((left + previous[index]) >> 1)) & 0xff
        }
        break
      case 4:
        for (let index = 0; index < rowBytes; index += 1) {
          const a = index >= bytesPerPixel ? row[index - bytesPerPixel] : 0
          const b = previous[index]
          const c = index >= bytesPerPixel ? previous[index - bytesPerPixel] : 0
          row[index] = (row[index] + paeth(a, b, c)) & 0xff
        }
        break
      default:
        throw new PngError(`未知的 PNG 行过滤器类型 ${filter}（第 ${y + 1} 行）。`)
    }
    previous = row
  }
  return out
}

/**
 * The PNG Paeth predictor.
 * @param {number} a - the pixel to the left.
 * @param {number} b - the pixel above.
 * @param {number} c - the pixel above-left.
 * @returns {number} the predicted value.
 */
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

/**
 * Expand unfiltered samples into RGBA.
 * @param {object} request - the decode state.
 * @returns {Buffer} `width * height * 4` bytes.
 * @throws {PngError} on a bit depth or palette the module cannot expand.
 */
function toRgba({ header, unfiltered, rowBytes, channels, palette, transparency }) {
  const { width, height, bitDepth, colorType } = header
  const out = Buffer.alloc(width * height * 4)
  const sample = bitDepth === 16 ? readSample16 : readSample8
  const step = bitDepth === 16 ? 2 : 1
  const scale = bitDepth === 16 ? 1 / 257 : 1

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes
    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4

      if (colorType === 3) {
        if (palette === null) throw new PngError('这是索引色 PNG，但没有 PLTE 调色板。')
        const index = bitDepth === 8 ? unfiltered[rowStart + x] : unpackIndex(unfiltered, rowStart, x, bitDepth)
        const entry = index * 3
        if (entry + 2 >= palette.length) {
          throw new PngError(`索引色越界：像素 (${x},${y}) 的索引 ${index} 超出调色板的 ${palette.length / 3} 项。`)
        }
        out[target] = palette[entry]
        out[target + 1] = palette[entry + 1]
        out[target + 2] = palette[entry + 2]
        out[target + 3] = transparency !== null && index < transparency.length ? transparency[index] : 255
        continue
      }

      const base = rowStart + x * channels * step
      switch (colorType) {
        case 0: {
          const grey = Math.round((bitDepth < 8 ? expandLowBit(unfiltered, rowStart, x, bitDepth) : sample(unfiltered, base)) * scale)
          out[target] = grey
          out[target + 1] = grey
          out[target + 2] = grey
          out[target + 3] = 255
          break
        }
        case 4: {
          const grey = Math.round(sample(unfiltered, base) * scale)
          out[target] = grey
          out[target + 1] = grey
          out[target + 2] = grey
          out[target + 3] = Math.round(sample(unfiltered, base + step) * scale)
          break
        }
        case 2:
          out[target] = Math.round(sample(unfiltered, base) * scale)
          out[target + 1] = Math.round(sample(unfiltered, base + step) * scale)
          out[target + 2] = Math.round(sample(unfiltered, base + 2 * step) * scale)
          out[target + 3] = 255
          break
        case 6:
          out[target] = Math.round(sample(unfiltered, base) * scale)
          out[target + 1] = Math.round(sample(unfiltered, base + step) * scale)
          out[target + 2] = Math.round(sample(unfiltered, base + 2 * step) * scale)
          out[target + 3] = Math.round(sample(unfiltered, base + 3 * step) * scale)
          break
        default:
          throw new PngError(`无法展开的颜色类型：${colorType}`)
      }
    }
  }
  return out
}

/**
 * Read one 8-bit sample.
 * @param {Buffer} data - the row data.
 * @param {number} index - the byte offset.
 * @returns {number} the sample.
 */
function readSample8(data, index) {
  return data[index]
}

/**
 * Read one 16-bit sample, high byte first.
 * @param {Buffer} data - the row data.
 * @param {number} index - the byte offset.
 * @returns {number} the sample.
 */
function readSample16(data, index) {
  return data.readUInt16BE(index)
}

/**
 * Extract one sub-byte index from a packed row.
 * @param {Buffer} row - the packed row data.
 * @param {number} rowStart - the row's byte offset.
 * @param {number} x - the pixel index within the row.
 * @param {number} bitDepth - 1, 2, or 4.
 * @returns {number} the index.
 */
function unpackIndex(row, rowStart, x, bitDepth) {
  const perByte = 8 / bitDepth
  const byte = row[rowStart + Math.floor(x / perByte)]
  const shift = 8 - bitDepth * ((x % perByte) + 1)
  return (byte >> shift) & ((1 << bitDepth) - 1)
}

/**
 * Expand a low-bit-depth greyscale sample to 0..255, as PNG specifies.
 * @param {Buffer} row - the packed row data.
 * @param {number} rowStart - the row's byte offset.
 * @param {number} x - the pixel index within the row.
 * @param {number} bitDepth - 1, 2, or 4.
 * @returns {number} the expanded sample.
 */
function expandLowBit(row, rowStart, x, bitDepth) {
  const value = unpackIndex(row, rowStart, x, bitDepth)
  const max = (1 << bitDepth) - 1
  return Math.round((value * 255) / max)
}

/**
 * Encode an RGBA image as PNG bytes.
 *
 * Used for the evidence a caller may want to keep — a difference image showing where the pointer was
 * found, a region map with boxes drawn on it. Written with a filter type of 0 and one IDAT, which is
 * exactly what this module reads back, so a test can round-trip an image and prove both halves agree.
 *
 * @param {RgbaImage} image - the image.
 * @returns {Buffer} the file bytes.
 * @throws {PngError} when the image is not a well-formed RGBA buffer.
 */
export function encodePng(image) {
  const width = Math.round(Number(image?.width))
  const height = Math.round(Number(image?.height))
  const data = image?.data
  if (!(width > 0) || !(height > 0)) throw new PngError(`PNG 尺寸无效：${image?.width}x${image?.height}`)
  if (!Buffer.isBuffer(data) || data.length < width * height * 4) {
    throw new PngError(`RGBA 数据不足：需要 ${width * height * 4} 字节，收到 ${data?.length ?? 0}。`)
  }

  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }

  const chunks = [PNG_SIGNATURE]
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  chunks.push(chunk('IHDR', ihdr))
  chunks.push(chunk('IDAT', deflateSync(raw, { level: 6 })))
  chunks.push(chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(chunks)
}

/**
 * Write an RGBA image to disk as PNG.
 * @param {string} path - the destination.
 * @param {RgbaImage} image - the image.
 * @returns {string} the path written.
 */
export function writePngFile(path, image) {
  writeFileSync(path, encodePng(image))
  return path
}

/**
 * Build a PNG chunk: length, type, body, CRC.
 * @param {string} type - the four-character chunk type.
 * @param {Buffer} body - the chunk body.
 * @returns {Buffer} the chunk.
 */
function chunk(type, body) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length, 0)
  const typeBytes = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, body])), 0)
  return Buffer.concat([length, typeBytes, body, crc])
}

/** The CRC-32 table, built once. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value
  }
  return table
})()

/**
 * The CRC-32 PNG stores on every chunk.
 * @param {Buffer} bytes - the bytes to checksum.
 * @returns {number} the unsigned checksum.
 */
export function crc32(bytes) {
  let crc = -1
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ -1) >>> 0
}

/**
 * A blank RGBA image.
 * @param {number} width - pixels across.
 * @param {number} height - pixels down.
 * @param {[number, number, number, number]} [fill] - the colour to fill with. Default opaque black.
 * @returns {RgbaImage} the image.
 */
export function createImage(width, height, fill = [0, 0, 0, 255]) {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  const data = Buffer.alloc(w * h * 4)
  for (let index = 0; index < w * h; index += 1) {
    data[index * 4] = fill[0]
    data[index * 4 + 1] = fill[1]
    data[index * 4 + 2] = fill[2]
    data[index * 4 + 3] = fill[3]
  }
  return { width: w, height: h, data, bitDepth: 8, colorType: 6 }
}

/**
 * Read one pixel as `[r, g, b, a]`.
 * @param {RgbaImage} image - the image.
 * @param {number} x - column.
 * @param {number} y - row.
 * @returns {number[]} the pixel, or zeros when out of bounds.
 */
export function getPixel(image, x, y) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return [0, 0, 0, 0]
  const index = (y * image.width + x) * 4
  return [image.data[index], image.data[index + 1], image.data[index + 2], image.data[index + 3]]
}

/**
 * Write one pixel.
 * @param {RgbaImage} image - the image, modified in place.
 * @param {number} x - column.
 * @param {number} y - row.
 * @param {number[]} rgba - the colour.
 * @returns {void}
 */
export function setPixel(image, x, y, rgba) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return
  const index = (y * image.width + x) * 4
  image.data[index] = rgba[0] & 0xff
  image.data[index + 1] = rgba[1] & 0xff
  image.data[index + 2] = rgba[2] & 0xff
  image.data[index + 3] = (rgba[3] ?? 255) & 0xff
}

/**
 * Clip a rectangle to an image, the way {@link crop} does.
 *
 * Exported because a caller that crops an image and then maps the result's coordinates back needs
 * the SAME numbers the crop used: a box that was clipped twice, differently, moves every box in the
 * answer by the difference. Pure, and negative origins are clamped rather than refused — a crop
 * cannot start before the image, and a region that hangs off the edge is a region, not an error.
 *
 * @param {{x: number, y: number, width: number, height: number}} box - the region.
 * @param {{width: number, height: number}} size - the image it is clipped to.
 * @returns {{x: number, y: number, width: number, height: number}} the clipped rectangle.
 */
export function clampRegion(box, size) {
  const x = Math.max(0, Math.min(Math.round(box.x), size.width - 1))
  const y = Math.max(0, Math.min(Math.round(box.y), size.height - 1))
  const width = Math.max(1, Math.min(Math.round(box.width), size.width - x))
  const height = Math.max(1, Math.min(Math.round(box.height), size.height - y))
  return { x, y, width, height }
}

/**
 * Extract a rectangle as its own image.
 * @param {RgbaImage} image - the source.
 * @param {{x: number, y: number, width: number, height: number}} box - the region, clipped to the image.
 * @returns {RgbaImage} the copy.
 */
export function crop(image, box) {
  const { x, y, width, height } = clampRegion(box, image)
  const out = createImage(width, height)
  for (let row = 0; row < height; row += 1) {
    image.data.copy(out.data, row * width * 4, ((y + row) * image.width + x) * 4, ((y + row) * image.width + x + width) * 4)
  }
  return out
}

/**
 * Pack an image as RGB24, the layout the detector's tensor builder expects.
 * @param {RgbaImage} image - the image.
 * @returns {Buffer} `width * height * 3` bytes.
 */
export function toRgb24(image) {
  const out = Buffer.alloc(image.width * image.height * 3)
  for (let index = 0; index < image.width * image.height; index += 1) {
    out[index * 3] = image.data[index * 4]
    out[index * 3 + 1] = image.data[index * 4 + 1]
    out[index * 3 + 2] = image.data[index * 4 + 2]
  }
  return out
}

/**
 * Resample an image to a new size, by box averaging when shrinking and nearest when growing.
 *
 * Captures of a 4K screen are 8 megapixels; the model wants 640 and OCR wants roughly 1000. Reading
 * a smaller copy is also how a caller makes small text legible after an upscale, so both directions
 * are needed. Averaging rather than point-sampling on the way down matters: a single sampled pixel of
 * anti-aliased text is a coin flip, while the mean of the block it came from is the same picture the
 * eye sees.
 *
 * @param {RgbaImage} image - the source.
 * @param {number} width - the target width.
 * @param {number} height - the target height.
 * @returns {RgbaImage} the resampled image.
 * @throws {PngError} when the target size is not positive.
 */
export function resize(image, width, height) {
  const w = Math.round(Number(width))
  const h = Math.round(Number(height))
  if (!(w > 0) || !(h > 0)) throw new PngError(`缩放目标尺寸无效：${width}x${height}`)
  if (w === image.width && h === image.height) return { ...image, data: Buffer.from(image.data) }

  const out = createImage(w, h)
  const scaleX = image.width / w
  const scaleY = image.height / h
  const shrinking = scaleX > 1 || scaleY > 1

  for (let y = 0; y < h; y += 1) {
    const sourceTop = Math.floor(y * scaleY)
    const sourceBottom = shrinking ? Math.max(sourceTop + 1, Math.floor((y + 1) * scaleY)) : sourceTop + 1
    for (let x = 0; x < w; x += 1) {
      const sourceLeft = Math.floor(x * scaleX)
      const sourceRight = shrinking ? Math.max(sourceLeft + 1, Math.floor((x + 1) * scaleX)) : sourceLeft + 1
      const target = (y * w + x) * 4
      if (!shrinking) {
        const source = (sourceTop * image.width + sourceLeft) * 4
        out.data[target] = image.data[source]
        out.data[target + 1] = image.data[source + 1]
        out.data[target + 2] = image.data[source + 2]
        out.data[target + 3] = image.data[source + 3]
        continue
      }
      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0
      let count = 0
      for (let sy = sourceTop; sy < Math.min(sourceBottom, image.height); sy += 1) {
        for (let sx = sourceLeft; sx < Math.min(sourceRight, image.width); sx += 1) {
          const source = (sy * image.width + sx) * 4
          sumR += image.data[source]
          sumG += image.data[source + 1]
          sumB += image.data[source + 2]
          sumA += image.data[source + 3]
          count += 1
        }
      }
      const divisor = count > 0 ? count : 1
      out.data[target] = Math.round(sumR / divisor)
      out.data[target + 1] = Math.round(sumG / divisor)
      out.data[target + 2] = Math.round(sumB / divisor)
      out.data[target + 3] = Math.round(sumA / divisor)
    }
  }
  return out
}

/**
 * Per-pixel absolute difference of two images, as a greyscale amount.
 *
 * This is how the pointer's position in a screenshot is measured rather than assumed: the same
 * capture is taken with and without the cursor drawn into it, and the pixels that changed are the
 * cursor. Nothing about that inference needs a template of the arrow, which is why it works with any
 * scheme, any DPI, and any size.
 *
 * @param {RgbaImage} a - the first image.
 * @param {RgbaImage} b - the second image.
 * @returns {{width: number, height: number, values: Uint8Array, max: number, mean: number, changed: number, total: number}} the difference field.
 * @throws {PngError} when the sizes disagree.
 */
export function difference(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new PngError(`两张图尺寸不同，无法比较：${a.width}x${a.height} 与 ${b.width}x${b.height}`)
  }
  const total = a.width * a.height
  const values = new Uint8Array(total)
  let sum = 0
  let max = 0
  let changed = 0
  for (let index = 0; index < total; index += 1) {
    const offset = index * 4
    const delta =
      (Math.abs(a.data[offset] - b.data[offset]) +
        Math.abs(a.data[offset + 1] - b.data[offset + 1]) +
        Math.abs(a.data[offset + 2] - b.data[offset + 2])) /
      3
    const value = Math.min(255, Math.round(delta))
    values[index] = value
    sum += value
    if (value > max) max = value
    if (value >= 16) changed += 1
  }
  return { width: a.width, height: a.height, values, max, mean: sum / total, changed, total }
}

/**
 * The bounding box of everything in a difference field above a threshold.
 *
 * The threshold is deliberately low (16 of 255) because the pointer is drawn with anti-aliasing: its
 * faint edge pixels are still evidence of where it is, and dropping them would bias the box toward
 * the cursor's solid interior — a bias that varies with the background and would therefore show up as
 * a different scale on a different screen.
 *
 * @param {{width: number, height: number, values: Uint8Array|number[]}} field - a difference field.
 * @param {number} [threshold] - the smallest change that counts.
 * @returns {{x: number, y: number, width: number, height: number, pixels: number, total: number, weight: number}|null} the box, or null when nothing changed.
 */
export function changedBounds(field, threshold = 16) {
  const { width, height, values } = field
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let pixels = 0
  let weight = 0
  let total = 0

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = values[y * width + x]
      if (value <= 0) continue
      total += value
      if (value < threshold) continue
      pixels += 1
      weight += value
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  if (pixels === 0) return null
  return {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    pixels,
    total,
    weight,
  }
}

/**
 * The intensity-weighted centroid of a difference field, inside a box.
 *
 * A bounding box's centre is the centre of the sprite, not the point the sprite is drawn from: the
 * pointer's hotspot is its top-left tip. Weighting by how much each pixel changed gives the same
 * point for the same pointer regardless of what is behind it, because the weighting is over the same
 * sprite every time — which is what makes a two-probe scale measurement come out exact.
 *
 * @param {{width: number, values: Uint8Array|number[]}} field - the difference field.
 * @param {{x: number, y: number, width: number, height: number}} box - the region to weight over.
 * @returns {{x: number, y: number, weight: number}} the centroid in image pixels.
 */
export function centroid(field, box) {
  const { width, values } = field
  let sumX = 0
  let sumY = 0
  let weight = 0
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let x = box.x; x < box.x + box.width; x += 1) {
      const value = values[y * width + x]
      if (value <= 0) continue
      sumX += x * value
      sumY += y * value
      weight += value
    }
  }
  if (weight === 0) return { x: box.x + box.width / 2, y: box.y + box.height / 2, weight: 0 }
  return { x: round2(sumX / weight), y: round2(sumY / weight), weight }
}

/**
 * Round to two decimals.
 * @param {number} value - the number.
 * @returns {number} the rounded value.
 */
function round2(value) {
  return Math.round(value * 100) / 100
}
