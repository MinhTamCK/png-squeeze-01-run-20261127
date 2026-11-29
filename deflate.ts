import { readFileSync } from 'node:fs';
// My own deflate encoder: cached hash-chain matches, iterated shortest-path parsing under a Huffman
// cost model, recursive block splitting, dynamic Huffman blocks. Produces a zlib stream.
import { adler32 } from './png.ts';

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_CODE = new Uint8Array(259); // length -> index 0..28
for (let c = 0; c < 29; c++) {
  const top = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
  for (let l = LEN_BASE[c]; l <= Math.min(top, 258); l++) LEN_CODE[l] = c;
}
LEN_CODE[258] = 28;
function distCode(d: number): number {
  if (d <= 4) return d - 1;
  const b = 31 - Math.clz32(d - 1); // floor(log2(d-1))
  return 2 * b + ((d - 1) >> (b - 1) & 1);
}

const WSIZE = 32768;
const BUCKET_TOPS = Int32Array.from(LEN_BASE.slice(1).map((b) => b - 1).concat([257]));
const PROBE_SKIP = true;
const MAXLEN = 258;

export interface Matches { off: Int32Array; len: Uint16Array; dist: Uint16Array }

/**
 * For each position, the matches with strictly increasing lengths (and increasing distances) found by walking
 * a hash chain of at most `chain` entries. Inside a match of length >= `nice` no new search is made: the
 * position inherits the remainder of that match.
 */
export function findMatchesJS(data: Uint8Array, chain: number, nice: number, probes: number[] = []): Matches {
  const n = data.length;
  const HBITS = 16;
  const head = new Int32Array(1 << HBITS).fill(-1), head2 = new Int32Array(1 << HBITS).fill(-1);
  const prev = new Int32Array(WSIZE), prev2 = new Int32Array(WSIZE);
  // same[i]: how many following bytes equal data[i] (capped).
  const same = new Uint16Array(n + 1);
  for (let i = n - 2; i >= 0; i--) same[i] = data[i] === data[i + 1] ? Math.min(same[i + 1] + 1, 65535) : 0;
  const off = new Int32Array(n + 1);
  let cap = Math.max(1024, n * 2);
  let len = new Uint16Array(cap), dist = new Uint16Array(cap);
  let cnt = 0;
  let inheritLen = 0, inheritDist = 0;
  const tl = new Int32Array(4 * chain + 8 + probes.length), td = new Int32Array(4 * chain + 8 + probes.length);
  for (let i = 0; i < n; i++) {
    off[i] = cnt;
    if (cnt + 300 > cap) {
      cap *= 2;
      const l2 = new Uint16Array(cap); l2.set(len); len = l2;
      const d2 = new Uint16Array(cap); d2.set(dist); dist = d2;
    }
    if (i + 3 > n) continue;
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    const h = Math.imul(key, 0x9e3779b1) >>> (32 - HBITS);
    const s = same[i] > 300 ? 300 : same[i];
    const h2 = Math.imul(key ^ (s << 24) ^ (s >> 8 << 20), 0x85ebca6b) >>> (32 - HBITS);
    const maxl = Math.min(MAXLEN, n - i);
    if (inheritLen > 0) {
      inheritLen--;
      if (inheritLen >= 3 && inheritLen <= maxl) { len[cnt] = inheritLen; dist[cnt] = inheritDist; cnt++; }
    } else {
      let nt = 0, best = 2;
      const lim = i - WSIZE;
      for (let pass = 0; pass < 2 && best < maxl; pass++) {
        let p = pass === 0 ? head2[h2] : head[h];
        const pv = pass === 0 ? prev2 : prev;
        let steps = pass === 0 ? chain : chain >> 4;
        let pbest = 2;
        while (p > lim && p >= 0 && steps-- > 0) {
          if (data[p + pbest] === data[i + pbest]) {
            let l = 0;
            if (data[p] === data[i]) { const r = (same[p] < same[i] ? same[p] : same[i]) + 1; l = r < maxl ? r : maxl; }
            while (l < maxl && data[p + l] === data[i + l]) l++;
            if (l > pbest) {
              pbest = l;
              tl[nt] = l; td[nt] = i - p; nt++;
              if (l >= maxl) break;
            }
          }
          const q = pv[p & (WSIZE - 1)];
          if (q >= p) break;
          p = q;
        }
        if (pbest > best) best = pbest;
      }
      for (let k = 0; k < probes.length && best < maxl; k++) {
        const d = probes[k];
        if (d > i || d >= WSIZE) continue;
        if (PROBE_SKIP && data[i - d + best] !== data[i + best]) continue;
        const p = i - d;
        let l = 0;
        if (data[p] === data[i]) { const r = (same[p] < same[i] ? same[p] : same[i]) + 1; l = r < maxl ? r : maxl; }
            while (l < maxl && data[p + l] === data[i + l]) l++;
        if (l >= 3) { tl[nt] = l; td[nt] = d; nt++; if (l > best) best = l; }
      }
      // Keep, by increasing distance, only candidates longer than every closer one.
      if (nt > 0) {
        // insertion sort by distance (nt is small)
        for (let a = 1; a < nt; a++) {
          const L = tl[a], D = td[a];
          let b = a - 1;
          while (b >= 0 && td[b] > D) { tl[b + 1] = tl[b]; td[b + 1] = td[b]; b--; }
          tl[b + 1] = L; td[b + 1] = D;
        }
        let run = 2;
        for (let a = 0; a < nt; a++) if (tl[a] > run) { run = tl[a]; len[cnt] = run; dist[cnt] = td[a]; cnt++; }
      }
      if (best >= nice) { inheritLen = best; inheritDist = dist[cnt - 1]; }
    }
    prev[i & (WSIZE - 1)] = head[h];
    head[h] = i;
    prev2[i & (WSIZE - 1)] = head2[h2];
    head2[h2] = i;
  }
  off[n] = cnt;
  return { off, len, dist };
}

/** Optimal length-limited Huffman code lengths (package-merge). */
export function huffLengths(freq: ArrayLike<number>, limit: number): Uint8Array {
  const n = freq.length;
  const out = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return out;
  if (m === 1) { out[syms[0]] = 1; return out; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const w = syms.map((s) => freq[s]);
  type Item = { w: number; leaf: number; a: Item | null; b: Item | null };
  const leaves: Item[] = w.map((x, i) => ({ w: x, leaf: i, a: null, b: null }));
  let prev: Item[] = leaves.slice();
  for (let lvl = 1; lvl < limit; lvl++) {
    const pk: Item[] = [];
    for (let i = 0; i + 1 < prev.length; i += 2) pk.push({ w: prev[i].w + prev[i + 1].w, leaf: -1, a: prev[i], b: prev[i + 1] });
    const merged: Item[] = [];
    let i = 0, j = 0;
    while (i < m || j < pk.length) {
      if (j >= pk.length || (i < m && leaves[i].w <= pk[j].w)) merged.push(leaves[i++]); else merged.push(pk[j++]);
    }
    prev = merged;
  }
  const cnt = new Int32Array(m);
  const stack: Item[] = prev.slice(0, 2 * m - 2);
  while (stack.length) {
    const it = stack.pop()!;
    if (it.leaf >= 0) cnt[it.leaf]++; else { stack.push(it.a!); stack.push(it.b!); }
  }
  for (let i = 0; i < m; i++) out[syms[i]] = cnt[i];
  return out;
}

/** Canonical codes (bit-reversed for LSB-first writing). */
function codesOf(lens: Uint8Array): Uint16Array {
  const blCount = new Uint16Array(16);
  for (const l of lens) if (l) blCount[l]++;
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const out = new Uint16Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (!l) continue;
    let c = next[l]++, r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    out[i] = r;
  }
  return out;
}

class BitWriter {
  buf = new Uint8Array(1 << 16);
  pos = 0;
  bits = 0;
  nb = 0;
  write(v: number, n: number): void {
    this.bits |= v << this.nb;
    this.nb += n;
    while (this.nb >= 8) {
      if (this.pos >= this.buf.length) { const b = new Uint8Array(this.buf.length * 2); b.set(this.buf); this.buf = b; }
      this.buf[this.pos++] = this.bits & 255;
      this.bits >>>= 8;
      this.nb -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.nb > 0) this.write(0, 8 - this.nb);
    return this.buf.subarray(0, this.pos);
  }
}

// A parse is a symbol stream: for each item, litlen (0..255 literal, or match length 3..258) in `lit`, and dist (0 for literal).
export interface Parse { lit: Uint16Array; dist: Uint16Array; n: number }

function histograms(p: Parse, s: number, e: number, ll: Float64Array, dd: Float64Array): void {
  ll.fill(0); dd.fill(0);
  for (let i = s; i < e; i++) {
    const d = p.dist[i];
    if (d === 0) ll[p.lit[i]]++;
    else { ll[257 + LEN_CODE[p.lit[i]]]++; dd[distCode(d)]++; }
  }
  ll[256] = 1;
}

const RLE_F = new Float64Array(140), RLE_K = new Int16Array(140);
/** RLE tokens [sym, extra]* for runs [value, length]*: greedy (cl null) or cheapest under code lengths cl. */
function rleTokens(runs: number[], cl: Uint8Array | null): number[] {
  const toks: number[] = [];
  const c = (s: number) => (cl![s] ? cl![s] : 9);
  for (let q = 0; q < runs.length; q += 2) {
    const v = runs[q];
    let r = runs[q + 1];
    if (!cl) {
      if (v === 0) {
        while (r >= 11) { const k = Math.min(r, 138); toks.push(18, k - 11); r -= k; }
        if (r >= 3) { toks.push(17, r - 3); r = 0; }
      } else {
        toks.push(v, 0); r--;
        while (r >= 3) { const k = Math.min(r, 6); toks.push(16, k - 3); r -= k; }
      }
      while (r-- > 0) toks.push(v, 0);
      continue;
    }
    if (v !== 0) { toks.push(v, 0); r--; }
    while (r > 0) {
      // DP over a chunk of at most 138 (longer runs: take full chunks greedily).
      const len = Math.min(r, v === 0 ? 138 : 138);
      const F = RLE_F, K = RLE_K;
      F[0] = 0;
      const cv = c(v), c16 = c(16) + 2, c17 = c(17) + 3, c18 = c(18) + 7;
      for (let j = 1; j <= len; j++) {
        let bc = F[j - 1] + cv, bk = 1;
        if (v === 0) {
          for (let k = 3; k <= 10 && k <= j; k++) if (F[j - k] + c17 < bc) { bc = F[j - k] + c17; bk = k; }
          for (let k = 11; k <= 138 && k <= j; k++) if (F[j - k] + c18 < bc) { bc = F[j - k] + c18; bk = k; }
        } else {
          for (let k = 3; k <= 6 && k <= j; k++) if (F[j - k] + c16 < bc) { bc = F[j - k] + c16; bk = k; }
        }
        F[j] = bc; K[j] = bk;
      }
      const seq: number[] = [];
      for (let j = len; j > 0; j -= K[j]) seq.push(K[j]);
      for (let t = seq.length - 1; t >= 0; t--) {
        const k = seq[t];
        if (k === 1) toks.push(v, 0);
        else if (v === 0) toks.push(k <= 10 ? 17 : 18, k <= 10 ? k - 3 : k - 11);
        else toks.push(16, k - 3);
      }
      r -= len;
    }
  }
  return toks;
}

/** Header encoding of the code lengths: returns RLE tokens [sym, extra] and the header bit cost. */
function headerOf(llLens: Uint8Array, dLens: Uint8Array) {
  let hlit = 286; while (hlit > 257 && llLens[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && dLens[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(llLens.subarray(0, hlit)); all.set(dLens.subarray(0, hdist), hlit);
  // Runs of equal lengths.
  const runs: number[] = [];
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let r = 1; while (i + r < all.length && all[i + r] === v) r++;
    runs.push(v, r); i += r;
  }
  // Start with zlib-style greedy tokens, then alternate: code lengths from token counts <-> cheapest tokens for them.
  let toks = rleTokens(runs, null);
  let best: { toks: number[]; clLens: Uint8Array; hclen: number; bits: number } | null = null;
  for (let it = 0; it < 3; it++) {
    const cf = new Float64Array(19);
    for (let i = 0; i < toks.length; i += 2) cf[toks[i]]++;
    const clLens = huffLengths(cf, 7);
    let hclen = 19; while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
    let bits = 5 + 5 + 4 + 3 * hclen;
    for (let i = 0; i < toks.length; i += 2) {
      const s = toks[i];
      bits += clLens[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
    }
    if (!best || bits < best.bits) best = { toks, clLens, hclen, bits };
    else break;
    toks = rleTokens(runs, clLens);
  }
  const { clLens, hclen, bits } = best!;
  toks = best!.toks;
  return { hlit, hdist, hclen, toks, clLens, bits };
}

/** Exact bit size of a dynamic block for these histograms. */
function blockBits(ll: Float64Array, dd: Float64Array): number {
  const llLens = huffLengths(ll, 15);
  const dl = dd.some((v) => v > 0) ? huffLengths(dd, 15) : Uint8Array.of(1);
  const dLens = new Uint8Array(30); dLens.set(dl.subarray(0, 30));
  const h = headerOf(llLens, dLens);
  let bits = 3 + h.bits;
  for (let i = 0; i < 286; i++) if (ll[i]) bits += ll[i] * (llLens[i] + (i >= 265 && i < 285 ? LEN_EXTRA[i - 257] : 0));
  for (let i = 0; i < 30; i++) if (dd[i]) bits += dd[i] * (dLens[i] + DIST_EXTRA[i]);
  return bits;
}

/** Fast entropy estimate of a block (bits), used while searching split points. */
function estBits(ll: Float64Array, dd: Float64Array): number {
  let bits = 0, tl = 0, td = 0;
  for (let i = 0; i < 286; i++) tl += ll[i];
  for (let i = 0; i < 30; i++) td += dd[i];
  const lt = Math.log2(tl);
  for (let i = 0; i < 286; i++) { const c = ll[i]; if (c) bits += c * (lt - Math.log2(c)) + (i >= 265 && i < 285 ? c * LEN_EXTRA[i - 257] : 0) + 4; }
  if (td) { const ld = Math.log2(td); for (let i = 0; i < 30; i++) { const c = dd[i]; if (c) bits += c * (ld - Math.log2(c) + DIST_EXTRA[i]) + 4; } }
  return bits + 60;
}

/** Recursive block splitting on symbol indices; returns boundaries [0, ..., n]. */
function splitBlocks(p: Parse, minSyms: number, init: number[] = [0, p.n]): number[] {
  const ll = new Float64Array(286), dd = new Float64Array(30);
  const L = new Float64Array(286), LD = new Float64Array(30), R = new Float64Array(286), RD = new Float64Array(30);
  const out: number[] = [0];
  const rec = (s: number, e: number, depth: number) => {
    if (e - s < 2 * minSyms || depth > 12) { out.push(e); return; }
    histograms(p, s, e, ll, dd);
    const whole = estBits(ll, dd);
    L.fill(0); LD.fill(0); R.set(ll); RD.set(dd); L[256] = 1;
    const step = Math.max(32, ((e - s) / 1024) | 0);
    let best = -1, bestCost = whole;
    let k = s;
    for (let cut = s + minSyms; cut <= e - minSyms; cut += step) {
      for (; k < cut; k++) {
        const d = p.dist[k];
        if (d === 0) { L[p.lit[k]]++; R[p.lit[k]]--; }
        else { const c = 257 + LEN_CODE[p.lit[k]], dc = distCode(d); L[c]++; R[c]--; LD[dc]++; RD[dc]--; }
      }
      const c = estBits(L, LD) + estBits(R, RD);
      if (c < bestCost) { bestCost = c; best = cut; }
    }
    if (best < 0) { out.push(e); return; }
    // Confirm with exact sizes.
    histograms(p, s, e, ll, dd); const exactWhole = blockBits(ll, dd);
    histograms(p, s, best, L, LD); const a = blockBits(L, LD);
    histograms(p, best, e, R, RD); const b = blockBits(R, RD);
    if (a + b >= exactWhole) { out.push(e); return; }
    rec(s, best, depth + 1);
    rec(best, e, depth + 1);
  };
  for (let k = 0; k + 1 < init.length; k++) rec(init[k], init[k + 1], 0);
  // Merge neighbours while one block is exactly cheaper than the two.
  const cost = (a: number, b: number) => { histograms(p, a, b, ll, dd); return blockBits(ll, dd); };
  const bs = out;
  const c: number[] = [];
  for (let k = 0; k + 1 < bs.length; k++) c.push(cost(bs[k], bs[k + 1]));
  for (;;) {
    let bestGain = 0, at = -1, mc = 0;
    for (let k = 0; k + 1 < c.length; k++) {
      const m = cost(bs[k], bs[k + 2]);
      const g = c[k] + c[k + 1] - m;
      if (g > bestGain) { bestGain = g; at = k; mc = m; }
    }
    if (at < 0) break;
    bs.splice(at + 1, 1);
    c.splice(at, 2, mc);
  }
  return bs;
}

let scratch = { cost: new Float64Array(0), fromLen: new Uint16Array(0), fromDist: new Uint16Array(0) };

/** Shortest-path parse of data[s..e) given per-symbol costs. */
export function optimalParseJS(data: Uint8Array, m: Matches, s: number, e: number, llCost: Float64Array, dCost: Float64Array, out: Parse): void {
  const n = e - s;
  if (scratch.cost.length < n + 1) scratch = { cost: new Float64Array(n + 1), fromLen: new Uint16Array(n + 1), fromDist: new Uint16Array(n + 1) };
  const { cost, fromLen, fromDist } = scratch;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const c = LEN_CODE[l]; lenCost[l] = llCost[257 + c] + LEN_EXTRA[c]; }
  const LIM = 32;
  const T0 = BUCKET_TOPS.findIndex((l) => l > LIM);
  const mo = m.off, ml = m.len, md = m.dist;
  const dTot = new Float64Array(30);
  for (let c = 0; c < 30; c++) dTot[c] = dCost[c] + DIST_EXTRA[c];
  const litCost = new Float64Array(256);
  for (let c = 0; c < 256; c++) litCost[c] = llCost[c];
  const NB = BUCKET_TOPS.length;
  let a = mo[s];
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const lc = ci + litCost[data[s + i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; fromLen[i + 1] = 1; fromDist[i + 1] = 0; }
    const b = mo[s + i + 1];
    let lo = 3;
    const room = n - i;
    for (let k = a; k < b; k++) {
      let hi = ml[k];
      if (hi > room) hi = room;
      if (hi < lo) continue;
      const d = md[k];
      const base = ci + dTot[distCode(d)];
      const top = hi > LIM ? LIM : hi;
      for (let l = lo; l <= top; l++) {
        const c = base + lenCost[l];
        if (c < cost[i + l]) { cost[i + l] = c; fromLen[i + l] = l; fromDist[i + l] = d; }
      }
      if (hi > LIM) {
        // Past LIM only the top length of each length code (same cost through the code) and the full length.
        for (let t = T0; t < NB; t++) {
          const l = BUCKET_TOPS[t];
          if (l >= hi) break;
          if (l < lo) continue;
          const c = base + lenCost[l];
          if (c < cost[i + l]) { cost[i + l] = c; fromLen[i + l] = l; fromDist[i + l] = d; }
        }
        const c = base + lenCost[hi];
        if (c < cost[i + hi]) { cost[i + hi] = c; fromLen[i + hi] = hi; fromDist[i + hi] = d; }
      }
      lo = hi + 1;
    }
    a = b;
  }
  // Backtrack.
  let cntSyms = 0;
  for (let j = n; j > 0; j -= fromLen[j]) cntSyms++;
  const st = out.n;
  let w = st + cntSyms;
  for (let j = n; j > 0;) {
    const f = from[j], l = f & 0xffff, fd = f >>> 16;
    w--;
    if (fd === 0) { out.lit[w] = data[s + j - 1]; out.dist[w] = 0; }
    else { out.lit[w] = l; out.dist[w] = fd; }
    j -= l;
  }
  out.n = st + cntSyms;
}

const ENTROPY_COSTS = true;
function costsFrom(ll: Float64Array, dd: Float64Array, llCost: Float64Array, dCost: Float64Array): void {
  if (ENTROPY_COSTS) {
    let tl = 0, td = 0;
    for (let i = 0; i < 286; i++) tl += ll[i];
    for (let i = 0; i < 30; i++) td += dd[i];
    const lt = Math.log2(tl), ldt = Math.log2(Math.max(td, 1));
    for (let i = 0; i < 286; i++) llCost[i] = ll[i] ? Math.min(15, lt - Math.log2(ll[i])) : Math.min(15, lt + 1);
    for (let i = 0; i < 30; i++) dCost[i] = dd[i] ? Math.min(15, ldt - Math.log2(dd[i])) : Math.min(15, ldt + 1);
    return;
  }
  const llL = huffLengths(ll, 15), dL = huffLengths(dd, 15);
  // Unused symbols get a pessimistic but finite cost so the parse may still use them.
  for (let i = 0; i < 286; i++) llCost[i] = llL[i] || 15;
  for (let i = 0; i < 30; i++) dCost[i] = dL[i] || 15;
}

/** Zopfli-style smoothing of counts so the code lengths form longer runs (cheaper header). */
function rleSmooth(counts: Float64Array, n: number): Float64Array {
  const c = Float64Array.from(counts.subarray(0, n));
  let len = n; while (len > 0 && c[len - 1] === 0) len--;
  if (len === 0) return c;
  const good = new Uint8Array(len);
  {
    let sym = c[0], stride = 0;
    for (let i = 0; i <= len; i++) {
      if (i === len || c[i] !== sym) {
        if ((sym === 0 && stride >= 5) || (sym !== 0 && stride >= 7)) for (let k = 0; k < stride; k++) good[i - k - 1] = 1;
        stride = 1; if (i !== len) sym = c[i];
      } else stride++;
    }
  }
  let stride = 0, limit = c[0], sum = 0;
  for (let i = 0; i <= len; i++) {
    if (i === len || good[i] || Math.abs(c[i] - limit) >= 4) {
      if (stride >= 4 || (stride >= 3 && sum === 0)) {
        let v = Math.floor((sum + Math.floor(stride / 2)) / stride);
        if (v < 1) v = 1;
        if (sum === 0) v = 0;
        for (let k = 0; k < stride; k++) c[i - k - 1] = v;
      }
      stride = 0; sum = 0;
      if (i < len - 3) limit = Math.floor((c[i] + c[i + 1] + c[i + 2] + c[i + 3] + 2) / 4);
      else if (i < len) limit = c[i];
      else limit = 0;
    }
    stride++;
    if (i !== len) sum += c[i];
  }
  // Never drop a used symbol.
  for (let i = 0; i < n; i++) if (counts[i] > 0 && c[i] === 0) c[i] = 1;
  return c;
}

/** Cheapest code for a block's histograms: plain or RLE-smoothed counts for each tree, by exact size. */
function bestCode(ll: Float64Array, dd: Float64Array) {
  const hasD = dd.some((v) => v > 0);
  const llOpts = [huffLengths(ll, 15), huffLengths(rleSmooth(ll, 286), 15)];
  const dOpts = hasD ? [huffLengths(dd, 15), huffLengths(rleSmooth(dd, 30), 15)] : [Uint8Array.of(1)];
  let best: { llLens: Uint8Array; dLens: Uint8Array; h: ReturnType<typeof headerOf>; bits: number } | null = null;
  for (const llLens of llOpts) for (const dl of dOpts) {
    const dLens = new Uint8Array(30); dLens.set(dl.subarray(0, 30));
    const h = headerOf(llLens, dLens);
    let bits = 3 + h.bits;
    for (let i = 0; i < 286; i++) if (ll[i]) bits += ll[i] * (llLens[i] + (i >= 265 && i < 285 ? LEN_EXTRA[i - 257] : 0));
    for (let i = 0; i < 30; i++) if (dd[i]) bits += dd[i] * (dLens[i] + DIST_EXTRA[i]);
    if (!best || bits < best.bits) best = { llLens, dLens, h, bits };
  }
  return best!;
}

function writeBlock(bw: BitWriter, p: Parse, s: number, e: number, last: boolean): void {
  const ll = new Float64Array(286), dd = new Float64Array(30);
  histograms(p, s, e, ll, dd);
  const { llLens, dLens, h } = bestCode(ll, dd);
  bw.write(last ? 1 : 0, 1); bw.write(2, 2);
  bw.write(h.hlit - 257, 5); bw.write(h.hdist - 1, 5); bw.write(h.hclen - 4, 4);
  for (let i = 0; i < h.hclen; i++) bw.write(h.clLens[CL_ORDER[i]], 3);
  const clCodes = codesOf(h.clLens);
  for (let i = 0; i < h.toks.length; i += 2) {
    const sy = h.toks[i];
    bw.write(clCodes[sy], h.clLens[sy]);
    if (sy === 16) bw.write(h.toks[i + 1], 2); else if (sy === 17) bw.write(h.toks[i + 1], 3); else if (sy === 18) bw.write(h.toks[i + 1], 7);
  }
  const llCodes = codesOf(llLens), dCodes = codesOf(dLens);
  for (let i = s; i < e; i++) {
    const d = p.dist[i];
    if (d === 0) { const c = p.lit[i]; bw.write(llCodes[c], llLens[c]); continue; }
    const l = p.lit[i], lc = LEN_CODE[l], sym = 257 + lc;
    bw.write(llCodes[sym], llLens[sym]);
    if (LEN_EXTRA[lc]) bw.write(l - LEN_BASE[lc], LEN_EXTRA[lc]);
    const dc = distCode(d);
    bw.write(dCodes[dc], dLens[dc]);
    if (DIST_EXTRA[dc]) bw.write(d - DIST_BASE[dc], DIST_EXTRA[dc]);
  }
  bw.write(llCodes[256], llLens[256]);
}

export interface DeflateOpts { chain: number; nice: number; iters: number; blockIters: number; probes?: number[]; rounds?: number; roundIters?: number; minSyms?: number; greedyMin?: number; lim?: number; lim0?: number; lateLim0?: boolean; seed?: number }
/** Matches shorter than 258 try every length up to this (else only up to 32, then code tops and in full). */
let parseLim = 32, parseLim0 = 32;

/** Re-parse each block [bounds] of p with its own statistics, keeping the best parse of each. */
function refine(data: Uint8Array, m: Matches, p: Parse, bounds: number[], iters: number, llCost: Float64Array, dCost: Float64Array): [Parse, number[]] {
  const ll = new Float64Array(286), dd = new Float64Array(30);
  // Map symbol boundaries to data offsets.
  const symToPos: number[] = [];
  {
    let pos = 0, k = 0;
    for (let i = 0; i <= p.n; i++) {
      while (k < bounds.length && bounds[k] === i) { symToPos.push(pos); k++; }
      if (i < p.n) pos += p.dist[i] === 0 ? 1 : p.lit[i];
    }
  }
  const fin: Parse = { lit: new Uint16Array(data.length + 1), dist: new Uint16Array(data.length + 1), n: 0 };
  const finBounds = [0];
  for (let b = 0; b + 1 < symToPos.length; b++) {
    const s = symToPos[b], e = symToPos[b + 1];
    if (e <= s) continue;
    histograms(p, bounds[b], bounds[b + 1], ll, dd);
    let bb = blockBits(ll, dd);
    const startN = fin.n;
    let bestLit = p.lit.subarray(bounds[b], bounds[b + 1]), bestDist = p.dist.subarray(bounds[b], bounds[b + 1]);
    costsFrom(ll, dd, llCost, dCost);
    for (let it = 0; it < iters; it++) {
      const q: Parse = { lit: new Uint16Array(e - s + 1), dist: new Uint16Array(e - s + 1), n: 0 };
      optimalParse(data, m, s, e, llCost, dCost, q);
      histograms(q, 0, q.n, ll, dd);
      const bits = blockBits(ll, dd);
      if (bits < bb) { bb = bits; bestLit = q.lit.subarray(0, q.n); bestDist = q.dist.subarray(0, q.n); }
      costsFrom(ll, dd, llCost, dCost);
    }
    fin.lit.set(bestLit, startN); fin.dist.set(bestDist, startN); fin.n = startN + bestLit.length;
    finBounds.push(fin.n);
  }
  return [fin, finBounds];
}

/**
 * Smallest zlib stream of `data` over several parse starts (each a patch of `o`: greedyMin, seed, iters, rounds, ...),
 * all on the same matches. The first variant is `o` itself. Deterministic: no clock, fixed list.
 */
export function bestDeflate(data: Uint8Array, o: DeflateOpts, m?: Matches, variants: Partial<DeflateOpts>[] = []): Uint8Array {
  m ??= findMatches(data, o.chain, o.nice, o.probes);
  let best = zdeflate(data, o, m);
  for (const v of variants) {
    const z = zdeflate(data, { ...o, ...v }, m);
    if (z.length < best.length) best = z;
  }
  return best;
}


// ---- WebAssembly hot loops (wasm/hot.ts compiled to wasm/hot.wasm) ----
const wasmMod = new WebAssembly.Module(readFileSync(new URL('./wasm/hot.wasm', import.meta.url)));
const wasm = new WebAssembly.Instance(wasmMod, { env: { abort: () => { throw new Error('wasm abort'); } } }).exports as unknown as {
  memory: WebAssembly.Memory;
  findMatches: (...a: number[]) => number;
  parseDP: (...a: number[]) => void;
};
// Layout of the current image in linear memory (set by findMatches, used by optimalParse).
let L = { data: 0, off: 0, len: 0, dist: 0, lit: 0, lenC: 0, dTab: 0, tops: 0, cost: 0, from: 0, src: null as Uint8Array | null };
function ensureMem(bytes: number): void {
  const have = wasm.memory.buffer.byteLength;
  if (bytes > have) wasm.memory.grow(Math.ceil((bytes - have) / 65536));
}
const al = (x: number): number => (x + 15) & ~15;

export function findMatches(data: Uint8Array, chain: number, nice: number, probes: number[] = [], chain3 = 0, per = 4): Matches {
  const n = data.length;
  for (let cap = Math.max(1024, n * 2); ; cap *= 2) {
    let p = 1024;
    const take = (b: number): number => { const r = p; p = al(p + b); return r; };
    const dataP = take(n + 16), same = take(2 * n + 4), off = take(4 * n + 8);
    const head = take(4 << 16), head2 = take(4 << 16), prev = take(4 * WSIZE), prev2 = take(4 * WSIZE);
    const head3 = take(4 << 16), prev3 = take(4 * WSIZE), same4 = take(chain3 > 0 ? 2 * n + 4 : 16);
    const nt = 4 * chain + 8 + probes.length + chain3, tl = take(4 * nt), td = take(4 * nt), pr = take(4 * probes.length + 4);
    const lit = take(256 * 8), lenC = take(259 * 8), dTab = take(60 * 8), tops = take(4 * 32);
    const cost = take(8 * (n + 1) + 32), from = take(4 * (n + 1) + 16);
    const len = take(2 * cap), dist = take(2 * cap);
    ensureMem(p);
    const buf = wasm.memory.buffer;
    new Uint8Array(buf, dataP, n + 16).fill(0).set(data);
    new Int32Array(buf, pr, probes.length).set(probes);
    const cnt = wasm.findMatches(dataP, n, chain, nice, pr, probes.length, same, off, len, dist, cap, head, head2, prev, prev2, tl, td, head3, prev3, chain3, same4, per);
    if (cnt < 0) continue;
    L = { data: dataP, off, len, dist, lit, lenC, dTab, tops, cost, from, src: data };
    return { off: new Int32Array(buf, off, n + 1), len: new Uint16Array(buf, len, cnt), dist: new Uint16Array(buf, dist, cnt) };
  }
}

function optimalParse(data: Uint8Array, m: Matches, s: number, e: number, llCost: Float64Array, dCost: Float64Array, out: Parse): void {
  if (L.src !== data) throw new Error('optimalParse: matches not in wasm memory');
  const n = e - s;
  const buf = wasm.memory.buffer;
  new Float64Array(buf, L.lit, 256).set(llCost.subarray(0, 256));
  const lenCost = new Float64Array(buf, L.lenC, 259);
  for (let l = 3; l <= 258; l++) { const c = LEN_CODE[l]; lenCost[l] = llCost[257 + c] + LEN_EXTRA[c]; }
  const dTab = new Float64Array(buf, L.dTab, 60);
  for (let c = 0; c < 30; c++) { dTab[c] = dCost[c]; dTab[30 + c] = DIST_EXTRA[c]; }
  const LIM = 32;
  const T0 = BUCKET_TOPS.findIndex((l) => l > LIM);
  const tops = new Int32Array(buf, L.tops, 32);
  for (let t = T0; t < BUCKET_TOPS.length; t++) tops[t - T0] = BUCKET_TOPS[t];
  wasm.parseDP(L.data, L.off, L.len, L.dist, s, e, L.lit, L.lenC, L.dTab, L.tops, BUCKET_TOPS.length - T0, parseLim0, L.cost, L.from, parseLim);
  const from = new Uint32Array(buf, L.from, n + 1);
  let cntSyms = 0;
  for (let j = n; j > 0; j -= from[j] & 0xffff) cntSyms++;
  const st = out.n;
  let w = st + cntSyms;
  for (let j = n; j > 0;) {
    const f = from[j], l = f & 0xffff, fd = f >>> 16;
    w--;
    if (fd === 0) { out.lit[w] = data[s + j - 1]; out.dist[w] = 0; }
    else { out.lit[w] = l; out.dist[w] = fd; }
    j -= l;
  }
  out.n = st + cntSyms;
}

/** Symbol counts of a greedy parse over the cached matches (longest match when at least `min` long). */
function greedyStats(data: Uint8Array, m: Matches, ll: Float64Array, dd: Float64Array, min: number): void {
  ll.fill(0); dd.fill(0);
  const n = data.length;
  for (let i = 0; i < n;) {
    const b = m.off[i + 1];
    const l = b > m.off[i] ? Math.min(m.len[b - 1], n - i) : 0;
    if (l >= min) { ll[257 + LEN_CODE[l]]++; dd[distCode(m.dist[b - 1])]++; i += l; }
    else { ll[data[i]]++; i++; }
  }
  ll[256] = 1;
}

export function zdeflate(data: Uint8Array, o: DeflateOpts, m?: Matches): Uint8Array {
  const n = data.length;
  parseLim = o.lim ?? 32; parseLim0 = o.lateLim0 ? 32 : o.lim0 ?? 32;
  m ??= findMatches(data, o.chain, o.nice, o.probes);
  const llCost = new Float64Array(286), dCost = new Float64Array(30);
  const mk = (): Parse => ({ lit: new Uint16Array(n + 1), dist: new Uint16Array(n + 1), n: 0 });
  const ll = new Float64Array(286), dd = new Float64Array(30);
  // Initial costs: the statistics of a greedy parse that ignores short matches (on photo-like RGB data this starts
  // the iteration nearer a good optimum), or roughly the fixed code with cheaper matches.
  if (o.greedyMin) { greedyStats(data, m, ll, dd, o.greedyMin); costsFrom(ll, dd, llCost, dCost); }
  else {
    for (let i = 0; i < 286; i++) llCost[i] = i < 256 ? 8 : 7;
    for (let i = 0; i < 30; i++) dCost[i] = 5;
  }
  // Deterministic perturbation of the starting costs (multi-start): the iterated parse is chaotic in its start.
  if (o.seed) {
    let x = o.seed >>> 0;
    const r = (): number => { x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return x / 4294967296 * 2 - 1; };
    for (let i = 0; i < 286; i++) llCost[i] *= 1 + 0.15 * r();
    for (let i = 0; i < 30; i++) dCost[i] *= 1 + 0.15 * r();
  }
  let bestBits = Infinity;
  // Two parse buffers: the best so far and the one being written.
  let best = mk(), q = mk();
  for (let it = 0; it < o.iters; it++) {
    q.n = 0;
    optimalParse(data, m, 0, n, llCost, dCost, q);
    histograms(q, 0, q.n, ll, dd);
    const bits = blockBits(ll, dd);
    if (bits < bestBits) { bestBits = bits; const t = best; best = q; q = t; }
    costsFrom(ll, dd, llCost, dCost);
  }
  let p = best;
  q = null as unknown as Parse;
  // Split, then refine each block with its own statistics.
  const bounds = splitBlocks(p, o.minSyms ?? 512);
  parseLim0 = o.lim0 ?? 32;
  let [fin, finBounds] = refine(data, m, p, bounds, o.blockIters, llCost, dCost);
  for (let r = 0; r < (o.rounds ?? 0); r++) {
    const b2 = splitBlocks(fin, o.minSyms ?? 512, finBounds);
    [fin, finBounds] = refine(data, m, fin, b2, o.roundIters ?? 1, llCost, dCost);
  }
  (globalThis as any).__P = { fin, finBounds, llCost, dCost };
  const bw = new BitWriter();
  bw.write(0x78, 8); bw.write(0xda, 8);
  for (let b = 0; b + 1 < finBounds.length; b++) writeBlock(bw, fin, finBounds[b], finBounds[b + 1], b + 2 === finBounds.length);
  if (finBounds.length === 1) { bw.write(1, 1); bw.write(1, 2); bw.write(0, 7); }
  const body = bw.finish();
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  const a = adler32(data);
  out[body.length] = a >>> 24; out[body.length + 1] = a >>> 16; out[body.length + 2] = a >>> 8; out[body.length + 3] = a;
  return out;
}
