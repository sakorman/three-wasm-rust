import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContextLifecycle } from '../web/engine/ContextLifecycle.ts';
import { GaussianUploadBuffers } from '../web/engine/GaussianUploadBuffers.ts';
import type { PackedGaussianRasterUpload } from '../web/engine/gaussian.ts';

function upload(): PackedGaussianRasterUpload {
  const record = (centerX: number, opacity: number) => [centerX, 12, 4, 5, 2, 0, 2, opacity, 0, 0, 0, 0, 1, 1, 1];
  return {
    splatData: new Float32Array([...record(10, .8), ...record(20, .6), ...record(30, .4)]),
    originalIds: new Uint32Array([7, 8, 9]),
    tiles: { tileSize: 16, columns: 2, rows: 1, packed: new Uint32Array([0, 2, 3, 0, 1, 2]) },
  };
}

function fakeContext() {
  const canvas = new EventTarget();
  const bytes = new Map<object, Uint8Array>();
  let arrayBuffer: object | null = null, elementBuffer: object | null = null, lost = false;
  let creates = 0, deletes = 0, dataCalls = 0, subDataCalls = 0, ignoreNextData = false;
  const binding = (target: number) => target === 0x8892 ? arrayBuffer : elementBuffer;
  const setBinding = (target: number, buffer: object | null) => {
    if (target === 0x8892) arrayBuffer = buffer;
    else elementBuffer = buffer;
  };
  const copy = (data: Float32Array | Uint32Array | number) => typeof data === 'number'
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const gl = {
    canvas, ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, ARRAY_BUFFER_BINDING: 0x8894,
    ELEMENT_ARRAY_BUFFER_BINDING: 0x8895, BUFFER_SIZE: 0x8764, DYNAMIC_DRAW: 0x88e8,
    isContextLost: () => lost,
    createBuffer: () => { const buffer = {}; bytes.set(buffer, new Uint8Array()); creates++; return buffer; },
    deleteBuffer: (buffer: object | null) => { if (buffer && bytes.delete(buffer)) deletes++; },
    bindBuffer: (target: number, buffer: object | null) => setBinding(target, buffer),
    getParameter: (name: number) => name === 0x8894 ? arrayBuffer : elementBuffer,
    getBufferParameter: (target: number) => bytes.get(binding(target)!)!.byteLength,
    bufferData: (target: number, data: Float32Array | Uint32Array | number) => {
      const buffer = binding(target); if (!buffer) throw new Error('Missing bound buffer');
      dataCalls++;
      if (ignoreNextData) { ignoreNextData = false; return; }
      bytes.set(buffer, copy(data));
    },
    bufferSubData: (target: number, offset: number, data: Float32Array | Uint32Array) => {
      const buffer = binding(target), storage = buffer && bytes.get(buffer);
      if (!storage || offset + data.byteLength > storage.byteLength) throw new Error('Invalid buffer sub-data range');
      storage.set(copy(data), offset); subDataCalls++;
    },
  } as unknown as WebGL2RenderingContext;
  canvas.addEventListener('webglcontextlost', () => {
    bytes.clear(); arrayBuffer = null; elementBuffer = null;
  });
  return {
    gl,
    failNextBufferData: () => { ignoreNextData = true; },
    stats: () => ({ creates, deletes, dataCalls, subDataCalls }),
    floatAt: (buffer: WebGLBuffer, offset = 0) => new Float32Array(bytes.get(buffer as unknown as object)!.buffer)[offset],
    lose: () => {
      lost = true;
      const event = new Event('webglcontextlost', { cancelable: true });
      canvas.dispatchEvent(event);
      return event;
    },
    restore: () => { lost = false; canvas.dispatchEvent(new Event('webglcontextrestored')); },
  };
}

test('Gaussian upload buffers reuse capacity and recreate copied data after a context restore', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl), buffers = new GaussianUploadBuffers(fake.gl, lifecycle);
  const initial = upload();
  buffers.update(initial);
  const first = buffers.snapshot();
  assert.ok(first);
  assert.equal(first.conicEncoding, 'quadratic');
  assert.equal(fake.floatAt(first.splatBuffer, 4), initial.splatData[4]);
  assert.equal(first.recordCount, 3);
  assert.equal(first.splatBytes, 180);
  assert.equal(first.splatCapacityBytes, 180);
  assert.equal(first.tileBytes, 24);
  assert.equal(first.tileCapacityBytes, 24);
  assert.equal(fake.stats().creates, 2);
  assert.deepEqual(buffers.resourceStats(), {
    disposed: false, recordCount: 3, cpuSplatBytes: 180, cpuOriginalIdBytes: 12, cpuTileBytes: 24, cpuBytes: 216,
    gpuReady: true, gpuSplatCapacityBytes: 180, gpuTileCapacityBytes: 24, gpuBytes: 204,
  });

  const reduced: PackedGaussianRasterUpload = {
    splatData: initial.splatData.slice(0, 30), originalIds: initial.originalIds.slice(0, 2),
  };
  buffers.update(reduced);
  const reused = buffers.snapshot();
  assert.ok(reused);
  assert.equal(reused.splatBytes, 120);
  assert.equal(reused.splatCapacityBytes, 180);
  assert.equal(reused.tileBuffer, undefined);
  assert.equal(reused.tileCapacityBytes, 0);
  assert.deepEqual(fake.stats(), { creates: 2, deletes: 1, dataCalls: 2, subDataCalls: 1 });
  assert.deepEqual(buffers.resourceStats(), {
    disposed: false, recordCount: 2, cpuSplatBytes: 120, cpuOriginalIdBytes: 8, cpuTileBytes: 0, cpuBytes: 128,
    gpuReady: true, gpuSplatCapacityBytes: 180, gpuTileCapacityBytes: 0, gpuBytes: 180,
  });

  assert.equal(fake.lose().defaultPrevented, true);
  assert.equal(buffers.snapshot(), undefined);
  assert.deepEqual(buffers.resourceStats(), {
    disposed: false, recordCount: 2, cpuSplatBytes: 120, cpuOriginalIdBytes: 8, cpuTileBytes: 0, cpuBytes: 128,
    gpuReady: false, gpuSplatCapacityBytes: 0, gpuTileCapacityBytes: 0, gpuBytes: 0,
  });
  const recovery = upload(), expectedCenter = recovery.splatData[0];
  buffers.update(recovery);
  recovery.splatData[0] = -100;
  assert.equal(buffers.resourceStats().cpuBytes, 216);
  assert.equal(buffers.resourceStats().gpuBytes, 0);
  fake.restore();
  const restored = buffers.snapshot();
  assert.ok(restored);
  assert.notEqual(restored.splatBuffer, first.splatBuffer);
  assert.equal(fake.floatAt(restored.splatBuffer), expectedCenter);
  assert.deepEqual(fake.stats(), { creates: 4, deletes: 1, dataCalls: 4, subDataCalls: 1 });
  assert.equal(buffers.resourceStats().gpuBytes, 204);

  assert.throws(() => buffers.update({ ...recovery, splatData: new Float32Array(1) }), /inconsistent/);
  buffers.dispose();
  assert.equal(buffers.snapshot(), undefined);
  assert.deepEqual(buffers.resourceStats(), {
    disposed: true, recordCount: 0, cpuSplatBytes: 0, cpuOriginalIdBytes: 0, cpuTileBytes: 0, cpuBytes: 0,
    gpuReady: false, gpuSplatCapacityBytes: 0, gpuTileCapacityBytes: 0, gpuBytes: 0,
  });
  assert.deepEqual(fake.stats(), { creates: 4, deletes: 3, dataCalls: 4, subDataCalls: 1 });
  lifecycle.dispose();
});

test('Gaussian upload buffers reject a silent storage allocation failure and allow a later retry', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl), buffers = new GaussianUploadBuffers(fake.gl, lifecycle);
  fake.failNextBufferData();
  assert.throws(() => buffers.update(upload()), /storage allocation failed/);
  assert.equal(buffers.snapshot(), undefined);
  assert.match(String(buffers.error), /storage allocation failed/);
  assert.deepEqual(buffers.resourceStats(), {
    disposed: false, recordCount: 3, cpuSplatBytes: 180, cpuOriginalIdBytes: 12, cpuTileBytes: 24, cpuBytes: 216,
    gpuReady: false, gpuSplatCapacityBytes: 0, gpuTileCapacityBytes: 0, gpuBytes: 0,
  });
  assert.deepEqual(fake.stats(), { creates: 1, deletes: 1, dataCalls: 1, subDataCalls: 0 });
  buffers.update(upload());
  assert.ok(buffers.snapshot());
  assert.equal(buffers.error, undefined);
  assert.equal(buffers.resourceStats().gpuBytes, 204);
  buffers.dispose();
  lifecycle.dispose();
});

test('CPU tile storage keeps ordered recovery data without allocating a tile VBO', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl);
  const buffers = new GaussianUploadBuffers(fake.gl, lifecycle, 'cholesky', 'cpu');
  const batches = () => {
    const result: number[][] = [];
    buffers.forEachTileBatch((...batch) => result.push(batch));
    return result;
  };
  fake.failNextBufferData();
  assert.throws(() => buffers.update(upload()), /storage allocation failed/);
  assert.equal(buffers.resourceStats().gpuBytes, 0);
  assert.equal(buffers.resourceStats().cpuTileBytes, 24);
  buffers.update(upload());
  assert.equal(buffers.error, undefined);
  assert.equal(buffers.snapshot()!.tileBuffer, undefined);
  assert.equal(buffers.snapshot()!.tileBytes, 24);
  assert.equal(buffers.snapshot()!.tileCapacityBytes, 0);
  assert.equal(buffers.resourceStats().gpuBytes, 180);
  assert.deepEqual(fake.stats(), { creates: 2, deletes: 1, dataCalls: 2, subDataCalls: 0 });
  const expectedBatches = batches();
  assert.deepEqual(expectedBatches, [[0, 0, 16, 0, 2], [1, 0, 16, 2, 1]]);
  const invalid = upload(); invalid.tiles!.packed[4] = 0;
  assert.throws(() => buffers.update(invalid), /duplicate/);
  assert.deepEqual(batches(), expectedBatches);

  fake.lose();
  const replacement = upload(); replacement.splatData[0] = 42;
  buffers.update(replacement);
  replacement.splatData.fill(0); replacement.tiles!.packed.fill(99);
  fake.restore();
  assert.equal(fake.floatAt(buffers.snapshot()!.splatBuffer), 42);
  assert.equal(buffers.snapshot()!.tileBuffer, undefined);
  assert.equal(buffers.resourceStats().gpuTileCapacityBytes, 0);
  assert.equal(buffers.resourceStats().gpuBytes, 180);
  assert.deepEqual(batches(), expectedBatches);
  assert.deepEqual(fake.stats(), { creates: 3, deletes: 1, dataCalls: 3, subDataCalls: 0 });
  buffers.clear();
  assert.equal(buffers.resourceStats().cpuBytes, 0);
  assert.equal(buffers.tileLayout(), undefined);
  const clearedCalls = fake.stats();
  fake.lose(); fake.restore();
  assert.deepEqual(fake.stats(), clearedCalls);
  buffers.update(upload());
  buffers.dispose();
  assert.equal(buffers.resourceStats().cpuBytes, 0);
  assert.equal(buffers.resourceStats().gpuBytes, 0);
  assert.deepEqual(fake.stats(), { creates: 4, deletes: 3, dataCalls: 4, subDataCalls: 0 });
  lifecycle.dispose();
});

test('Gaussian upload buffers clear copied data and handles without restoring an unloaded view', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl), buffers = new GaussianUploadBuffers(fake.gl, lifecycle);
  buffers.update(upload());
  assert.ok(buffers.snapshot());
  buffers.clear();
  assert.equal(buffers.recordCount, 0);
  assert.equal(buffers.snapshot(), undefined);
  assert.equal(buffers.tileLayout(), undefined);
  assert.throws(() => buffers.forEachTileReference(() => {}), /no tile data/);
  assert.deepEqual(buffers.resourceStats(), {
    disposed: false, recordCount: 0, cpuSplatBytes: 0, cpuOriginalIdBytes: 0, cpuTileBytes: 0, cpuBytes: 0,
    gpuReady: false, gpuSplatCapacityBytes: 0, gpuTileCapacityBytes: 0, gpuBytes: 0,
  });
  assert.deepEqual(fake.stats(), { creates: 2, deletes: 2, dataCalls: 2, subDataCalls: 0 });
  fake.lose();
  fake.restore();
  assert.equal(buffers.snapshot(), undefined);
  assert.equal(fake.stats().creates, 2);

  const reduced: PackedGaussianRasterUpload = { splatData: upload().splatData.slice(0, 15), originalIds: new Uint32Array([7]) };
  buffers.update(reduced);
  const reloaded = buffers.snapshot();
  assert.ok(reloaded);
  assert.equal(reloaded.recordCount, 1);
  assert.equal(reloaded.tileBuffer, undefined);
  assert.equal(fake.stats().creates, 3);
  assert.deepEqual(buffers.resourceStats(), {
    disposed: false, recordCount: 1, cpuSplatBytes: 60, cpuOriginalIdBytes: 4, cpuTileBytes: 0, cpuBytes: 64,
    gpuReady: true, gpuSplatCapacityBytes: 60, gpuTileCapacityBytes: 0, gpuBytes: 60,
  });
  buffers.dispose();
  assert.throws(() => buffers.clear(), /disposed/);
  lifecycle.dispose();
});

test('Gaussian upload buffers expose tile metadata and ordered local IDs without sharing storage', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl), buffers = new GaussianUploadBuffers(fake.gl, lifecycle);
  const data = upload();
  buffers.update(data);
  const layout = buffers.tileLayout(), references: Array<[number, number, number, number]> = [], batches: Array<[number, number, number, number, number]> = [];
  buffers.forEachTileReference((column, row, tileSize, localId) => references.push([column, row, tileSize, localId]));
  buffers.forEachTileBatch((column, row, tileSize, firstLocalId, count) => batches.push([column, row, tileSize, firstLocalId, count]));
  assert.deepEqual(layout, { tileSize: 16, columns: 2, rows: 1, referenceCount: 3 });
  assert.deepEqual(references, [[0, 0, 16, 0], [0, 0, 16, 1], [1, 0, 16, 2]]);
  assert.deepEqual(batches, [[0, 0, 16, 0, 2], [1, 0, 16, 2, 1]]);
  data.tiles!.packed.fill(99);
  const afterMutation: number[] = [];
  buffers.forEachTileReference((_column, _row, _tileSize, localId) => afterMutation.push(localId));
  assert.deepEqual(afterMutation, [0, 1, 2]);
  buffers.dispose();
  lifecycle.dispose();
});

test('Gaussian upload tile batches retain non-contiguous local-ID order', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl), buffers = new GaussianUploadBuffers(fake.gl, lifecycle);
  const data = upload();
  data.tiles = { tileSize: 16, columns: 1, rows: 1, packed: new Uint32Array([0, 3, 0, 2, 1]) };
  buffers.update(data);
  const batches: Array<[number, number, number, number, number]> = [];
  buffers.forEachTileBatch((column, row, tileSize, firstLocalId, count) => batches.push([column, row, tileSize, firstLocalId, count]));
  assert.deepEqual(batches, [[0, 0, 16, 0, 1], [0, 0, 16, 2, 1], [0, 0, 16, 1, 1]]);
  buffers.dispose();
  lifecycle.dispose();
});

test('invalid duplicate tile uploads preserve the current view and restored CPU copy', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl), buffers = new GaussianUploadBuffers(fake.gl, lifecycle);
  const initial = upload();
  initial.tiles = { tileSize: 16, columns: 2, rows: 1, packed: new Uint32Array([0, 2, 4, 0, 1, 0, 2]) };
  buffers.update(initial);
  const snapshot = buffers.snapshot(), resources = buffers.resourceStats(), calls = fake.stats();
  const attempt = () => {
    for (const values of [[0, 2, 2, 0, 0], [0, 3, 3, 0, 1, 0], [0, 1, 4, 0, 2, 0, 2]]) {
      const invalid = upload(); invalid.splatData[0] = 99;
      invalid.tiles = { tileSize: 16, columns: 2, rows: 1, packed: new Uint32Array(values) };
      const original = invalid.tiles.packed.slice();
      assert.throws(() => buffers.update(invalid), /duplicate Gaussian tile reference/);
      assert.deepEqual(invalid.tiles.packed, original);
    }
  };
  attempt();
  assert.deepEqual(buffers.snapshot(), snapshot);
  assert.deepEqual(buffers.resourceStats(), resources);
  assert.deepEqual(fake.stats(), calls);
  assert.equal(buffers.error, undefined);
  fake.lose();
  const lostResources = buffers.resourceStats(), lostCalls = fake.stats();
  attempt();
  assert.deepEqual(buffers.resourceStats(), lostResources);
  assert.deepEqual(fake.stats(), lostCalls);
  fake.restore();
  assert.equal(fake.floatAt(buffers.snapshot()!.splatBuffer), initial.splatData[0]);
  const references: number[] = [];
  buffers.forEachTileReference((_x, _y, _size, id) => references.push(id));
  assert.deepEqual(references, [0, 1, 0, 2]);
  buffers.dispose(); lifecycle.dispose();
});

test('Cholesky uploads retain finite factors across the f32 range without changing public records', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl);
  const buffers = new GaussianUploadBuffers(fake.gl, lifecycle, 'cholesky');
  const conics = [
    [3e38, 2e38, 3e38], [3e38, -2e38, 3e38], [1e8, -1e8, 100000008],
    [2 ** -149, 0, 2 ** -149], [2 ** -149, 0, 3e38], [3e38, 0, 2 ** -149],
    [1 + 2 ** -23, 1, 1 - 2 ** -24], [.08, -.025, .04],
  ];
  for (const conic of conics) {
    const initial = upload(); initial.splatData.set(conic, 4);
    const original = initial.splatData.slice();
    buffers.update(initial);
    const snapshot = buffers.snapshot()!;
    assert.equal(snapshot.conicEncoding, 'cholesky');
    assert.equal(snapshot.splatBytes, original.byteLength);
    const [u, v, w] = [4, 5, 6].map(offset => fake.floatAt(snapshot.splatBuffer, offset));
    assert.ok(Number.isFinite(u) && Number.isFinite(v) && Number.isFinite(w));
    assert.ok(u > 0 && w > 0);
    const [a, b, c] = original.slice(4, 7);
    const relativeError = (actual: number, expected: number) => expected === 0 ? Math.abs(actual) : Math.abs(actual / expected - 1);
    assert.ok(relativeError(u * u, a) < 2e-7);
    assert.ok(relativeError(u * v, b) < 2e-7);
    assert.ok(relativeError(v * v + w * w, c) < 2e-7);
    assert.deepEqual(initial.splatData, original);
  }
  buffers.dispose(); lifecycle.dispose();
});

test('Cholesky encoding preserves narrow-direction energy and the recovery copy after rejection', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl);
  const buffers = new GaussianUploadBuffers(fake.gl, lifecycle, 'cholesky');
  const initial = upload(); initial.splatData.set([1e8, -1e8, 100000008], 4);
  buffers.update(initial);
  const snapshot = buffers.snapshot()!, resources = buffers.resourceStats();
  const factors = () => [4, 5, 6].map(offset => fake.floatAt(buffers.snapshot()!.splatBuffer, offset));
  const expectedFactors = factors();
  const [u, v, w] = expectedFactors;
  for (const delta of [.375, -.625, 1.375, -7.625]) {
    const transformedX = Math.fround(Math.fround(u * delta) + Math.fround(v * delta));
    const transformedY = Math.fround(w * delta);
    const quadratic = Math.fround(Math.fround(transformedX * transformedX) + Math.fround(transformedY * transformedY));
    assert.ok(Math.abs(quadratic / (8 * delta * delta) - 1) < 2e-7);
  }
  initial.splatData.fill(0);
  const invalid = upload(); invalid.splatData.set([1, 2, 1], 4);
  assert.throws(() => buffers.update(invalid), /not positive definite/);
  assert.deepEqual(buffers.snapshot(), snapshot);
  assert.deepEqual(buffers.resourceStats(), resources);
  fake.lose(); fake.restore();
  assert.notEqual(buffers.snapshot()!.splatBuffer, snapshot.splatBuffer);
  assert.equal(buffers.snapshot()!.conicEncoding, 'cholesky');
  assert.deepEqual(factors(), expectedFactors);
  assert.deepEqual(buffers.resourceStats(), resources);
  buffers.dispose(); lifecycle.dispose();
});

test('Gaussian upload buffers handle large sparse IDs, empty tile references and error precedence', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl);
  const buffers = new GaussianUploadBuffers(fake.gl, lifecycle, 'cholesky', 'cpu');
  const valid = upload();
  valid.originalIds = new Uint32Array([0xffffffff, 0x100001, 9]);
  valid.tiles = { tileSize: 16, columns: 2, rows: 1, packed: new Uint32Array([0, 0, 0]) };
  buffers.update(valid);
  assert.equal(buffers.recordCount, 3);
  assert.equal(buffers.tileLayout()!.referenceCount, 0);

  const duplicateSparse = upload();
  duplicateSparse.originalIds = new Uint32Array([0xffffffff, 8, 0xffffffff]);
  assert.throws(() => buffers.update(duplicateSparse), /original IDs must be unique/);

  const badFieldFirst = upload();
  badFieldFirst.splatData[0] = NaN;
  badFieldFirst.originalIds = new Uint32Array([7, 8, 8]);
  assert.throws(() => buffers.update(badFieldFirst), /must be finite at record 0/);

  buffers.dispose(); lifecycle.dispose();
});

test('Gaussian upload buffers support deferred GPU storage with packed texel and tile copies', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl);
  const buffers = new GaussianUploadBuffers(fake.gl, lifecycle, 'cholesky', 'cpu', false);
  const data = upload();
  buffers.update(data);
  assert.equal(fake.stats().creates, 0);
  assert.equal(buffers.snapshot(), undefined);
  assert.equal(buffers.resourceStats().cpuBytes, 216);
  assert.equal(buffers.resourceStats().gpuBytes, 0);

  const texels = new Float32Array(3 * 16).fill(-1);
  assert.equal(buffers.copySplatTexels(texels), 3);
  assert.equal(texels[0], data.splatData[0]);
  assert.equal(texels[15], 0);
  assert.equal(texels[16], data.splatData[15]);
  assert.equal(texels[31], 0);
  const offsets = new Uint32Array(3), refs = new Uint32Array(3);
  buffers.copyTiles(offsets, refs);
  assert.deepEqual(Array.from(offsets), [0, 2, 3]);
  assert.deepEqual(Array.from(refs), [0, 1, 2]);
  assert.throws(() => buffers.copySplatTexels(new Float32Array(47)), /too small/);
  assert.throws(() => buffers.copyTiles(new Uint32Array(2), refs), /too small/);

  fake.lose();
  fake.restore();
  assert.equal(fake.stats().creates, 0);
  buffers.dispose();
  lifecycle.dispose();
});

test('Gaussian upload buffers adopt owned Cholesky uploads without cloning and validate mode/lengths', () => {
  const fake = fakeContext(), lifecycle = new ContextLifecycle(fake.gl);
  const quad = new GaussianUploadBuffers(fake.gl, lifecycle, 'quadratic');
  assert.throws(() => quad.adoptOwnedCholesky(upload()), /require Cholesky conic encoding/);
  quad.dispose();

  const cholesky = new GaussianUploadBuffers(fake.gl, lifecycle, 'cholesky', 'cpu', false);
  const owned = upload();
  assert.throws(() => cholesky.adoptOwnedCholesky({
    splatData: owned.splatData.subarray(0, 14),
    originalIds: owned.originalIds,
  }), /inconsistent lengths/);

  cholesky.adoptOwnedCholesky(owned);
  assert.equal(cholesky.recordCount, 3);
  assert.equal(cholesky.resourceStats().cpuBytes, 216);
  const texels = new Float32Array(3 * 16);
  cholesky.copySplatTexels(texels);
  assert.equal(texels[0], owned.splatData[0]);
  cholesky.dispose();
  lifecycle.dispose();
});
