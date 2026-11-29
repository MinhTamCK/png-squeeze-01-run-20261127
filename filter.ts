// Filter strategies: produce the raw IDAT payload (filter byte + filtered row) for a form.
import { deflateSync } from 'node:zlib';
import { filterRow } from './png.ts';

function signedSum(b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < b.length; i++) { const v = b[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

/** Shannon-ish entropy proxy for a filtered row (counts its distinct bytes cheaply). */
function entropyCost(b: Uint8Array, hist: Int32Array): number {
  hist.fill(0);
  for (let i = 0; i < b.length; i++) hist[b[i]]++;
  let e = 0;
  const n = b.length;
  for (let k = 0; k < 256; k++) { const c = hist[k]; if (c) e -= c * Math.log2(c / n); }
  return e;
}

export type Choice = number | 'minsum' | 'entropy' | 'brute' | 'band';

/**
 * `bias` > 0: brute force, but a filter other than type 0 must deflate `bias` (a fraction) smaller than type 0 to be
 * picked. For images where no filter beats type 0 overall (flat UI, text): keeps runs of rows under type 0 repeating.
 */
export function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: Choice, bruteLevel = 6, ctx = 32768, bias = 0): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const hist = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw, at + 1);
      continue;
    }
    let type = 0, best = Infinity;
    const before = raw.subarray(Math.max(0, at - ctx), at);
    for (let t = 0; t < 5; t++) {
      const tr = trial[t];
      tr[0] = t;
      filterRow(t, cur, prev, bpp, tr, 1);
      let cost: number;
      if (choice === 'minsum') cost = signedSum(tr.subarray(1));
      else if (choice === 'entropy') cost = entropyCost(tr.subarray(1), hist);
      else cost = deflateSync(tr, before.length ? { level: bruteLevel, memLevel: 9, dictionary: before } : { level: bruteLevel, memLevel: 9 }).length;
      if (t > 0) cost *= 1 + bias;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/**
 * Banded filtering: split the rows into bands of `band` rows and give each band whichever of the candidate filterings
 * (the per-row brute-force one, or one filter type for every row) deflates smallest after the bands already chosen.
 * A run of rows under one filter keeps text and UI repeating byte for byte, which per-row choice breaks up.
 */
export function banded(samples: Uint8Array, width: number, height: number, bpp: number, brute: Uint8Array, band = 16, level = 6, ctx = 32768, types = [0, 1, 2, 3, 4], passes: [number, number, number][] = [], extra: Uint8Array[] = [], start = -1): Uint8Array {
  const rl = width * bpp + 1;
  const cands = [brute, ...types.map((t) => filtered(samples, width, height, bpp, t)), ...extra];
  const raw = new Uint8Array(start >= 0 ? cands[start] : brute);
  if (start < 0) for (let y = 0; y < height; y += band) {
    const at = y * rl, end = Math.min(height, y + band) * rl;
    const before = raw.subarray(Math.max(0, at - ctx), at);
    let best = Infinity, pick = 0;
    for (let c = 0; c < cands.length; c++) {
      const n = deflateSync(cands[c].subarray(at, end), before.length ? { level, memLevel: 9, dictionary: before } : { level, memLevel: 9 }).length;
      if (n < best) { best = n; pick = c; }
    }
    raw.set(cands[pick].subarray(at, end), at);
  }
  for (const [b, look, phase] of passes) refineBands(raw, cands, rl, height, b, look, level, ctx, phase);
  return raw;
}

/**
 * Refinement pass over an already-banded plan: re-choose each strip of `band` rows among the candidate filterings,
 * costed by zlib on the strip PLUS the following `look` rows of the current plan (dictionary = the chosen rows
 * before). Seeing what follows lets a strip pick the filter whose bytes the next rows repeat.
 */
export function refineBands(raw: Uint8Array, cands: Uint8Array[], rl: number, height: number, band: number, look: number, level = 6, ctx = 32768, phase = 0): number {
  let changed = 0;
  const buf = new Uint8Array((band + look) * rl);
  for (let y0 = phase - (phase ? band : 0); y0 < height; y0 += band) {
    const y = Math.max(0, y0), yEnd = Math.min(height, y0 + band);
    if (yEnd <= y) continue;
    const at = y * rl, end = yEnd * rl, tail = Math.min(height, yEnd + look) * rl;
    const before = raw.subarray(Math.max(0, at - ctx), at);
    const n0 = end - at;
    buf.set(raw.subarray(end, tail), n0);
    const opts = before.length ? { level, memLevel: 9, dictionary: before } : { level, memLevel: 9 };
    let best = Infinity, pick = -1;
    for (let c = 0; c < cands.length; c++) {
      const src = cands[c].subarray(at, end);
      buf.set(src, 0);
      const n = deflateSync(buf.subarray(0, n0 + tail - end), opts).length;
      if (n < best) { best = n; pick = c; }
    }
    const src = cands[pick].subarray(at, end);
    for (let i = 0; i < n0; i++) if (raw[at + i] !== src[i]) { raw.set(src, at); changed++; break; }
  }
  return changed;
}
