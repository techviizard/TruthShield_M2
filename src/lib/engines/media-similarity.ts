/**
 * Media Compare engine v2 - "are these two pictures the same photo?"
 *
 * Why this replaces the old averaging of dHash + aHash + pixel-diff:
 *  - 64-bit hashes of unrelated images already agree on ~50% of bits, and the
 *    pixel-diff "similarity" of unrelated images is ~65%, so the old 0-100 scale
 *    never went below ~40 and "different" images read as "moderately similar".
 *  - Crops, mirrors and rotations broke the comparison completely.
 *
 * What it does instead:
 *  1. Apply EXIF rotation, flatten transparency, convert to grayscale.
 *  2. Fingerprint = 255-bit DCT perceptual hash + a 32x32 brightness map.
 *  3. Compare A with B and also with B mirrored / rotated, and with every
 *     crop (3 sizes x 9 positions) of either picture, keeping the best match.
 *  4. Rescale so "random match" = 0 and "identical" = 100.
 */
import sharp from 'sharp'

const TH = 32 // thumbnail used for DCT / correlation
const BASE = 128 // working thumbnail
const HASH_N = 16 // 16x16 low-frequency block -> 255 bits (DC dropped)

type Gray = { w: number; h: number; d: Float32Array }

export interface Fingerprint {
  base: Gray // BASE x BASE grayscale thumbnail (aspect-normalised)
}

export interface SimilarityResult {
  score: number // 0-100, calibrated
  hashScore: number // 0-100
  structureScore: number // 0-100
  transform: 'none' | 'mirrored' | 'rotated_90' | 'rotated_180' | 'rotated_270' | 'mirrored_rotated'
  cropOf: 'none' | 'b_is_crop_of_a' | 'a_is_crop_of_b'
  cropScale: number // 1 = whole picture
}

export async function fingerprint(buf: Buffer): Promise<Fingerprint> {
  const { data } = await sharp(buf)
    .rotate() // honour EXIF orientation (phone photos)
    .flatten({ background: '#ffffff' })
    .grayscale()
    .resize(BASE, BASE, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const d = new Float32Array(BASE * BASE)
  for (let i = 0; i < d.length; i++) d[i] = data[i]
  return { base: { w: BASE, h: BASE, d } }
}

// ── small image helpers ─────────────────────────────────────────────
function cropResize(src: Gray, x0: number, y0: number, cw: number, ch: number, outW: number, outH: number): Gray {
  const out = new Float32Array(outW * outH)
  for (let y = 0; y < outH; y++) {
    const sy0 = y0 + (y * ch) / outH
    const sy1 = y0 + ((y + 1) * ch) / outH
    for (let x = 0; x < outW; x++) {
      const sx0 = x0 + (x * cw) / outW
      const sx1 = x0 + ((x + 1) * cw) / outW
      // area average over the source window
      let sum = 0
      let n = 0
      for (let yy = Math.floor(sy0); yy < Math.max(Math.floor(sy0) + 1, Math.ceil(sy1)); yy++) {
        for (let xx = Math.floor(sx0); xx < Math.max(Math.floor(sx0) + 1, Math.ceil(sx1)); xx++) {
          const cy = Math.min(src.h - 1, yy)
          const cx = Math.min(src.w - 1, xx)
          sum += src.d[cy * src.w + cx]
          n++
        }
      }
      out[y * outW + x] = sum / n
    }
  }
  return { w: outW, h: outH, d: out }
}

function rot90(g: Gray): Gray {
  const out = new Float32Array(g.d.length)
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) out[x * g.h + (g.h - 1 - y)] = g.d[y * g.w + x]
  return { w: g.h, h: g.w, d: out }
}
function mirror(g: Gray): Gray {
  const out = new Float32Array(g.d.length)
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) out[y * g.w + (g.w - 1 - x)] = g.d[y * g.w + x]
  return { w: g.w, h: g.h, d: out }
}

// ── descriptor: DCT pHash + normalised brightness map ───────────────
const COS: Float32Array[] = (() => {
  const t: Float32Array[] = []
  for (let k = 0; k < HASH_N; k++) {
    const row = new Float32Array(TH)
    for (let n = 0; n < TH; n++) row[n] = Math.cos(((2 * n + 1) * k * Math.PI) / (2 * TH))
    t.push(row)
  }
  return t
})()

interface Descriptor {
  bits: Uint8Array // 255 bits
  map: Float32Array // TH*TH, zero-mean unit-variance
  mean: number
  flat: boolean // (almost) one solid colour - hashes are meaningless for these
}

function describe(g: Gray): Descriptor {
  const t = g.w === TH && g.h === TH ? g : cropResize(g, 0, 0, g.w, g.h, TH, TH)
  // separable DCT, only the first HASH_N frequencies per axis
  const tmp = new Float32Array(TH * HASH_N)
  for (let y = 0; y < TH; y++)
    for (let u = 0; u < HASH_N; u++) {
      let s = 0
      for (let x = 0; x < TH; x++) s += t.d[y * TH + x] * COS[u][x]
      tmp[y * HASH_N + u] = s
    }
  const coef = new Float32Array(HASH_N * HASH_N)
  for (let v = 0; v < HASH_N; v++)
    for (let u = 0; u < HASH_N; u++) {
      let s = 0
      for (let y = 0; y < TH; y++) s += tmp[y * HASH_N + u] * COS[v][y]
      coef[v * HASH_N + u] = s
    }
  const ac = Array.from(coef).slice(1) // drop DC (overall brightness)
  const sorted = [...ac].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const bits = new Uint8Array(ac.length)
  for (let i = 0; i < ac.length; i++) bits[i] = ac[i] > median ? 1 : 0

  let mean = 0
  for (let i = 0; i < t.d.length; i++) mean += t.d[i]
  mean /= t.d.length
  let varr = 0
  for (let i = 0; i < t.d.length; i++) varr += (t.d[i] - mean) ** 2
  const sd = Math.sqrt(varr / t.d.length) || 1
  const map = new Float32Array(t.d.length)
  for (let i = 0; i < map.length; i++) map[i] = (t.d[i] - mean) / sd
  return { bits, map, mean, flat: sd < 2 }
}

function compare(a: Descriptor, b: Descriptor) {
  if (a.flat || b.flat) {
    // Solid-colour pictures: only the brightness can be compared.
    const same = a.flat && b.flat && Math.abs(a.mean - b.mean) < 8
    return { hash: same ? 1 : 0, ncc: same ? 1 : 0 }
  }
  let diff = 0
  for (let i = 0; i < a.bits.length; i++) if (a.bits[i] !== b.bits[i]) diff++
  const hash = Math.max(0, 1 - diff / (a.bits.length / 2)) // random = 0, identical = 1
  let dot = 0
  for (let i = 0; i < a.map.length; i++) dot += a.map[i] * b.map[i]
  const ncc = Math.max(0, dot / a.map.length) // brightness/contrast-proof correlation
  return { hash, ncc }
}

const CROP_SCALES = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4]
const CROP_POSITIONS = [0, 0.25, 0.5, 0.75, 1]
// [width fraction, height fraction]: square crops of several sizes, plus crops that
// only trim one side (e.g. 4:3 photo cropped to 16:9).
const CROP_WINDOWS: [number, number][] = [
  ...CROP_SCALES.map((s) => [s, s] as [number, number]),
  [1, 0.85], [1, 0.7], [1, 0.55], [0.85, 1], [0.7, 1], [0.55, 1],
]
function crops(g: Gray): { d: Descriptor; scale: number }[] {
  const out: { d: Descriptor; scale: number }[] = []
  for (const [sw, sh] of CROP_WINDOWS) {
    const cw = Math.round(g.w * sw)
    const ch = Math.round(g.h * sh)
    for (const fy of sh === 1 ? [0] : CROP_POSITIONS)
      for (const fx of sw === 1 ? [0] : CROP_POSITIONS) {
        const x0 = Math.round((g.w - cw) * fx)
        const y0 = Math.round((g.h - ch) * fy)
        out.push({ d: describe(cropResize(g, x0, y0, cw, ch, TH, TH)), scale: Math.round(sw * sh * 100) / 100 })
      }
  }
  return out
}

// How the two signals are blended into one 0-1 score. The hash carries most of
// the weight; the brightness-map correlation separates "same scene, different
// photo" from "same photo".
function blend(hash: number, ncc: number) {
  return 0.65 * hash + 0.35 * ncc
}

export function compareFingerprints(fa: Fingerprint, fb: Fingerprint): SimilarityResult {
  const dA = describe(fa.base)
  let best = { score: -1, hash: 0, ncc: 0, transform: 'none' as SimilarityResult['transform'], cropOf: 'none' as SimilarityResult['cropOf'], scale: 1 }
  const consider = (hash: number, ncc: number, transform: SimilarityResult['transform'], cropOf: SimilarityResult['cropOf'], scale: number, penalty = 0) => {
    const s = blend(hash, ncc) - penalty
    if (s > best.score) best = { score: s, hash, ncc, transform, cropOf, scale }
  }

  // 1. same picture, any orientation (4 rotations x optional mirror)
  let g = fb.base
  const names: SimilarityResult['transform'][] = ['none', 'rotated_90', 'rotated_180', 'rotated_270']
  for (let flip = 0; flip < 2; flip++) {
    let cur = flip ? mirror(g) : g
    for (let r = 0; r < 4; r++) {
      const c = compare(dA, describe(cur))
      const t = flip ? (r === 0 ? 'mirrored' : 'mirrored_rotated') : names[r]
      // a tiny penalty keeps "none" the winner when the orientations tie
      consider(c.hash, c.ncc, t, 'none', 1, flip || r ? 0.02 : 0)
      cur = rot90(cur)
    }
  }
  // 2. B is a crop of A  /  3. A is a crop of B (crops are compared at a small penalty,
  //    because more candidate windows means more chances of a lucky match)
  const dB = describe(fb.base)
  for (const c of crops(fa.base)) {
    const r = compare(c.d, dB)
    consider(r.hash, r.ncc, 'none', 'a_is_crop_of_b', c.scale, 0.04)
  }
  for (const c of crops(fb.base)) {
    const r = compare(dA, c.d)
    consider(r.hash, r.ncc, 'none', 'b_is_crop_of_a', c.scale, 0.04)
  }

  return {
    score: Math.round(Math.max(0, Math.min(1, best.score)) * 100),
    hashScore: Math.round(best.hash * 100),
    structureScore: Math.round(best.ncc * 100),
    transform: best.transform,
    cropOf: best.cropOf,
    cropScale: best.scale,
  }
}

export async function compareImages(a: Buffer, b: Buffer): Promise<SimilarityResult> {
  const [fa, fb] = await Promise.all([fingerprint(a), fingerprint(b)])
  return compareFingerprints(fa, fb)
}
