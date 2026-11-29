// AssemblyScript: hot loops of the deflate (match finding, optimal-parse DP). All buffers live in linear memory
// laid out by the caller (deflate.ts); pointers are byte offsets. Compiled to hot.wasm (see build in README).

const WSIZE: i32 = 32768;
const WMASK: i32 = WSIZE - 1;
const HBITS: i32 = 16;
const MAXLEN: i32 = 258;
const LONG3: i32 = 12;

// same[i] (u16): how many following bytes equal data[i] (capped at 65535).
function fillSame(data: usize, same: usize, n: i32): void {
  store<u16>(same + (<usize>n << 1), 0);
  if (n >= 1) store<u16>(same + (<usize>(n - 1) << 1), 0);
  for (let i = n - 2; i >= 0; i--) {
    let v: i32 = 0;
    if (load<u8>(data + i) == load<u8>(data + i + 1)) {
      v = <i32>load<u16>(same + (<usize>(i + 1) << 1)) + 1;
      if (v > 65535) v = 65535;
    }
    store<u16>(same + (<usize>i << 1), <u16>v);
  }
}

@inline function extend(data: usize, p: i32, i: i32, l: i32, maxl: i32): i32 {
  // Compare 16 bytes at a time (SIMD), then 8, then bytes.
  while (l + 16 <= maxl) {
    const m = i8x16.bitmask(i8x16.eq(v128.load(data + p + l), v128.load(data + i + l)));
    if (m != 0xffff) return l + <i32>ctz(~m & 0xffff);
    l += 16;
  }
  while (l + 8 <= maxl) {
    const x = load<u64>(data + p + l) ^ load<u64>(data + i + l);
    if (x != 0) return l + <i32>(ctz(x) >> 3);
    l += 8;
  }
  while (l < maxl && load<u8>(data + p + l) == load<u8>(data + i + l)) l++;
  return l;
}

@inline function sameAt(same: usize, i: i32): i32 { return <i32>load<u16>(same + (<usize>i << 1)); }

/** Returns the number of matches written, or -1 when `cap` is too small. data must have 8 spare bytes. */
export function findMatches(
  data: usize, n: i32, chain: i32, nice: i32, probes: usize, np: i32,
  same: usize, off: usize, len: usize, dist: usize, cap: i32,
  head: usize, head2: usize, prev: usize, prev2: usize, tl: usize, td: usize,
  head3: usize, prev3: usize, chain3: i32, same4: usize, per: i32,
): i32 {
  if (chain3 > 0) {
    // same4[i]: for how many positions from i on data[j] == data[j + per] (a run of one pixel of `per` bytes), capped.
    for (let i = n - 1; i >= 0; i--) {
      let v: i32 = 0;
      if (i + per < n && load<u8>(data + i) == load<u8>(data + i + per)) {
        v = <i32>load<u16>(same4 + (<usize>(i + 1) << 1)) + 1;
        if (v > 65535) v = 65535;
      }
      store<u16>(same4 + (<usize>i << 1), <u16>v);
    }
  }
  memory.fill(head3, 0xff, 4 << HBITS);
  memory.fill(prev3, 0, 4 * WSIZE);
  fillSame(data, same, n);
  memory.fill(head, 0xff, 4 << HBITS);
  memory.fill(head2, 0xff, 4 << HBITS);
  memory.fill(prev, 0, 4 * WSIZE);
  memory.fill(prev2, 0, 4 * WSIZE);
  let cnt: i32 = 0;
  let inheritLen: i32 = 0, inheritDist: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    store<i32>(off + (<usize>i << 2), cnt);
    if (cnt + 300 > cap) return -1;
    if (i + 3 > n) continue;
    const key: u32 = (<u32>load<u8>(data + i) << 16) | (<u32>load<u8>(data + i + 1) << 8) | <u32>load<u8>(data + i + 2);
    const h = <i32>((key * 0x9e3779b1) >>> (32 - HBITS));
    const sameI = sameAt(same, i);
    const s: u32 = sameI > 300 ? 300 : <u32>sameI;
    const h2 = <i32>(((key ^ (s << 24) ^ (s >> 8 << 20)) * 0x85ebca6b) >>> (32 - HBITS));
    const maxl: i32 = n - i < MAXLEN ? n - i : MAXLEN;
    // A third chain keyed on the next LONG3 bytes: only candidates for a long match, walked deeper (chain3) than the
    // 3-byte chains, which drown in common pixels on text-heavy true-colour images.
    let h3: i32 = -1;
    if (chain3 > 0 && i + LONG3 <= n) {
      const r4 = <i32>load<u16>(same4 + (<usize>i << 1));
      const k = load<u64>(data + i) * 0x9e3779b97f4a7c15 ^ <u64>load<u32>(data + i + 8) * 0xc2b2ae3d27d4eb4f ^ <u64>(r4 > 300 ? 300 : r4) * 0xff51afd7ed558ccd;
      h3 = <i32>((k ^ (k >> 29)) * 0x165667b19e3779f9 >> (64 - HBITS));
    }
    if (inheritLen > 0) {
      inheritLen--;
      if (inheritLen >= 3 && inheritLen <= maxl) {
        store<u16>(len + (<usize>cnt << 1), <u16>inheritLen); store<u16>(dist + (<usize>cnt << 1), <u16>inheritDist); cnt++;
      }
    } else {
      let nt: i32 = 0, best: i32 = 2;
      const lim = i - WSIZE;
      const c0 = load<u8>(data + i);
      let best3: i32 = 0;
      if (h3 >= 0) {
        let p: i32 = load<i32>(head3 + (<usize>h3 << 2));
        let steps: i32 = chain3;
        let pbest: i32 = LONG3 - 1;
        while (p > lim && p >= 0 && steps-- > 0) {
          if (load<u32>(data + p + pbest - 3) == load<u32>(data + i + pbest - 3) && load<u64>(data + p) == load<u64>(data + i)) {
            let l: i32 = 0;
            if (load<u8>(data + p) == c0) {
              const sp = sameAt(same, p);
              const r = (sp < sameI ? sp : sameI) + 1;
              l = r < maxl ? r : maxl;
            }
            l = extend(data, p, i, l, maxl);
            if (l > pbest) {
              pbest = l;
              store<i32>(tl + (<usize>nt << 2), l); store<i32>(td + (<usize>nt << 2), i - p); nt++;
              if (l >= maxl) break;
            }
          }
          const q = load<i32>(prev3 + (<usize>(p & WMASK) << 2));
          if (q >= p) break;
          p = q;
        }
        if (nt > 0) best3 = pbest;
      }
      for (let pass = 0; pass < 2 && best < maxl; pass++) {
        let p: i32 = pass == 0 ? load<i32>(head2 + (<usize>h2 << 2)) : load<i32>(head + (<usize>h << 2));
        const pv = pass == 0 ? prev2 : prev;
        let steps: i32 = pass == 0 ? chain : chain >> 4;
        let pbest: i32 = 2;
        while (p > lim && p >= 0 && steps-- > 0) {
          if (pbest >= 3
            ? load<u32>(data + p + pbest - 3) == load<u32>(data + i + pbest - 3) && load<u16>(data + p) == load<u16>(data + i)
            : ((load<u32>(data + p) ^ load<u32>(data + i)) & 0xffffff) == 0) {
            let l: i32 = 0;
            if (load<u8>(data + p) == c0) {
              const sp = sameAt(same, p);
              const r = (sp < sameI ? sp : sameI) + 1;
              l = r < maxl ? r : maxl;
            }
            l = extend(data, p, i, l, maxl);
            if (l > pbest) {
              pbest = l;
              store<i32>(tl + (<usize>nt << 2), l); store<i32>(td + (<usize>nt << 2), i - p); nt++;
              if (l >= maxl) break;
            }
          }
          const q = load<i32>(pv + (<usize>(p & WMASK) << 2));
          if (q >= p) break;
          p = q;
        }
        if (pbest > best) best = pbest;
      }
      if (best3 > best) best = best3;
      for (let k = 0; k < np && best < maxl; k++) {
        const d = load<i32>(probes + (<usize>k << 2));
        if (d > i || d >= WSIZE) continue;
        if (load<u8>(data + i - d + best) != load<u8>(data + i + best)) continue;
        const p = i - d;
        let l: i32 = 0;
        if (load<u8>(data + p) == c0) {
          const sp = sameAt(same, p);
          const r = (sp < sameI ? sp : sameI) + 1;
          l = r < maxl ? r : maxl;
        }
        l = extend(data, p, i, l, maxl);
        if (l >= 3) { store<i32>(tl + (<usize>nt << 2), l); store<i32>(td + (<usize>nt << 2), d); nt++; if (l > best) best = l; }
      }
      if (nt > 0) {
        for (let a = 1; a < nt; a++) {
          const L = load<i32>(tl + (<usize>a << 2)), D = load<i32>(td + (<usize>a << 2));
          let b = a - 1;
          while (b >= 0 && load<i32>(td + (<usize>b << 2)) > D) {
            store<i32>(tl + (<usize>(b + 1) << 2), load<i32>(tl + (<usize>b << 2)));
            store<i32>(td + (<usize>(b + 1) << 2), load<i32>(td + (<usize>b << 2)));
            b--;
          }
          store<i32>(tl + (<usize>(b + 1) << 2), L); store<i32>(td + (<usize>(b + 1) << 2), D);
        }
        let run: i32 = 2;
        for (let a = 0; a < nt; a++) {
          const L = load<i32>(tl + (<usize>a << 2));
          if (L > run) {
            run = L;
            store<u16>(len + (<usize>cnt << 1), <u16>run); store<u16>(dist + (<usize>cnt << 1), <u16>load<i32>(td + (<usize>a << 2))); cnt++;
          }
        }
      }
      if (best >= nice) { inheritLen = best; inheritDist = <i32>load<u16>(dist + (<usize>(cnt - 1) << 1)); }
    }
    store<i32>(prev + (<usize>(i & WMASK) << 2), load<i32>(head + (<usize>h << 2)));
    store<i32>(head + (<usize>h << 2), i);
    store<i32>(prev2 + (<usize>(i & WMASK) << 2), load<i32>(head2 + (<usize>h2 << 2)));
    store<i32>(head2 + (<usize>h2 << 2), i);
    if (h3 >= 0) {
      store<i32>(prev3 + (<usize>(i & WMASK) << 2), load<i32>(head3 + (<usize>h3 << 2)));
      store<i32>(head3 + (<usize>h3 << 2), i);
    }
  }
  store<i32>(off + (<usize>n << 2), cnt);
  return cnt;
}

@inline function distCode(d: i32): i32 {
  if (d <= 4) return d - 1;
  const b = 31 - clz(d - 1);
  return 2 * b + ((d - 1) >> (b - 1) & 1);
}

@inline function relax(cost: usize, from: usize, j: i32, c: f64, tag: u32): void {
  const cp = cost + (<usize>j << 3);
  if (c < load<f64>(cp)) { store<f64>(cp, c); store<u32>(from + (<usize>j << 2), tag); }
}

/**
 * Forward DP of the optimal parse over data[s, e). litCost: f64[256], lenCost: f64[259], dTab: f64[30]
 * (distance-code cost incl. extra bits), tops: i32[nt] bucket tops above LIM. Writes cost (f64) and from (u32:
 * length | distance << 16; a literal is 1 | 0). The all-lengths relaxation runs 4 lengths at a time in SIMD with the
 * same strict-less rule per position as the scalar loop, so the result is identical.
 */
export function parseDP(
  data: usize, off: usize, len: usize, dist: usize, s: i32, e: i32,
  litCost: usize, lenCost: usize, dTab: usize, tops: usize, ntops: i32, lim0: i32,
  cost: usize, from: usize, limEnd: i32,
): void {
  const n = e - s;
  for (let i = 0; i <= n; i++) store<f64>(cost + (<usize>i << 3), Infinity);
  store<f64>(cost, 0);
  for (let i: i32 = 0; i < n; i++) {
    const ci = load<f64>(cost + (<usize>i << 3));
    relax(cost, from, i + 1, ci + load<f64>(litCost + (<usize>load<u8>(data + s + i) << 3)), 1);
    const a = load<i32>(off + (<usize>(s + i) << 2)), b = load<i32>(off + (<usize>(s + i + 1) << 2));
    let lo: i32 = 3;
    for (let k = a; k < b; k++) {
      let hi = <i32>load<u16>(len + (<usize>k << 1));
      const d = <i32>load<u16>(dist + (<usize>k << 1));
      if (i + hi > n) hi = n - i;
      if (hi < lo) continue;
      const dc = distCode(d);
      const base = ci + load<f64>(dTab + (<usize>dc << 3)) + load<f64>(dTab + (<usize>(dc + 30) << 3));
      const dtag = <u32>d << 16;
      // A match cut short by its source (hi < 258) may need any end point; a maximal one only the code tops.
      const lim = hi < 258 ? limEnd : lim0;
      const top = hi > lim ? lim : hi;
      const vb = f64x2.splat(base);
      let l = lo;
      for (; l + 3 <= top; l += 4) {
        const cp = cost + (<usize>(i + l) << 3), lp = lenCost + (<usize>l << 3);
        const c0 = f64x2.add(vb, v128.load(lp)), c1 = f64x2.add(vb, v128.load(lp, 16));
        const o0 = v128.load(cp), o1 = v128.load(cp, 16);
        const m0 = f64x2.lt(c0, o0), m1 = f64x2.lt(c1, o1);
        if (v128.any_true(v128.or(m0, m1))) {
          v128.store(cp, v128.bitselect(c0, o0, m0));
          v128.store(cp, v128.bitselect(c1, o1, m1), 16);
          const fp = from + (<usize>(i + l) << 2);
          if (i64x2.extract_lane(m0, 0) != 0) store<u32>(fp, dtag | <u32>l);
          if (i64x2.extract_lane(m0, 1) != 0) store<u32>(fp, dtag | <u32>(l + 1), 4);
          if (i64x2.extract_lane(m1, 0) != 0) store<u32>(fp, dtag | <u32>(l + 2), 8);
          if (i64x2.extract_lane(m1, 1) != 0) store<u32>(fp, dtag | <u32>(l + 3), 12);
        }
      }
      for (; l <= top; l++) relax(cost, from, i + l, base + load<f64>(lenCost + (<usize>l << 3)), dtag | <u32>l);
      if (hi > lim) {
        for (let t = 0; t < ntops; t++) {
          const tl = load<i32>(tops + (<usize>t << 2));
          if (tl >= hi) break;
          if (tl < lo) continue;
          relax(cost, from, i + tl, base + load<f64>(lenCost + (<usize>tl << 3)), dtag | <u32>tl);
        }
        relax(cost, from, i + hi, base + load<f64>(lenCost + (<usize>hi << 3)), dtag | <u32>hi);
      }
      lo = hi + 1;
    }
  }
}
