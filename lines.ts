// Line-aligned stacked palette for flat text images. Like stack.ts the palette is a sequence of colours with repeats,
// but groups are 4 rows aligned to each TEXT LINE: a stretch of rows that each differ from the row above (an 8-row
// glyph line plus its first gap row) is cut into 4-row groups from its own first row, so a glyph line is two lead
// rows (filter 0, slot where the vertical 4-pattern starts) and six Up rows of 1s. A column whose pattern is not a
// palette window takes the longest window that continues it and the Up row carries the index jump, so one odd
// pixel costs a literal instead of the whole group. Per segment of rows the 4-row form, a pair form (rows 2k/2k+1)
// and plain rows compete under ONE palette (zlib with the chosen prefix as dictionary).
import type { Form } from './png.ts';
import { deflateSync } from 'node:zlib';
import { cover as _cover, windowsOf } from './stack.ts';

const MARGIN = +(process.env.LMARGIN ?? 0.03), FORCE = +(process.env.LFORCE ?? -1);

export function lineForm(rgba: Uint8Array, width: number, height: number, band = 16, pairCov = 0.99, min4 = 1): { form: Form; raw: Uint8Array; info: string } | null {
  const K = 4;
  const pre = prefix(rgba, width, height, K);
  if (!pre) return null;
  const { cols, ids, starts4, starts2, r4, r2 } = pre;
  const n = width * height;
  const tupleAt = (y: number, x: number, k: number) => { const t: number[] = []; for (let j = 0; j < k; j++) t.push(ids[(y + j) * width + x]); return t; };
  const tot2 = r2.reduce((a, e) => a + e.c, 0);
  let np = 0;
  for (let acc = 0; np < r2.length && acc < pairCov * tot2; np++) acc += r2[np].c;
  const build = (nq: number): number[] => {
    let P = coverEuler(r4.slice(0, nq).map((e) => e.t), 4);
    const w2 = windowsOf(P, 2);
    P = P.concat(coverEuler(r2.slice(0, np).map((e) => e.t).filter((t) => !w2.has(t.join(','))), 2));
    const have = new Set(P);
    for (let c = 0; c < cols.length; c++) if (!have.has(c)) P.push(c);
    return P;
  };
  if (build(0).length > 256) return null;
  let lo = 0, hi = r4.length;
  while (hi > 0 && r4[hi - 1].c < min4) hi--;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (build(mid).length <= 256) lo = mid; else hi = mid - 1; }
  const P = build(lo);
  // Windows of P by packed tuple (see key): numbers hash much faster than joined strings.
  const wins = [0, 1, 2, 3, 4].map((j) => { const m = new Map<number, number>(); for (const [w, v] of windowsOf(P, Math.max(1, j))) m.set(keyOf(w.split(',').map(Number)), v); return m; });
  // A single colour takes the slot where its longest constant run starts, so plain rows and the solid columns of lead
  // rows share bytes.
  for (let c = 0; c < cols.length; c++) for (const j of [4, 3, 2]) {
    const v = wins[j].get(keyOf(Array(j).fill(c)));
    if (v !== undefined) { wins[1].set(keyOf([c]), v); break; }
  }
  const rl = width + 1;
  let nfb = 0;
  // Group of k rows at y, flexible: longest window per column, jumps carried by the Up rows.
  const emit = (raw: Uint8Array, y: number, k: number) => {
    raw[y * rl] = 0;
    for (let j = 1; j < k; j++) raw[(y + j) * rl] = 2;
    for (let x = 0; x < width; x++) {
      const t = tupleAt(y, x, k);
      let prev = 0;
      for (let r = 0; r < k;) {
        let j = k - r, s = -1;
        for (; j >= 1; j--) { const v = wins[j].get(keyAt(t, r, j)); if (v !== undefined) { s = v; break; } }
        if (r > 0) nfb++;
        for (let q = 0; q < j; q++) raw[(y + r + q) * rl + 1 + x] = r + q === 0 ? s : q === 0 ? (s - prev) & 255 : 1;
        prev = s + j - 1; r += j;
      }
    }
  };
  const make = (starts: number[], k: number) => {
    const raw = new Uint8Array(height * rl), cut = new Uint8Array(height + 1).fill(1);
    const st = new Uint8Array(height);
    for (const y of starts) { st[y] = 1; for (let j = 1; j < k; j++) cut[y + j] = 0; }
    for (let y = 0; y < height;) {
      if (st[y]) { emit(raw, y, k); y += k; } else { emit(raw, y, 1); y++; }
    }
    return { raw, cut };
  };
  const f4 = make(starts4, 4), f2 = make(starts2, 2), f1 = make([], 1);
  const cands = [f4, f2, f1];
  const mix = new Uint8Array(height * rl);
  const pickCount = [0, 0, 0];
  for (let y = 0; y < height;) {
    let e = Math.min(height, y + band);
    while (e < height && !(f4.cut[e] && f2.cut[e])) e++;
    const at = y * rl, end = e * rl;
    const before = mix.subarray(Math.max(0, at - 32768), at);
    const opt = before.length ? { level: 6, memLevel: 9, dictionary: before } : { level: 6, memLevel: 9 };
    let pick = 0, best = deflateSync(f4.raw.subarray(at, end), opt).length;
    for (let c = 1; c < cands.length; c++) {
      const z = deflateSync(cands[c].raw.subarray(at, end), opt).length;
      if (z * (1 + MARGIN) < best) { best = z; pick = c; }
    }
    if (FORCE >= 0) pick = FORCE;
    pickCount[pick]++;
    mix.set(cands[pick].raw.subarray(at, end), at);
    y = e;
  }
  const plte = new Uint8Array(P.length * 3);
  let nt = 0;
  P.forEach((c, i) => { const e = cols[c]; plte[i * 3] = e.r; plte[i * 3 + 1] = e.g; plte[i * 3 + 2] = e.b; if (e.a !== 255) nt = i + 1; });
  const trns = nt ? Uint8Array.from(P.slice(0, nt), (c) => cols[c].a) : null;
  return { form: { ct: 3, bpp: 1, samples: new Uint8Array(0), plte, trns, name: 'lines4' }, raw: mix, info: `P=${P.length} q4=${lo}/${r4.length} q2=${np}/${r2.length} picks=${pickCount} fb=${nfb}` };
}

/** A tuple of palette ids (k <= 4, ids < 256) as one number: ids in base 256 plus k * 2^32. */
function keyOf(t: number[]): number { let key = t.length * 2 ** 32; for (let j = 0, f = 1; j < t.length; j++, f *= 256) key += t[j] * f; return key; }
function keyAt(t: number[], r: number, k: number): number { let key = k * 2 ** 32; for (let j = 0, f = 1; j < k; j++, f *= 256) key += t[r + j] * f; return key; }

type Prefix = { cols: { w: number; r: number; g: number; b: number; a: number; cnt: number }[]; ids: Uint8Array; starts4: number[]; starts2: number[]; r4: { t: number[]; c: number }[]; r2: { t: number[]; c: number }[] };
// The colour table, ids, group starts and tuple ranks do not depend on the try's parameters: computed once per image.
let lastPre: { rgba: Uint8Array; width: number; pre: Prefix | null } | null = null;
function prefix(rgba: Uint8Array, width: number, height: number, K: number): Prefix | null {
  if (lastPre && lastPre.rgba === rgba && lastPre.width === width) return lastPre.pre;
  const pre = prefixOf(rgba, width, height, K);
  lastPre = { rgba, width, pre };
  return pre;
}
function prefixOf(rgba: Uint8Array, width: number, height: number, K: number): Prefix | null {
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
  const cnt = new Map<number, number>();
  for (let i = 0; i < u32.length; i++) { const c = u32[i]; cnt.set(c, (cnt.get(c) ?? 0) + 1); if (cnt.size > 256) return null; }
  const cols = [...cnt.keys()].map((w) => { const b = new Uint8Array(Uint32Array.of(w).buffer); return { w, r: b[0], g: b[1], b: b[2], a: b[3], cnt: cnt.get(w)! }; })
    .sort((x, y) => (x.a === 255 ? 1 : 0) - (y.a === 255 ? 1 : 0) || y.cnt - x.cnt || x.w - y.w);
  const id = new Map<number, number>();
  cols.forEach((c, i) => id.set(c.w, i));
  const n = width * height, ids = new Uint8Array(n);
  for (let i = 0; i < n; i++) ids[i] = id.get(u32[i])!;
  const tupleAt = (y: number, x: number, k: number) => { const t: number[] = []; for (let j = 0; j < k; j++) t.push(ids[(y + j) * width + x]); return t; };
  const rowSame = new Uint8Array(height);
  for (let y = 1; y < height; y++) {
    let same = 1;
    for (let x = 0, a = y * width; x < width; x++) if (ids[a + x] !== ids[a - width + x]) { same = 0; break; }
    rowSame[y] = same;
  }
  // Group starts of the 4-row form (aligned to each stretch) and of the pair form (even rows).
  const starts4: number[] = [];
  for (let y = 0; y < height;) {
    if (y > 0 && rowSame[y]) { y++; continue; }
    let e = y + 1;
    while (e < height && !rowSame[e]) e++;
    for (; y + K <= e; y += K) starts4.push(y);
    y = e;
  }
  const starts2: number[] = [];
  for (let y = 0; y + 2 <= height; y += 2) starts2.push(y);
  const rank = (starts: number[], k: number) => {
    const freq = new Map<number, { t: number[]; c: number; s: string }>();
    for (const y of starts) for (let x = 0; x < width; x++) {
      let key = k * 2 ** 32;
      for (let j = 0, f = 1; j < k; j++, f *= 256) key += ids[(y + j) * width + x] * f;
      const e = freq.get(key);
      if (e) e.c++; else { const t = tupleAt(y, x, k); freq.set(key, { t, c: 1, s: t.join(',') }); }
    }
    return [...freq.values()].sort((a, b) => b.c - a.c || (a.s < b.s ? -1 : 1));
  };
  const r4 = rank(starts4, 4), r2 = rank(starts2, 2);
  return { cols, ids, starts4, starts2, r4, r2 };
}

/** Cover k-tuples with a short sequence: Euler paths of the de Bruijn graph (nodes = (k-1)-tuples), a minimum number
 *  of paths per component (Hierholzer through a virtual node joined to the unbalanced nodes), then paths are joined
 *  where the end of one overlaps the start of the next. */
export function coverEuler(tuples: number[][], k: number): number[] {
  if (k === 1 || !tuples.length) return tuples.map((t) => t[0]);
  const nid = new Map<string, number>(), nodes: number[][] = [];
  const node = (a: number[]) => { const s = a.join(','); let v = nid.get(s); if (v === undefined) { v = nodes.length; nid.set(s, v); nodes.push(a); } return v; };
  const ef: number[] = [], et: number[] = [], el: number[] = [];
  for (const t of tuples) { ef.push(node(t.slice(0, k - 1))); et.push(node(t.slice(1))); el.push(t[k - 1]); }
  const N = nodes.length, V = N;
  const bal = new Int32Array(N);
  for (let i = 0; i < ef.length; i++) { bal[ef[i]]++; bal[et[i]]--; }
  const real = ef.length;
  for (let v = 0; v < N; v++) {
    for (let j = 0; j < bal[v]; j++) { ef.push(V); et.push(v); el.push(-1); }
    for (let j = 0; j < -bal[v]; j++) { ef.push(v); et.push(V); el.push(-1); }
  }
  const adj: number[][] = Array.from({ length: N + 1 }, () => []);
  for (let i = ef.length - 1; i >= 0; i--) adj[ef[i]].push(i); // popped from the end: first edges first
  const used = new Uint8Array(ef.length);
  const circuit = (s: number): number[] => {
    const stack: number[] = [-1], vs: number[] = [s], out: number[] = [];
    while (vs.length) {
      const v = vs[vs.length - 1], l = adj[v];
      while (l.length && used[l[l.length - 1]]) l.pop();
      if (l.length) { const e = l.pop()!; used[e] = 1; vs.push(et[e]); stack.push(e); }
      else { vs.pop(); const e = stack.pop()!; if (e >= 0) out.push(e); }
    }
    return out.reverse();
  };
  const paths: number[][] = [];
  const emitEdges = (edges: number[]) => {
    let cur: number[] | null = null;
    for (const e of edges) {
      if (el[e] < 0) { if (cur) { paths.push(cur); cur = null; } continue; }
      if (!cur) cur = [...nodes[ef[e]]];
      cur.push(el[e]);
    }
    if (cur) paths.push(cur);
  };
  // Circuits through the virtual node may start with a virtual edge: rotate so cuts fall at virtual edges anyway.
  emitEdges(circuit(V));
  for (let i = 0; i < real; i++) if (!used[i]) emitEdges(circuit(ef[i]));
  // Join paths: greedily append the path whose start overlaps the current end most.
  const seq: number[] = [];
  const left = paths.slice();
  let curP = left.shift()!;
  seq.push(...curP);
  while (left.length) {
    let bi = 0, bo = 0;
    for (let i = 0; i < left.length && bo < k - 2; i++) {
      const p = left[i];
      for (let o = Math.min(k - 2, p.length, seq.length); o > bo; o--) {
        let ok = true;
        for (let j = 0; j < o && ok; j++) ok = seq[seq.length - o + j] === p[j];
        if (ok) { bo = o; bi = i; break; }
      }
    }
    const p = left.splice(bi, 1)[0];
    seq.push(...p.slice(bo));
  }
  return seq;
}
