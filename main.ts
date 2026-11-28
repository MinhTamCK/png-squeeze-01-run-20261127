// png-squeeze entry: re-encode each screenshot losslessly as small as possible.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decode, encodePng, formsOf, chunkOverhead } from './png.ts';
import type { Form } from './png.ts';
import { filtered } from './filter.ts';
import type { Choice } from './filter.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const VERBOSE = !!process.env.SQUEEZE_VERBOSE;

function squeeze(buf: Uint8Array): Uint8Array {
  const img = decode(buf);
  const { width, height } = img;
  const forms = formsOf(img.rgba);
  const cands: { form: Form; choice: Choice; raw: Uint8Array; z: number }[] = [];
  for (const form of forms) {
    const choices: Choice[] = form.ct === 3 ? [0, 1, 2, 4, 'minsum', 'brute'] : [0, 1, 2, 3, 4, 'minsum', 'entropy', 'brute'];
    for (const choice of choices) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(raw, { level: 9, memLevel: 9 }).length + chunkOverhead(form);
      cands.push({ form, choice, raw, z });
      if (VERBOSE) console.error(form.name, choice, z);
    }
  }
  cands.sort((a, b) => a.z - b.z);
  const best = cands[0];
  let bestZ: Uint8Array = deflateSync(best.raw, { level: 9, memLevel: 9 });
  for (const strategy of [1, 2, 3]) {
    const z = deflateSync(best.raw, { level: 9, memLevel: 9, strategy });
    if (z.length < bestZ.length) bestZ = z;
  }
  return encodePng(width, height, best.form, new Uint8Array(bestZ.buffer, bestZ.byteOffset, bestZ.length));
}

for (const id of readdirSync(I).sort()) {
  const out = squeeze(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
  if (VERBOSE) console.error(id, out.length);
}
