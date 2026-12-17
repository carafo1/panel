/**
 * PNG → PDF image, without a library.
 *
 * The invoice PDF (lib/pdf) is written by hand; to put the brand logo on it
 * the PNG is decoded (zlib + PNG row filters), scaled down to a print-sized
 * width and split into an RGB image and an alpha mask (/SMask), each
 * re-compressed with zlib. Only what the brand artwork needs is supported:
 * 8-bit, non-interlaced RGBA or RGB. Anything else returns null and the
 * invoice is drawn without a logo.
 *
 * The logo is read once per process and cached (loadInvoiceLogo).
 */
import { existsSync, readFileSync } from 'fs'
import path from 'path'
import { deflateSync, inflateSync } from 'zlib'

export interface PdfImage {
  width: number
  height: number
  /** zlib-compressed RGB bytes, 3 per pixel. */
  rgb: Buffer
  /** zlib-compressed alpha bytes, 1 per pixel; null when fully opaque. */
  alpha: Buffer | null
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Decode an 8-bit RGBA/RGB PNG to raw RGBA, or null if unsupported. */
export function decodePng(buf: Buffer): { width: number; height: number; rgba: Uint8Array } | null {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  let off = 8
  let width = 0
  let height = 0
  let channels = 0
  const idat: Buffer[] = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('latin1', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const bitDepth = data[8]
      const colorType = data[9]
      const interlace = data[12]
      if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) return null
      channels = colorType === 6 ? 4 : 3
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (!width || !height || !channels || !idat.length) return null

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < (stride + 1) * height) return null
  const out = new Uint8Array(width * height * 4)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1)
    const filter = raw[base]
    for (let i = 0; i < stride; i++) {
      const x = raw[base + 1 + i]
      const a = i >= channels ? cur[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      cur[i] =
        filter === 0 ? x
        : filter === 1 ? x + a
        : filter === 2 ? x + b
        : filter === 3 ? x + ((a + b) >> 1)
        : filter === 4 ? x + paeth(a, b, c)
        : x
    }
    for (let px = 0; px < width; px++) {
      const o = (y * width + px) * 4
      out[o] = cur[px * channels]
      out[o + 1] = cur[px * channels + 1]
      out[o + 2] = cur[px * channels + 2]
      out[o + 3] = channels === 4 ? cur[px * channels + 3] : 255
    }
    prev.set(cur)
  }
  return { width, height, rgba: out }
}

/**
 * Box-filter downscale to `targetWidth`. Colour is averaged weighted by alpha
 * so transparent pixels do not darken the artwork's edges.
 */
export function downscaleRgba(
  img: { width: number; height: number; rgba: Uint8Array },
  targetWidth: number
): { width: number; height: number; rgba: Uint8Array } {
  if (img.width <= targetWidth) return img
  const scale = img.width / targetWidth
  const w = targetWidth
  const h = Math.max(1, Math.round(img.height / scale))
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * scale)
    const y1 = Math.min(img.height, Math.max(y0 + 1, Math.floor((y + 1) * scale)))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * scale)
      const x1 = Math.min(img.width, Math.max(x0 + 1, Math.floor((x + 1) * scale)))
      let r = 0, g = 0, b = 0, a = 0, n = 0
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const o = (sy * img.width + sx) * 4
          const al = img.rgba[o + 3]
          r += img.rgba[o] * al
          g += img.rgba[o + 1] * al
          b += img.rgba[o + 2] * al
          a += al
          n++
        }
      }
      const o = (y * w + x) * 4
      out[o] = a ? Math.round(r / a) : 255
      out[o + 1] = a ? Math.round(g / a) : 255
      out[o + 2] = a ? Math.round(b / a) : 255
      out[o + 3] = Math.round(a / n)
    }
  }
  return { width: w, height: h, rgba: out }
}

/** PNG bytes → a PDF image at most `maxWidth` pixels wide, or null. */
export function pngToPdfImage(png: Buffer, maxWidth = 600): PdfImage | null {
  const decoded = decodePng(png)
  if (!decoded) return null
  const img = downscaleRgba(decoded, maxWidth)
  const n = img.width * img.height
  const rgb = Buffer.alloc(n * 3)
  const alpha = Buffer.alloc(n)
  let opaque = true
  for (let i = 0; i < n; i++) {
    rgb[i * 3] = img.rgba[i * 4]
    rgb[i * 3 + 1] = img.rgba[i * 4 + 1]
    rgb[i * 3 + 2] = img.rgba[i * 4 + 2]
    alpha[i] = img.rgba[i * 4 + 3]
    if (alpha[i] !== 255) opaque = false
  }
  return {
    width: img.width,
    height: img.height,
    rgb: deflateSync(rgb),
    alpha: opaque ? null : deflateSync(alpha),
  }
}

let logoCache: PdfImage | null | undefined

/**
 * The brand wordmark (public/apsamo-logo.png) for invoices, decoded once.
 * Looked up next to the running app and in the source tree; null if missing,
 * in which case the invoice shows the company name instead.
 */
export function loadInvoiceLogo(): PdfImage | null {
  if (logoCache !== undefined) return logoCache
  const candidates = [
    path.join(process.cwd(), 'public', 'apsamo-logo.png'),
    path.join(process.cwd(), '..', '..', 'public', 'apsamo-logo.png'), // .next/standalone
  ]
  logoCache = null
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      logoCache = pngToPdfImage(readFileSync(file))
      if (logoCache) break
    } catch (err) {
      console.error('[invoice-logo] could not read', file, err)
    }
  }
  return logoCache
}
