// Stacked palette form for flat images (few colours): the palette is a SEQUENCE of colours with repeats, so a group
// of k rows can be written as one row of start indices (filter 0) followed by k-1 rows of filter Up whose bytes are
// all 1: each pixel's index is the one above plus one, and P[start + j] is that column's colour in row j of the group.
// The k-1 constant rows cost almost nothing, so text and UI repeat as k-times shorter byte strings.
import type { Form } from './png.ts';
import { deflateSync } from 'node:zlib';

// Band choice: plain rows or the other phase must be this much smaller (zlib) than the stacked rows to be taken.
const MARGIN = 0.03;

type Col = { w: number; r: number; g: number; b: number; a: number; cnt: number };

/** Cover the given k-tuples (keys of k ids, base 256) with a short sequence: a greedy walk on the de Bruijn graph. */
export function cover(tuples: number[][], k: number): number[] {
  if (k === 1) return tuples.map((t) => t[0]);
  const key = (a: number[]) => a.join(',');
  const out = new Map<string, number[][]>();
  const indeg = new Map<string, number>(), outdeg = new Map<string, number>();
  for (const t of tuples) {
    const a = key(t.slice(0, k - 1)), b = key(t.slice(1));
    if (!out.has(a)) out.set(a, []);
    out.get(a)!.push(t);
    outdeg.set(a, (outdeg.get(a) ?? 0) + 1);
    indeg.set(b, (indeg.get(b) ?? 0) + 1);
  }
  const seq: number[] = [];
  let left = tuples.length;
  while (left > 0) {
    // Start where out-degree exceeds in-degree most (a path start), ties by first seen.
    let start = '', bestEx = -Infinity;
    for (const [a, l] of out) if (l.length) {
      const ex = (outdeg.get(a) ?? 0) - (indeg.get(a) ?? 0);
      if (ex > bestEx) { bestEx = ex; start = a; }
    }
    const first = out.get(start)![0];
    for (let i = 0; i < k - 1; i++) seq.push(first[i]);
    let cur = start;
    for (;;) {
      const l = out.get(cur);
      if (!l || !l.length) break;
      const t = l.shift()!;
      left--;
      outdeg.set(cur, outdeg.get(cur)! - 1);
      const nb = key(t.slice(1));
      indeg.set(nb, indeg.get(nb)! - 1);
      seq.push(t[k - 1]);
      cur = nb;
    }
  }
  return seq;
}

/** Index of the first window of P equal to t, or -1. */
export function windowsOf(P: number[], k: number): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i + k <= P.length; i++) {
    const s = P.slice(i, i + k).join(',');
    if (!m.has(s)) m.set(s, i);
  }
  return m;
}

export function stackedForm(rgba: Uint8Array, width: number, height: number, K = 2, grid = false, off = 0, band = 0): { form: Form; raw: Uint8Array; info: string } | null {
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
  const cnt = new Map<number, number>();
  for (let i = 0; i < u32.length; i++) { const c = u32[i]; cnt.set(c, (cnt.get(c) ?? 0) + 1); if (cnt.size > 256) return null; }
  const cols: Col[] = [...cnt.keys()].map((w) => { const b = new Uint8Array(Uint32Array.of(w).buffer); return { w, r: b[0], g: b[1], b: b[2], a: b[3], cnt: cnt.get(w)! }; })
    .sort((x, y) => (x.a === 255 ? 1 : 0) - (y.a === 255 ? 1 : 0) || y.cnt - x.cnt || x.w - y.w);
  const id = new Map<number, number>();
  cols.forEach((c, i) => id.set(c.w, i));
  const n = width * height;
  const ids = new Uint8Array(n);
  for (let i = 0; i < n; i++) ids[i] = id.get(u32[i])!;
  const tupleAt = (y: number, x: number, k: number) => { const t: number[] = []; for (let j = 0; j < k; j++) t.push(ids[(y + j) * width + x]); return t; };
  // Groups aligned to content: a run of K-row groups starts at a row that differs from the row above and goes on
  // while each group holds a change; rows that repeat the row above stay plain (one long match).
  const rowSame = new Uint8Array(height);
  for (let y = 1; y < height; y++) {
    let same = 1;
    for (let x = 0, a = y * width; x < width; x++) if (ids[a + x] !== ids[a - width + x]) { same = 0; break; }
    rowSame[y] = same;
  }
  const starts: number[] = [];
  for (let y = grid ? off : 0; y < height;) {
    if (y > 0 && rowSame[y] && !grid) { y++; continue; }
    while (y + K <= height) {
      let ch = y === 0 || !rowSame[y];
      for (let j = 1; j < K && !ch; j++) ch = !rowSame[y + j];
      if (!ch && !grid) break;
      starts.push(y); y += K;
    }
    if (y + K > height) break;
  }
  const isStart = new Uint8Array(height);
  for (const y of starts) isStart[y] = 1;
  // Band mixing also offers pairs at the other phase: their pairs must be windows of the palette too.
  if (band > 0 && K === 2) for (let y = 1 - (starts[0] ?? 0) % 2; y + 2 <= height; y += 2) starts.push(y);
  // Tuples of ids (< 256) as packed numbers: ids in base 256 plus k * 2^32 (much faster to hash than joined strings).
  const keyAt = (y: number, x: number, k: number) => { let key = k * 2 ** 32; for (let j = 0, f = 1; j < k; j++, f *= 256) key += ids[(y + j) * width + x] * f; return key; };
  const numeric = (m: Map<string, number>) => { const r = new Map<number, number>(); for (const [w, v] of m) { const t = w.split(',').map(Number); let key = t.length * 2 ** 32; for (let j = 0, f = 1; j < t.length; j++, f *= 256) key += t[j] * f; r.set(key, v); } return r; };
  const freq = new Map<number, { t: number[]; c: number; s: string }>();
  for (const y of starts) {
    for (let x = 0; x < width; x++) {
      const key = keyAt(y, x, K), e = freq.get(key);
      if (e) e.c++; else { const t = tupleAt(y, x, K); freq.set(key, { t, c: 1, s: t.join(',') }); }
    }
  }
  const ranked = [...freq.values()].sort((a, b) => b.c - a.c || (a.s < b.s ? -1 : 1));
  const build = (nq: number): number[] => {
    let P = cover(ranked.slice(0, nq).map((e) => e.t), K);
    // Pairs and singles the fallback rows need, when not already windows.
    if (K > 2) {
      const w2 = windowsOf(P, 2), need: number[][] = [], seen = new Set<string>();
      for (const y0 of starts) for (let y = y0; y + 2 <= y0 + K; y += 2) for (let x = 0; x < width; x++) {
        const t = tupleAt(y, x, 2), s = t.join(',');
        if (!w2.has(s) && !seen.has(s)) { seen.add(s); need.push(t); }
      }
      P = P.concat(cover(need, 2));
    }
    const have = new Set(P);
    for (let c = 0; c < cols.length; c++) if (!have.has(c)) P.push(c);
    return P;
  };
  let lo = 0, hi = ranked.length;
  if (build(0).length > 256) return null;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (build(mid).length <= 256) lo = mid; else hi = mid - 1; }
  const P = build(lo);
  const wk = numeric(windowsOf(P, K)), w2 = numeric(windowsOf(P, 2)), w1 = numeric(windowsOf(P, 1));
  const rl = width + 1;
  let raw = new Uint8Array(height * rl);
  let g4 = 0, g2 = 0, g1 = 0;
  let raw2 = raw;
  const emitStart = (y: number, k: number, m: Map<number, number>, raw = raw2) => {
    raw[y * rl] = 0;
    for (let x = 0; x < width; x++) raw[y * rl + 1 + x] = m.get(keyAt(y, x, k))!;
    for (let j = 1; j < k; j++) { raw[(y + j) * rl] = 2; raw.fill(1, (y + j) * rl + 1, (y + j + 1) * rl); }
  };
  const fits = (y: number, k: number, m: Map<number, number>) => {
    if (y + k > height) return false;
    for (let x = 0; x < width; x++) if (!m.has(keyAt(y, x, k))) return false;
    return true;
  };
  for (let y = 0; y < height;) {
    if (isStart[y] && fits(y, K, wk)) { emitStart(y, K, wk); y += K; if (K > 2) g4++; else g2++; continue; }
    if (K > 2 && isStart[y]) {
      const e = Math.min(height, y + K);
      while (y < e) {
        if (y + 2 <= e && fits(y, 2, w2)) { emitStart(y, 2, w2); y += 2; g2++; }
        else { emitStart(y, 1, w1); y++; g1++; }
      }
      continue;
    }
    emitStart(y, 1, w1); y += 1; g1++;
  }
  if (band > 0) {
    // Per band of rows: the stacked rows or plain rows (one slot per colour), whichever zlib finds smaller after the
    // bands already chosen.
    const plain = new Uint8Array(raw.length);
    for (let y = 0; y < height; y++) emitStart(y, 1, w1, plain);
    const other = new Uint8Array(raw.length), ph = 1 - ((starts[0] ?? 0) % 2);
    for (let y = 0; y < height;) {
      if (K === 2 && y % 2 === ph && (y + 1) % band !== 0 && fits(y, 2, w2)) { emitStart(y, 2, w2, other); y += 2; }
      else { emitStart(y, 1, w1, other); y++; }
    }
    const mix = new Uint8Array(raw.length);
    for (let y = 0; y < height; y += band) {
      const at = y * rl, end = Math.min(height, y + band) * rl;
      const before = mix.subarray(Math.max(0, at - 32768), at);
      const opt = before.length ? { level: 6, memLevel: 9, dictionary: before } : { level: 6, memLevel: 9 };
      let pick = raw, best = deflateSync(raw.subarray(at, end), opt).length;
      for (const c of K === 2 ? [plain, other] : [plain]) {
        const z = deflateSync(c.subarray(at, end), opt).length;
        if (z * (1 + MARGIN) < best) { best = z; pick = c; }
      }
      mix.set(pick.subarray(at, end), at);
    }
    raw = mix;
  }
  const plte = new Uint8Array(P.length * 3);
  let nt = 0;
  P.forEach((c, i) => { const e = cols[c]; plte[i * 3] = e.r; plte[i * 3 + 1] = e.g; plte[i * 3 + 2] = e.b; if (e.a !== 255) nt = i + 1; });
  const trns = nt ? Uint8Array.from(P.slice(0, nt), (c) => cols[c].a) : null;
  return { form: { ct: 3, bpp: 1, samples: new Uint8Array(0), plte, trns, name: 'stack' + K }, raw, info: `P=${P.length} q=${lo}/${ranked.length} g${K}=${g4} g2=${g2} g1=${g1}` };
}
