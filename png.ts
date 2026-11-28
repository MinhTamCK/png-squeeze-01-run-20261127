// PNG reading/writing, filters and colour-type forms. Node built-ins only.
import { inflateSync } from 'node:zlib';

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(b: Uint8Array, s: number, e: number): number {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(b: Uint8Array): number {
  let a = 1, s = 0;
  const n = b.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(n, i + 3800);
    for (; i < end; i++) { a += b[i]; s += a; }
    a %= 65521; s %= 65521;
  }
  return ((s << 16) | a) >>> 0;
}

export interface Image { width: number; height: number; rgba: Uint8Array }

/** Decode any 8-bit non-interlaced PNG (the inputs are colour type 6) to RGBA. */
export function decode(buf: Uint8Array): Image {
  let p = 8;
  let width = 0, height = 0, ct = 0;
  const idat: Uint8Array[] = [];
  let plte: Uint8Array | null = null, trns: Uint8Array | null = null;
  while (p < buf.length) {
    const len = ((buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]) >>> 0;
    const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    const d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
      height = ((d[4] << 24) | (d[5] << 16) | (d[6] << 8) | d[7]) >>> 0;
      ct = d[9];
      if (d[8] !== 8 || d[12] !== 0) throw new Error('unsupported png');
    } else if (type === 'IDAT') idat.push(d);
    else if (type === 'PLTE') plte = d;
    else if (type === 'tRNS') trns = d;
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const ch = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[ct];
  const raw = new Uint8Array(inflateSync(Buffer.concat(idat)));
  const stride = width * ch;
  const s = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? s[o + x - ch] : 0;
      const b = y > 0 ? s[o - stride + x] : 0;
      const c = x >= ch && y > 0 ? s[o - stride + x - ch] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) v += paeth(a, b, c);
      s[o + x] = v;
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    let r = 0, g = 0, b = 0, a = 255;
    if (ct === 6) { r = s[i * 4]; g = s[i * 4 + 1]; b = s[i * 4 + 2]; a = s[i * 4 + 3]; }
    else if (ct === 2) { r = s[i * 3]; g = s[i * 3 + 1]; b = s[i * 3 + 2]; }
    else if (ct === 0) { r = g = b = s[i]; }
    else if (ct === 4) { r = g = b = s[i * 2]; a = s[i * 2 + 1]; }
    else { const k = s[i]; r = plte![k * 3]; g = plte![k * 3 + 1]; b = plte![k * 3 + 2]; a = trns && k < trns.length ? trns[k] : 255; }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
  }
  return { width, height, rgba };
}

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Filter one row of `cur` (prev may be null) with type t into out[0..stride). */
export function filterRow(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array, o: number): void {
  const n = cur.length;
  if (t === 0 || (prev === null && t === 2)) { out.set(cur, o); return; }
  if (t === 1 || (prev === null && t === 4)) {
    for (let i = 0; i < n; i++) out[o + i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (t === 2) { for (let i = 0; i < n; i++) out[o + i] = cur[i] - prev![i]; return; }
  if (t === 3) {
    for (let i = 0; i < n; i++) out[o + i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
    return;
  }
  const pv = prev!;
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = pv[i], c = i >= bpp ? pv[i - bpp] : 0;
    out[o + i] = cur[i] - paeth(a, b, c);
  }
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const n = data.length;
  out[0] = n >>> 24; out[1] = n >>> 16; out[2] = n >>> 8; out[3] = n;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const c = crc32(out, 4, 8 + n);
  out[8 + n] = c >>> 24; out[9 + n] = c >>> 16; out[10 + n] = c >>> 8; out[11 + n] = c;
  return out;
}

export interface Form { ct: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; name: string }

export function encodePng(width: number, height: number, form: Form, zlib: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr[0] = width >>> 24; ihdr[1] = width >>> 16; ihdr[2] = width >>> 8; ihdr[3] = width;
  ihdr[4] = height >>> 24; ihdr[5] = height >>> 16; ihdr[6] = height >>> 8; ihdr[7] = height;
  ihdr[8] = 8; ihdr[9] = form.ct;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlib), chunk('IEND', new Uint8Array(0)));
  return new Uint8Array(Buffer.concat(parts));
}

export function chunkOverhead(form: Form): number {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

/** All lossless forms worth trying for this image. */
export function formsOf(rgba: Uint8Array): Form[] {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const forms: Form[] = [];
  if (!many) {
    const cols = [...counts.keys()].map((w) => {
      const b = new Uint8Array(Uint32Array.of(w).buffer);
      return { w, r: b[0], g: b[1], b: b[2], a: b[3], cnt: counts.get(w)! };
    });
    const lum = (c: typeof cols[0]) => 299 * c.r + 587 * c.g + 114 * c.b;
    const orders: [string, (x: typeof cols[0], y: typeof cols[0]) => number][] = [
      ['count', (x, y) => y.cnt - x.cnt || x.w - y.w],
      ['lum', (x, y) => lum(x) - lum(y) || x.w - y.w],
    ];
    for (const [name, cmp] of orders) {
      const e = [...cols].sort((x, y) => {
        const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
        if (tx !== ty) return tx - ty;
        return cmp(x, y);
      });
      forms.push(paletteForm(u32, e, 'pal-' + name));
    }
    // Order by first appearance in scan order: groups colours that appear together.
    const firstSeen: typeof cols = [];
    const seen = new Set<number>();
    const byW = new Map(cols.map((c) => [c.w, c]));
    for (let i = 0; i < n; i++) { const w = u32[i]; if (!seen.has(w)) { seen.add(w); firstSeen.push(byW.get(w)!); } }
    const fs = [...firstSeen.filter((c) => c.a !== 255), ...firstSeen.filter((c) => c.a === 255)];
    forms.push(paletteForm(u32, fs, 'pal-first'));
    if (!grey) return forms;
  }
  // Transparent key detection.
  let key = -1, keyOk = !opaque;
  if (!opaque) {
    for (let d = 0; d < rgba.length && keyOk; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) { keyOk = false; break; }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (key === -1) key = v; else if (key !== v) keyOk = false;
    }
    if (keyOk) for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) { keyOk = false; break; }
    }
  }
  let ct: number, trns: Uint8Array | null = null;
  if (grey) { ct = opaque || keyOk ? 0 : 4; if (keyOk) trns = Uint8Array.of(0, key); }
  else { ct = opaque || keyOk ? 2 : 6; if (keyOk) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 255, 0, key & 255); }
  const ch = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[ct];
  let samples: Uint8Array;
  if (ct === 6) samples = rgba;
  else {
    samples = new Uint8Array(n * ch);
    for (let i = 0; i < n; i++) {
      const d = i * 4, s = i * ch;
      if (ct === 0) samples[s] = rgba[d];
      else if (ct === 4) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 3]; }
      else { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; }
    }
  }
  forms.push({ ct, bpp: ch, samples, plte: null, trns, name: 'ct' + ct });
  if (ct === 6) {
    // Zero the colour of fully transparent pixels? Not allowed: their colour must be kept exactly.
  }
  return forms;
}

function paletteForm(u32: Uint32Array, e: { w: number; r: number; g: number; b: number; a: number }[], name: string): Form {
  const idx = new Map<number, number>();
  const plte = new Uint8Array(e.length * 3);
  let nt = 0;
  e.forEach((c, i) => {
    idx.set(c.w, i);
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) nt = i + 1;
  });
  const trns = nt ? Uint8Array.from(e.slice(0, nt), (c) => c.a) : null;
  const samples = new Uint8Array(u32.length);
  for (let i = 0; i < u32.length; i++) samples[i] = idx.get(u32[i])!;
  return { ct: 3, bpp: 1, samples, plte, trns, name };
}
