import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import init, { gaussian_tile_bins } from '../../pkg/three_wasm_rust.js';
import { root, sha256 } from './ply-parser.ts';

// Run once in a fresh process per build to compare WASM linear memory capacity.
const wasm = await readFile(new URL('pkg/three_wasm_rust_bg.wasm', root));
const { memory } = await init({ module_or_path: wasm });
const scenario = process.argv[2] ?? 'overlap';
assert.ok(['overlap', 'sparse', 'visible'].includes(scenario));
const overlap = scenario === 'overlap';
const count = overlap ? 4 : 1_000_000;
const side = overlap ? 1000 : 2, tileCount = side * side;
const ids = Uint32Array.from({ length: count }, (_, i) => count - 1 - i);
const centers = new Float32Array(2 * count).fill(overlap ? side / 2 : .5);
const extents = new Float32Array(centers.length).fill(overlap ? side / 2 : .25);
if (scenario === 'sparse') {
  for (let id = 0; id < count; id++) if (id % 1000 !== 0) centers[id * 2] = -2;
}
const initialBytes = memory.buffer.byteLength;
const bins = gaussian_tile_bins(centers, extents, ids, side, side, 1);
const finalBytes = memory.buffer.byteLength;
const hits = scenario === 'sparse' ? ids.filter(id => id % 1000 === 0) : ids;
const entries = bins.subarray(tileCount + 1);
assert.equal(entries.length, hits.length * (overlap ? tileCount : 1));
assert.equal(bins[0], 0);
for (let tile = 1; tile <= tileCount; tile++) {
  assert.equal(bins[tile], overlap ? tile * hits.length : hits.length);
}
for (let i = 0; i < entries.length; i++) assert.equal(entries[i], hits[i % hits.length]);
console.log(JSON.stringify({ wasmSha256: sha256(wasm), node: process.version, scenario, count, tileCount,
  references: entries.length, initialBytes, finalBytes, outputBytes: bins.byteLength,
  outputSha256: sha256(new Uint8Array(bins.buffer, bins.byteOffset, bins.byteLength)) }));
