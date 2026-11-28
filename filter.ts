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

export type Choice = number | 'minsum' | 'entropy' | 'brute';

export function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: Choice, bruteLevel = 6, ctx = 32768): Uint8Array {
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
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
