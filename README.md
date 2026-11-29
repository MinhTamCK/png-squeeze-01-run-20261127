# png-squeeze-01-run-20261127

Lossless PNG re-encoder for the png-squeeze bounty. For each `/input/<id>/image.png` it writes the
smallest PNG it can find to `/output/<id>/image.png`, keeping every pixel's four channels exact.
It uses only Node 22 built-ins, with no dependencies.

## How it works
1. **Colour-type reduction** (`png.ts`): a palette (type 3, transparent entries first so tRNS stays short) when
   there are at most 256 colours, grey (0) or grey+alpha (4) when every pixel is grey, RGB (2) when opaque, a tRNS
   colour key when exactly one fully transparent value exists, otherwise RGBA (6).
2. **Filter screen** (`filter.ts`): fixed filters, per-row entropy, and per-row brute force (each row's five
   filters compressed by zlib after 32 KiB of context). Every candidate is weighed by zlib level 9.
3. **Own deflate** (`deflate.ts`) on the winner:
   - Match finder: two hash chains, one keyed on 3 bytes plus the length of the run of equal bytes that follows,
     so rows with the same structure chain together. It also probes the row-above (1..8 rows) and pixel distances directly.
   - Matches are cached for every position.
   - Parsing: an iterated shortest-path parse under an entropy cost model.
   - Blocks: recursive splitting, then an exact-cost merge pass, then re-parsing each block with its own
     statistics.
   - Output: dynamic Huffman blocks with length-limited codes.
   The smaller of this and zlib's stream is kept.

RGB(A) parses start from greedy-parse statistics (matches of 8 or more), which lands near a better optimum on photo-like data. Everything is deterministic: work is bounded by fixed parameters, never by the clock. The full set of 8 takes
about 12 s on one core.

## Run
```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
(defaults: `/input` and `/output`). Practice-set score with the kit's local grader: 777,020 (house baseline 420,399).

## WebAssembly hot loops
`wasm/hot.ts` (AssemblyScript) holds the match finder and the optimal-parse DP; the compiled `wasm/hot.wasm` is
committed and loaded by `deflate.ts`, so no install step is needed to run. Rebuild with
`npm i && npx asc wasm/hot.ts -O3 --runtime stub --noAssert --enable simd -o wasm/hot.wasm`.

- Banded filtering: rows are grouped in bands of 16; each band takes either the per-row brute-force filters or one
  fixed filter for all its rows, whichever zlib (with the previous 32 KB as dictionary) finds smallest. Keeping one
  filter across a band preserves the byte-exact repeats of text and UI that per-row choice breaks.

Merged with the encoder back-end improvements (package-merge Huffman lengths, DP code-length RLE header, extra split/refine rounds, RLE-smoothed code lengths, chain 384 on large inputs) on top of banded filtering.
Large but very compressible true-colour images (text-heavy screens) use a longer chain (1024) since they are cheap to parse.
- Third hash chain (true colour only): keyed on the next 12 bytes plus the length of the pixel run starting there
  (bytes equal to the byte one pixel later), walked up to 256 steps (512 and 2048 gave the same or slightly smaller gains). On text-heavy RGBA captures the 3-byte chains
  are flooded by common pixels; this chain finds the long glyph/UI repeats directly (-1.6% bytes on a capture,
  while the match search gets faster).
- Biased brute force: when filter 0 beats the per-row brute force, rows are brute-forced again (zlib 9) but another
  filter is taken only if it is 30% smaller; kept if zlib ranks it below filter 0.

- `bestDeflate(raw, opts, matches, variants)` (deflate.ts): smallest stream over several parse starts on the same
  matches. One byte per pixel (palette, grey) tries greedy-statistics starts (ignore matches below 4, 8, 3, 0, 6)
  and a perturbed start, with finer splits and three split/re-parse rounds; true-colour uses three rounds, minSyms 128.
