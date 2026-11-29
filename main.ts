// png-squeeze entry: re-encode each screenshot losslessly as small as possible.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { decode, encodePng, formsOf, chunkOverhead, shadowForm } from './png.ts';
import type { Form } from './png.ts';
import { filtered, banded } from './filter.ts';
import { zdeflate, findMatches, bestDeflate } from './deflate.ts';
import type { Choice } from './filter.ts';
import { stackedForm } from './stack.ts';
import { lineForm } from './lines.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const VERBOSE = !!process.env.SQUEEZE_VERBOSE;
// Fixed work sizes (never the clock): about 11-16 s CPU for a set of 8 on one CPU here.
const BAND = 16, SCREEN_LEVEL = 6, BRUTE_LEVEL = 4, BRUTE_CTX = 32768;
const R = 2, RI = 1; // small inputs: two extra split/refine rounds (cheap); large inputs: one (time gate)
const SMALL = { chain: 1024, iters: 4, blockIters: 4, rounds: R, roundIters: RI }, LARGE = { chain: 384, iters: 3, blockIters: 4, rounds: 1, roundIters: RI };

const BIAS = 0.3;
// Match finder's third hash chain (12 bytes + pixel-run length): finds long repeats cheaply on true-colour images.
const CHAIN3 = 256;
const BPP3 = 3;
// Palette images: in the block refinement, maximal (258) matches also try every end length, not only code tops
// (-0.3% bytes on flat images; fewer block iterations pay for the time).
const PAL = { lim0: 258, lateLim0: true, iters: 2, blockIters: 2 };
const DEEP_Z = 90000, DEEP_CHAIN = 1024;
// After the greedy 16-row bands: re-choose each 4-row strip by zlib on the strip plus the next 8 rows (finer strips or
// more passes overfit zlib and lose on our encoder).
const PASSES: [number, number, number][] = [[4, 8, 0]];
// Bands vs a fixed or biased filtering within [-3%, +1%] by zlib: decided by a cheap run of our own encoder (chain 16,
// one iteration; nice must stay unbounded or the judge misranks UI captures).
const JUDGE = 1.01, JUDGE_LO = 0.97, JUDGE_CHAIN = 16, JUDGE_IT = 1;
const VARIANTS: number[] = [];
// Line-aligned 4-row groups (lines.ts): tries of (pair coverage of the palette, min count of a 4-pattern to get slots).
const LINE_TRIES = (process.env.LTRY ?? '0.97:8,0.97:32').split(',').map((t) => t.split(':').map(Number));
const STACK_K = 2, STACK_BANDS = [0, 16]; // 16: per band of rows, pairs at either phase or plain rows
// True-colour: finer splits and three split/re-parse rounds were smaller on every eval image (-0.1..-0.2%).
const TRUE_R = { rounds: 3, minSyms: 128 };
const ONE_R = { rounds: 3, minSyms: 64 };
const ONE_VARIANTS = [4, 8, 3, 0, 6].map((greedyMin) => ({ ...ONE_R, greedyMin })).concat([{ ...ONE_R, greedyMin: 0, seed: 7 }]);
const STACK_VARIANTS = 2; // greedy starts 4 and 8 on the stacked file; more starts gained ~0.01% for +15% CPU on s0
const ONE_SMALL = 1 << 19, ONE_LARGE = 1;
// Grey images: flat-window text levels on duplicate palette slots (see shadowForm); 0 = blocks after the identity slots.
const SHADOW = [0];

function squeeze(buf: Uint8Array): Uint8Array {
  const img = decode(buf);
  const { width, height } = img;
  const forms = formsOf(img.rgba);
  for (const place of SHADOW) { const f = shadowForm(img.rgba, width, height, place); if (f) forms.push(f); }
  const cands: { form: Form; choice: Choice; raw: Uint8Array | null; z: number }[] = [];
  let top = Infinity;
  for (const form of forms) {
    const choices: Choice[] = form.ct === 3 ? (form.name === 'pal-lum' || form.name.startsWith('pal-shadow') ? [0, 'brute'] : [0]) : [0, 'brute']; // 1, 2, 4 and entropy never won on any eval image
    for (const choice of choices) {
      const raw = filtered(form.samples, width, height, form.bpp, choice, BRUTE_LEVEL, BRUTE_CTX);
      const z = penal(form, deflateSync(raw, { level: SCREEN_LEVEL, memLevel: 9 }).length + chunkOverhead(form));
      // Keep filtered data only for the best so far and for brute-force trials (memory is tight).
      if (z < top) { top = z; for (const c of cands) if (c.choice !== 'brute') c.raw = null; }
      cands.push({ form, choice, raw: z <= top || choice === 'brute' ? raw : null, z });
      if (VERBOSE) console.error(form.name, choice, z);
    }
  }
  cands.sort((a, b) => a.z - b.z);
  // Banded filtering, built from the brute-force rows of the best true-colour form only (time is tight).
  const top0 = cands[0], seed = cands.find((c) => c.choice === 'brute' && c.form === top0.form);
  let biased: { form: Form; choice: Choice; raw: Uint8Array | null; z: number } | null = null;
  if (seed && seed.raw && (seed.form.bpp >= 3 || seed.form.ct === 0 || seed.form.name.startsWith('pal-shadow'))) {
    // Filter 0 beat the per-row brute force: also offer the biased brute rows (see below) to the bands.
    const zero = cands.find((c) => c.choice === 0 && c.form === seed.form);
    if (zero && zero.z < seed.z) {
      const r = filtered(seed.form.samples, width, height, seed.form.bpp, 'brute', 9, BRUTE_CTX, BIAS);
      biased = { form: seed.form, choice: 'brute', raw: r, z: penal(seed.form, deflateSync(r, { level: SCREEN_LEVEL, memLevel: 9 }).length + chunkOverhead(seed.form)) };
      if (VERBOSE) console.error(seed.form.name, 'bias0', biased.z);
    }
    const raw = banded(seed.form.samples, width, height, seed.form.bpp, seed.raw, BAND, 6, BRUTE_CTX, [0, 1, 2, 4], PASSES, biased ? [biased.raw!] : []);
    const z = penal(seed.form, deflateSync(raw, { level: SCREEN_LEVEL, memLevel: 9 }).length + chunkOverhead(seed.form));
    cands.push({ form: seed.form, choice: 'band', raw, z });
    if (VERBOSE) console.error(seed.form.name, 'band', z);
  }
  // The optimal parser favours brute-force filtering over what zlib ranks it: prefer it when close.
  let best = cands.find((c) => c.choice !== 'band')!;
  const brute = cands.find((c) => c.choice === 'brute' && c.form === best.form);
  const band = cands.find((c) => c.choice === 'band' && c.form === best.form);
  // Mixing filters by band breaks the long exact repeats a single fixed filter keeps (UI-heavy images), which the
  // optimal parser exploits better than zlib: take the bands over a fixed filter only on clear zlib evidence.
  // Pick without the bands first (fixed filter, brute force, or the biased brute force).
  if (brute && best.form.bpp >= 3 && brute.z <= best.z * 1.03) best = brute;
  // Filter 0 beat the per-row brute force: rows of text and flat UI repeat best unfiltered. Brute force again, but
  // let another filter take a row only when it is clearly (BIAS) smaller: the gradients and shadow edges.
  if (best.choice === 0 && biased && biased.form === best.form) { if (biased.z < best.z) best = biased; }
  else if (best.choice === 0 && brute && best.form.ct !== 3) {
    const raw = filtered(best.form.samples, width, height, best.form.bpp, 'brute', 9, BRUTE_CTX, BIAS);
    const z = deflateSync(raw, { level: SCREEN_LEVEL, memLevel: 9 }).length + chunkOverhead(best.form);
    if (VERBOSE) console.error(best.form.name, 'bias', z);
    if (z < best.z) best = { form: best.form, choice: 'brute', raw, z };
  }
  // Bands vs that pick. zlib misjudges what the optimal parser makes of mixed filters (UI-heavy alpha captures):
  // when close, judge both by a cheap run of our own encoder; else take the bands only on clear zlib evidence.
  if (band) {
    const margin = best === brute ? 1 : 0.985;
    if (JUDGE && best !== brute && band.z <= best.z * JUDGE && band.z >= best.z * JUDGE_LO) {
      const bpp = best.form.bpp, rl = width * bpp + 1;
      const po = { chain: JUDGE_CHAIN, nice: 1 << 20, iters: JUDGE_IT, blockIters: JUDGE_IT, rounds: 0, probes: [rl, 2 * rl, bpp, 2 * bpp, rl - bpp, rl + bpp, 3 * rl, 4 * rl, 5 * rl, 6 * rl, 7 * rl, 8 * rl], greedyMin: bpp >= 3 ? 8 : 0, minSyms: 512, lim: 258 };
      const c3 = bpp >= BPP3 ? CHAIN3 : 0;
      const a = zdeflate(band.raw!, po, findMatches(band.raw!, po.chain, po.nice, po.probes, c3, bpp)).length;
      const b = zdeflate(best.raw!, po, findMatches(best.raw!, po.chain, po.nice, po.probes, c3, bpp)).length;
      if (VERBOSE) console.error('judge band', a, 'vs', best.choice, b);
      if (a < b) best = band;
    } else if (band.z <= best.z * margin) best = band;
  }
  const raw = best.raw!;
  cands.length = 0;
  collect();
  const rl = width * best.form.bpp + 1, bpp = best.form.bpp;
  const small = raw.length <= 1 << 20;
  // Large but very compressible images (text-heavy) gain ~0.7% from a longer chain and are cheap to parse; others gain nothing.
  const o = { ...(small ? SMALL : best.z < DEEP_Z ? { ...LARGE, chain: DEEP_CHAIN } : LARGE), nice: 1 << 20, probes: [rl, 2 * rl, bpp, 2 * bpp, rl - bpp, rl + bpp, 3 * rl, 4 * rl, 5 * rl, 6 * rl, 7 * rl, 8 * rl], greedyMin: bpp >= 3 ? 8 : 0, minSyms: bpp === 1 ? 128 : 512, lim: 258, ...(best.form.ct === 3 && !best.form.name.startsWith('pal-shadow') ? PAL : {}), ...(bpp >= 3 ? TRUE_R : {}) };
  const chain3 = bpp >= BPP3 ? CHAIN3 : 0;
  const m = findMatches(raw, o.chain, o.nice, o.probes, chain3, bpp);
  // 1 byte per pixel (palette, grey): the iterated parse is chaotic in its start, so try several starts (greedy
  // statistics ignoring matches below 3..8, a perturbed start) with finer splits and extra split/re-parse rounds.
  let mine = bestDeflate(raw, o, m, bpp !== 1 ? [] : raw.length <= ONE_SMALL ? ONE_VARIANTS : ONE_VARIANTS.slice(0, ONE_LARGE));
  // Small inputs are cheap: also try other split granularities on the same matches, keep the smallest.
  if (small) for (const minSyms of VARIANTS) {
    const z = zdeflate(raw, { ...o, minSyms }, m);
    if (z.length < mine.length) mine = z;
  }
  let png = encodePng(width, height, best.form, new Uint8Array(mine.buffer, mine.byteOffset, mine.length));
  if (VERBOSE) console.error('pick', best.form.name, best.choice, best.z, '->', png.length);
  // Flat images: the stacked palette (rows in vertical pairs, see stack.ts); keep whichever file is smaller.
  if (best.form.ct === 3) {
    let stk: { st: NonNullable<ReturnType<typeof stackedForm>>; z: Uint8Array } | null = null;
    for (const band of STACK_BANDS) {
    const st = stackedForm(img.rgba, width, height, STACK_K, true, 0, band);
    if (!st) break;
    {
      const z = zdeflate(st.raw, o, findMatches(st.raw, o.chain, o.nice, o.probes, 0, 1));
      const p2 = encodePng(width, height, st.form, z);
      if (VERBOSE) console.error('stack', st.info, p2.length);
      if (p2.length < png.length) { png = p2; stk = { st, z }; }
    }
    }
    for (const [pc, m4] of LINE_TRIES) {
      const st = lineForm(img.rgba, width, height, 16, pc, m4);
      if (!st) break;
      const z = zdeflate(st.raw, o, findMatches(st.raw, o.chain, o.nice, o.probes, 0, 1));
      const p2 = encodePng(width, height, st.form, z);
      if (VERBOSE) console.error('lines', st.info, p2.length);
      if (p2.length < png.length) { png = p2; stk = { st, z }; }
    }
    // A stacked/lines file won: try the other parse starts on it too (as bestDeflate does for plain 1-byte forms).
    if (stk && STACK_VARIANTS > 0) {
      const { st } = stk; let z = stk.z;
      const sm = findMatches(st.raw, o.chain, o.nice, o.probes, 0, 1);
      for (const v of ONE_VARIANTS.slice(0, STACK_VARIANTS)) { const y = zdeflate(st.raw, { ...o, ...v }, sm); if (y.length < z.length) z = y; }
      if (z !== stk.z) png = encodePng(width, height, st.form, z);
    }
  }
  return png;
}

// zlib over-rates the shadow form when it is close (its final optimal parse gains less than the identity form's):
// it must win the screen by SHADOW_MARGIN.
const SHADOW_MARGIN = 0.01;
function penal(form: Form, z: number): number { return form.name.startsWith('pal-shadow') ? Math.round(z * (1 + SHADOW_MARGIN)) : z; }

function collect(): void { (globalThis as { gc?: () => void }).gc?.(); }

function run(): void {
for (const id of readdirSync(I).sort()) {
  const out = squeeze(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
  if (VERBOSE) console.error(id, out.length);
  collect();
}
}

// Memory is capped at 512 MB and this work makes large short-lived buffers: run under --expose-gc so garbage can
// be collected between images. Falls back to running here if the child cannot be started.
if (typeof (globalThis as { gc?: unknown }).gc === 'function') run();
else {
  const r = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url)], { stdio: 'inherit' });
  if (r.error || r.status !== 0) run();
}
