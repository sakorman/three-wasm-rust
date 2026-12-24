import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import init, { gaussian_tile_depth_order } from '../pkg/three_wasm_rust.js';
import { GAUSSIAN_RASTER_UPLOAD_STRIDE, packGaussianRasterUpload, prepareGaussianRaster } from '../web/engine/index.ts';

await init({ module_or_path: await readFile(new URL('../pkg/three_wasm_rust_bg.wasm', import.meta.url)) });

const camera = {
  focalX: 96, focalY: 96, principalX: 128, principalY: 96,
  near: 1, far: 4, width: 256, height: 192,
};

function repeatedCovariance(): Float32Array {
  return new Float32Array([
    .04, 0, 0, .04, 0, .25,
    .04, 0, 0, .04, 0, .25,
    .04, 0, 0, .04, 0, .25,
    .04, 0, 0, .04, 0, .25,
  ]);
}

test('Gaussian preparation keeps source IDs while compacting, clipping and tiling a camera view', () => {
  const centers = new Float32Array([0, 0, .8, .1, 0, 2, 0, 0, 4.5, 10, 0, 2]);
  const covariances = repeatedCovariance(), opacities = new Float32Array([.5, .8, .7, .9]);
  const colors = new Float32Array([.1, .2, .3, .4, .5, .6, .7, .8, .9, .9, .8, .7]);
  const savedCenters = centers.slice(), savedCovariances = covariances.slice(), savedOpacities = opacities.slice(), savedColors = colors.slice();
  const prepared = prepareGaussianRaster({
    centers, covariances, opacities, colors, cutoff: .1, camera, filterVariance: .25, tileSize: 16,
    clipPlane: { normal: new Float32Array([0, 0, -1]), offset: -1 },
  });

  assert.deepEqual(Array.from(prepared.originalIds), [2, 1, 0]);
  assert.deepEqual(Array.from(prepared.depths), [4.5, 2, Math.fround(.8)]);
  assert.equal(prepared.screenCenters.length, 6);
  assert.equal(prepared.screenCovariances.length, 9);
  assert.equal(prepared.opacities.length, 3);
  assert.deepEqual(prepared.colors, new Float32Array([.7, .8, .9, .4, .5, .6, .1, .2, .3]));
  assert.equal(prepared.halfExtents.length, 6);
  assert.ok(prepared.clipCoefficients);
  assert.ok(prepared.clipCoefficients[2] > 0 && prepared.clipCoefficients[5] > 0 && prepared.clipCoefficients[8] < 0);
  assert.ok(prepared.opacities[0] < .7, 'screen filtering should compensate the peak opacity');
  assert.ok(prepared.tiles);
  const tileCount = prepared.tiles.columns * prepared.tiles.rows;
  const tileIds = prepared.tiles.packed.subarray(tileCount + 1);
  assert.ok(tileIds.length > 0);
  for (const index of tileIds) assert.ok(index < prepared.originalIds.length);
  assert.deepEqual(centers, savedCenters);
  assert.deepEqual(covariances, savedCovariances);
  assert.deepEqual(opacities, savedOpacities);
  assert.deepEqual(colors, savedColors);
});

test('Gaussian preparation respects source view offsets and owns compact output after reordering', () => {
  const arrays = {
    centers: new Float32Array([0, 0, 2, 0, 0, 3, 0, 0, 2.5, 10, 0, 2]),
    covariances: repeatedCovariance(), opacities: new Float32Array([.5, .001, .7, .9]),
    colors: new Float32Array([.1, .2, .3, .4, .5, .6, .7, .8, .9, .9, .8, .7]),
  };
  const padded = (source: Float32Array) => {
    const storage = new Float32Array(source.length + 11).fill(NaN);
    storage.set(source, 5);
    return storage.subarray(5, 5 + source.length);
  };
  for (const tileSize of [undefined, 16]) for (const empty of [false, true]) {
    const input = { centers: padded(arrays.centers), covariances: padded(arrays.covariances),
      opacities: padded(arrays.opacities), colors: padded(arrays.colors) };
    const options = { cutoff: empty ? .99 : .1, camera, filterVariance: .25, tileSize,
      clipPlane: { normal: new Float32Array([.2, .1, -1]), offset: -1 } };
    const expected = prepareGaussianRaster({ ...arrays, ...options });
    const prepared = prepareGaussianRaster({ ...input, ...options });
    assert.deepEqual(prepared, expected);
    assert.deepEqual(Array.from(prepared.originalIds), empty ? [] : [2, 0]);
    for (const key of ['centers', 'covariances', 'opacities', 'colors'] as const) {
      assert.deepEqual(input[key], arrays[key]);
      input[key].fill(NaN);
    }
    assert.deepEqual(prepared, expected);
    prepared.colors.fill(0); prepared.opacities.fill(0); prepared.screenCenters.fill(0);
    assert.deepEqual(prepareGaussianRaster({ ...arrays, ...options }), expected);
  }
});

test('Gaussian preparation rejects mismatched source buffers and unsafe tile settings', () => {
  const input = {
    centers: new Float32Array([0, 0, 2]), covariances: new Float32Array([.04, 0, 0, .04, 0, .25]),
    opacities: new Float32Array([.8]), cutoff: .1, camera,
  };
  assert.throws(() => prepareGaussianRaster({ ...input, covariances: new Float32Array([1, 0, 1]) }), /matching/);
  assert.throws(() => prepareGaussianRaster({ ...input, tileSize: 0 }), /tile size/);
  assert.throws(() => prepareGaussianRaster({ ...input, tileSize: 16, camera: { ...camera, width: 255.5 } }), /integer viewport/);
});

test('Gaussian upload records keep compact attributes, clip state and tile references aligned', () => {
  const prepared = prepareGaussianRaster({
    centers: new Float32Array([0, 0, .8, .1, 0, 2, 0, 0, 4.5, 10, 0, 2]),
    covariances: repeatedCovariance(), opacities: new Float32Array([.5, .8, .7, .9]), cutoff: .1,
    camera, filterVariance: .25, tileSize: 16, clipPlane: { normal: new Float32Array([0, 0, -1]), offset: -1 },
  });
  const upload = packGaussianRasterUpload(prepared);
  assert.equal(upload.splatData.length, prepared.originalIds.length * GAUSSIAN_RASTER_UPLOAD_STRIDE);
  assert.notEqual(upload.originalIds, prepared.originalIds);
  assert.deepEqual(upload.originalIds, prepared.originalIds);
  for (let index = 0; index < prepared.originalIds.length; index++) {
    const record = index * GAUSSIAN_RASTER_UPLOAD_STRIDE;
    assert.deepEqual(Array.from(upload.splatData.slice(record, record + 2)), Array.from(prepared.screenCenters.slice(index * 2, index * 2 + 2)));
    assert.deepEqual(Array.from(upload.splatData.slice(record + 2, record + 4)), Array.from(prepared.halfExtents.slice(index * 2, index * 2 + 2)));
    assert.equal(upload.splatData[record + 7], prepared.opacities[index]);
    assert.deepEqual(Array.from(upload.splatData.slice(record + 8, record + 11)), Array.from(prepared.clipCoefficients!.slice(index * 3, index * 3 + 3)));
    assert.equal(upload.splatData[record + 11], 1);
    assert.deepEqual(Array.from(upload.splatData.slice(record + 12, record + 15)), Array.from(prepared.colors.slice(index * 3, index * 3 + 3)));
  }
  assert.ok(upload.tiles);
  assert.notEqual(upload.tiles.packed, prepared.tiles!.packed);
  assert.deepEqual(upload.tiles.packed, prepared.tiles!.packed);
  const noClip = packGaussianRasterUpload({ ...prepared, clipCoefficients: undefined, tiles: undefined });
  for (let index = 0; index < noClip.originalIds.length; index++) {
    const record = index * GAUSSIAN_RASTER_UPLOAD_STRIDE;
    assert.deepEqual(Array.from(noClip.splatData.slice(record + 8, record + 12)), [0, 0, 0, 0]);
  }
});

test('Gaussian upload rejects invalid prepared covariances, tile offsets and f32 conics', () => {
  const valid = {
    originalIds: new Uint32Array([3]), screenCenters: new Float32Array([0, 0]),
    screenCovariances: new Float32Array([1, 0, 1]), opacities: new Float32Array([.5]),
    colors: new Float32Array([1, 1, 1]), depths: new Float32Array([2]), halfExtents: new Float32Array([1, 1]),
  };
  assert.throws(() => packGaussianRasterUpload({ ...valid, screenCovariances: new Float32Array([1, 1, 1]) }), /positive definite/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, tiles: { tileSize: 16, columns: 1, rows: 1, packed: new Uint32Array([0, 2, 0]) } }), /offsets/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, screenCovariances: new Float32Array([1e-45, 0, 1e-45]) }), /f32 range/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, colors: new Float32Array([1, -1, 1]) }), /color/);
});

test('Gaussian preparation defaults colors to white and rejects malformed RGB input', () => {
  const input = {
    centers: new Float32Array([0, 0, 2]), covariances: new Float32Array([.04, 0, 0, .04, 0, .25]),
    opacities: new Float32Array([.8]), cutoff: .1, camera,
  };
  assert.deepEqual(Array.from(prepareGaussianRaster(input).colors), [1, 1, 1]);
  assert.throws(() => prepareGaussianRaster({ ...input, colors: new Float32Array([1, 0]) }), /colors/);
  assert.throws(() => prepareGaussianRaster({ ...input, colors: new Float32Array([1, -1, 0]) }), /color/);
});

test('Gaussian packing agrees with Rust tile validation on per-tile uniqueness', () => {
  const prepared = prepareGaussianRaster({
    centers: new Float32Array([0, 0, 2, 0, 0, 3, 0, 0, 4]),
    covariances: repeatedCovariance().slice(0, 18), opacities: new Float32Array([.5, .6, .7]), cutoff: .1, camera,
  });
  const cases = [
    { valid: true, values: [0, 3, 3, 5, 2, 0, 1, 1, 0] }, // Cross-tile reuse and an empty tile.
    { valid: true, values: [0, 0, 0, 0] },
    { valid: false, values: [0, 2, 2, 2, 0, 0] },
    { valid: false, values: [0, 3, 3, 3, 0, 1, 0] },
    { valid: false, values: [0, 1, 1, 4, 0, 1, 0, 1] },
    { valid: false, values: [0, 1, 1, 1, 3] },
    { valid: false, values: [0, 2, 1, 2, 0, 1] },
  ];
  for (const entry of cases) {
    const packed = new Uint32Array(entry.values), original = packed.slice();
    const pack = () => packGaussianRasterUpload({ ...prepared, tiles: { tileSize: 16, columns: 3, rows: 1, packed } });
    const rust = () => gaussian_tile_depth_order(prepared.depths, packed, 3);
    if (entry.valid) {
      const result = pack();
      assert.deepEqual(result.tiles!.packed, original);
      assert.notEqual(result.tiles!.packed, packed);
      assert.doesNotThrow(rust);
    } else {
      assert.throws(pack, /duplicate|range|monotonic/);
      assert.throws(rust, /duplicate|range|offset/);
    }
    assert.deepEqual(packed, original);
  }
});

test('Gaussian packing handles large sparse original IDs and preserves error order', () => {
  const prepared = prepareGaussianRaster({
    centers: new Float32Array([0, 0, 2, 0, 0, 3, 0, 0, 4]),
    covariances: repeatedCovariance().slice(0, 18), opacities: new Float32Array([.5, .6, .7]), cutoff: .1, camera,
  });
  const sparse = packGaussianRasterUpload({ ...prepared, originalIds: new Uint32Array([0xffffffff, 0x100001, 7]) });
  assert.deepEqual(Array.from(sparse.originalIds), [0xffffffff, 0x100001, 7]);
  assert.throws(
    () => packGaussianRasterUpload({ ...prepared, originalIds: new Uint32Array([0xffffffff, 7, 0xffffffff]) }),
    /original IDs must be unique/,
  );
  const badCenter = prepared.screenCenters.slice();
  badCenter[0] = NaN;
  assert.throws(
    () => packGaussianRasterUpload({ ...prepared, screenCenters: badCenter, originalIds: new Uint32Array([1, 2, 2]) }),
    /screen center must be finite at index 0/,
  );
});

test('Gaussian packing validates scalar fields and non-Uint32 tile references', () => {
  const valid = {
    originalIds: new Uint32Array([1, 2]),
    screenCenters: new Float32Array([0, 0, 1, 1]),
    screenCovariances: new Float32Array([1, 0, 1, 1, 0, 1]),
    opacities: new Float32Array([0.5, 0.5]),
    colors: new Float32Array([1, 1, 1, 0.5, 0.5, 0.5]),
    depths: new Float32Array([2, 3]),
    halfExtents: new Float32Array([1, 1, 1, 1]),
    clipCoefficients: new Float32Array([0, 0, 1, 0, 0, 1]),
  };
  assert.throws(() => packGaussianRasterUpload({ ...valid, halfExtents: new Float32Array([1, 1, 1, Infinity]) }), /half extent.*index 1/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, opacities: new Float32Array([0.5, NaN]) }), /opacity.*index 1/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, depths: new Float32Array([2, Infinity]) }), /depth.*index 1/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, clipCoefficients: new Float32Array([0, 0, 1, 0, NaN, 1]) }), /clip coefficient.*index 1/);
  assert.throws(() => packGaussianRasterUpload({ ...valid, colors: new Float32Array([1, 1, 1, 0.5, Infinity, 0.5]) }), /color.*index 1/);
  assert.throws(
    () => packGaussianRasterUpload({ ...valid, tiles: { tileSize: 16, columns: 1, rows: 1, packed: [0, 1, 0.5] as unknown as Uint32Array } }),
    /reference is out of range/,
  );
  assert.throws(
    () => packGaussianRasterUpload({ ...valid, tiles: { tileSize: 16, columns: 1, rows: 1, packed: [0, 1, -1] as unknown as Uint32Array } }),
    /reference is out of range/,
  );
});
