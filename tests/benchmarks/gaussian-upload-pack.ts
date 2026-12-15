import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import init from '../../pkg/three_wasm_rust.js';
import { ContextLifecycle } from '../../web/engine/ContextLifecycle.ts';
import { GaussianUploadBuffers as CurrentUploadBuffers } from '../../web/engine/GaussianUploadBuffers.ts';
import { prepareGaussianPlyForThreeCamera, type GaussianPlySource } from '../../web/engine/GaussianPly.ts';
import { packGaussianRasterUpload as currentPack } from '../../web/engine/gaussian.ts';
import { root, sha256 } from './ply-parser.ts';

// Usage: npx tsx tests/benchmarks/gaussian-upload-pack.ts <baseline-commit> [count=500000] [rounds=9] [control]
const [revision, countArg = '500000', roundsArg = '9', mode] = process.argv.slice(2);
if (!revision || !/^[a-f\d]{7,40}$/i.test(revision)) throw new Error('Supply a baseline commit SHA');
if (mode !== undefined && mode !== 'control') throw new Error('Unknown mode');
const count = Number(countArg), rounds = Number(roundsArg);
if (!Number.isSafeInteger(count) || count < 1 || count > 1_000_000
  || !Number.isSafeInteger(rounds) || rounds < 3 || rounds > 101) throw new Error('Invalid count or rounds');

const median = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const bytes = (array: Float32Array | Uint32Array) => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

function sourceFor(splatCount: number): GaussianPlySource {
  const source: GaussianPlySource = {
    centers: new Float32Array(splatCount * 3), covariances: new Float32Array(splatCount * 6),
    opacities: new Float32Array(splatCount), colors: new Float32Array(splatCount * 3),
    shDegree: 0, shCoefficients: new Float32Array(splatCount * 3),
  };
  for (let i = 0; i < splatCount; i++) {
    source.centers.set([i % 7 === 0 ? 20 : (i % 101 - 50) / 50, (i % 79 - 39) / 50, 2 + (i % 43) / 43], i * 3);
    source.covariances.set([.002, .0001, 0, .003, 0, .002], i * 6);
    source.opacities[i] = i % 5 === 0 ? .001 : .6;
    for (let j = 0; j < 3; j++) {
      const dc = ((i + j) % 17 - 8) / 50;
      source.shCoefficients[i * 3 + j] = dc;
      source.colors[i * 3 + j] = .5 + .28209479177387814 * dc;
    }
  }
  return source;
}

function fakeGl() {
  const storage = new Map<object, Uint8Array>();
  let boundArray: object | null = null, boundElement: object | null = null;
  const binding = (target: number) => target === 0x8892 ? boundArray : boundElement;
  const copy = (data: Float32Array | Uint32Array | number) => typeof data === 'number'
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const gl = {
    canvas: new EventTarget(),
    ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893,
    ARRAY_BUFFER_BINDING: 0x8894, ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    BUFFER_SIZE: 0x8764, DYNAMIC_DRAW: 0x88e8,
    isContextLost: () => false,
    createBuffer: () => { const buffer = {}; storage.set(buffer, new Uint8Array()); return buffer; },
    deleteBuffer: (buffer: object | null) => { if (buffer) storage.delete(buffer); },
    bindBuffer: (target: number, buffer: object | null) => { if (target === 0x8892) boundArray = buffer; else boundElement = buffer; },
    getParameter: (name: number) => name === 0x8894 ? boundArray : boundElement,
    getBufferParameter: (target: number) => storage.get(binding(target)!)!.byteLength,
    bufferData: (target: number, data: Float32Array | Uint32Array | number) => {
      const buffer = binding(target);
      if (buffer) storage.set(buffer, copy(data));
    },
    bufferSubData: (target: number, offset: number, data: Float32Array | Uint32Array) => {
      const buffer = binding(target), targetBytes = buffer && storage.get(buffer);
      if (targetBytes) targetBytes.set(copy(data), offset);
    },
  } as unknown as WebGL2RenderingContext;
  return {
    gl,
    splatHash: (buffer: WebGLBuffer) => sha256(storage.get(buffer as unknown as object)!),
  };
}

const git = (args: string[]) => execFileSync('git', args, { cwd: fileURLToPath(root), encoding: 'utf8' }).trimEnd();
const commit = git(['rev-parse', revision]);
const files = ['web/engine/gaussianTiles.ts', 'web/engine/gaussian.ts', 'web/engine/GaussianUploadBuffers.ts'] as const;

async function loadSnapshot(targetDir: string, fromCommit: string | undefined) {
  const hashes: Record<string, string> = {};
  for (const path of files) {
    const original = fromCommit ? git(['show', `${fromCommit}:${path}`]) : await readFile(new URL(path, root), 'utf8');
    hashes[path] = sha256(original);
    let rewritten = original.replace(/from '([^']+)'/g, (match: string, specifier: string) => {
      if (!specifier.startsWith('.')) return match;
      if (specifier === './gaussianTiles.ts') return "from './gaussianTiles.mts'";
      if (specifier === './gaussian.ts') return "from './gaussian.mts'";
      return `from '${new URL(specifier, new URL(path, root)).href}'`;
    });
    const outName = path.split('/').pop()!.replace(/\.ts$/, '.mts');
    await writeFile(join(targetDir, outName), rewritten);
  }
  const gaussianMod = await import(pathToFileURL(join(targetDir, 'gaussian.mts')).href) as {
    packGaussianRasterUpload: typeof currentPack;
  };
  const buffersMod = await import(pathToFileURL(join(targetDir, 'GaussianUploadBuffers.mts')).href) as {
    GaussianUploadBuffers: typeof CurrentUploadBuffers;
  };
  return { hashes, pack: gaussianMod.packGaussianRasterUpload, UploadBuffers: buffersMod.GaussianUploadBuffers };
}

const temporary = await mkdtemp(join(tmpdir(), 'gaussian-upload-pack-'));
try {
  await init({ module_or_path: await readFile(new URL('pkg/three_wasm_rust_bg.wasm', root)) });
  const baselineDir = join(temporary, 'baseline'), candidateDir = join(temporary, 'candidate');
  await import('node:fs/promises').then(fs => Promise.all([fs.mkdir(baselineDir), fs.mkdir(candidateDir)]));
  const baseline = await loadSnapshot(baselineDir, commit);
  const candidate = mode === 'control'
    ? await loadSnapshot(candidateDir, commit)
    : {
      hashes: Object.fromEntries(await Promise.all(files.map(async path => [path, sha256(await readFile(new URL(path, root), 'utf8'))]))),
      pack: currentPack,
      UploadBuffers: CurrentUploadBuffers,
    };

  const source = sourceFor(count);
  const results = [];
  for (const tiled of [false, true]) {
    const prepared = prepareGaussianPlyForThreeCamera({
      source,
      modelToWorld: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      threeWorldToView: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]),
      threeCameraWorldPosition: new Float32Array([0, 0, 5]),
      cutoff: .01, filterVariance: .3,
      camera: { focalX: 256, focalY: 256, principalX: 256, principalY: 160, near: .1, far: 100, width: 512, height: 320 },
      clipPlane: { normal: new Float32Array([.2, .1, -1]), offset: -2.5 },
      ...(tiled && { tileSize: 32 }),
    });
    const preparedHashes = [
      sha256(bytes(prepared.originalIds)), sha256(bytes(prepared.screenCenters)),
      sha256(bytes(prepared.screenCovariances)), sha256(bytes(prepared.opacities)),
      sha256(bytes(prepared.colors)), sha256(bytes(prepared.depths)), sha256(bytes(prepared.halfExtents)),
      ...(prepared.clipCoefficients ? [sha256(bytes(prepared.clipCoefficients))] : []),
      ...(prepared.tiles ? [sha256(bytes(prepared.tiles.packed))] : []),
    ];

    const refPack = baseline.pack(prepared);
    const candPack = candidate.pack(prepared);
    assert.deepEqual(candPack, refPack);
    const packHashes = [
      sha256(bytes(refPack.splatData)), sha256(bytes(refPack.originalIds)),
      ...(refPack.tiles ? [sha256(bytes(refPack.tiles.packed))] : []),
    ];

    const fakeA = fakeGl(), fakeB = fakeGl();
    const lcA = new ContextLifecycle(fakeA.gl), lcB = new ContextLifecycle(fakeB.gl);
    const bufA = new baseline.UploadBuffers(fakeA.gl, lcA, 'cholesky', 'cpu');
    const bufB = new candidate.UploadBuffers(fakeB.gl, lcB, 'cholesky', 'cpu');

    try {
      const runPack = (fn: typeof currentPack) => {
        const start = performance.now(), out = fn(prepared), elapsed = performance.now() - start;
        assert.equal(out.originalIds.length, refPack.originalIds.length);
        return elapsed;
      };
      const runUpload = (buffers: CurrentUploadBuffers) => {
        const start = performance.now();
        buffers.update(refPack);
        const elapsed = performance.now() - start;
        assert.equal(buffers.recordCount, refPack.originalIds.length);
        return elapsed;
      };

      for (let w = 0; w < 3; w++) {
        runPack(baseline.pack); runPack(candidate.pack);
        runUpload(bufA); runUpload(bufB);
      }
      assert.equal(fakeB.splatHash(bufB.snapshot()!.splatBuffer), fakeA.splatHash(bufA.snapshot()!.splatBuffer));
      assert.deepEqual(bufB.resourceStats(), bufA.resourceStats());

      const packBefore: number[] = [], packAfter: number[] = [];
      const uploadBefore: number[] = [], uploadAfter: number[] = [];
      for (let r = 0; r < rounds; r++) {
        if (r % 2 === 0) {
          packBefore.push(runPack(baseline.pack)); packAfter.push(runPack(candidate.pack));
          uploadBefore.push(runUpload(bufA)); uploadAfter.push(runUpload(bufB));
        } else {
          packAfter.push(runPack(candidate.pack)); packBefore.push(runPack(baseline.pack));
          uploadAfter.push(runUpload(bufB)); uploadBefore.push(runUpload(bufA));
        }
      }

      assert.deepEqual([
        sha256(bytes(prepared.originalIds)), sha256(bytes(prepared.screenCenters)),
        sha256(bytes(prepared.screenCovariances)), sha256(bytes(prepared.opacities)),
        sha256(bytes(prepared.colors)), sha256(bytes(prepared.depths)), sha256(bytes(prepared.halfExtents)),
        ...(prepared.clipCoefficients ? [sha256(bytes(prepared.clipCoefficients))] : []),
        ...(prepared.tiles ? [sha256(bytes(prepared.tiles.packed))] : []),
      ], preparedHashes);
      assert.deepEqual([
        sha256(bytes(refPack.splatData)), sha256(bytes(refPack.originalIds)),
        ...(refPack.tiles ? [sha256(bytes(refPack.tiles.packed))] : []),
      ], packHashes);

      results.push({
        tiled,
        count,
        retained: refPack.originalIds.length,
        tileReferences: refPack.tiles ? refPack.tiles.packed.length - refPack.tiles.columns * refPack.tiles.rows - 1 : 0,
        packBefore, packAfter,
        packBaselineMedianMs: median(packBefore), packCurrentMedianMs: median(packAfter),
        uploadBefore, uploadAfter,
        uploadBaselineMedianMs: median(uploadBefore), uploadCurrentMedianMs: median(uploadAfter),
        identicalOutput: true,
        unchangedInput: true,
      });
    } finally {
      bufA.dispose(); bufB.dispose(); lcA.dispose(); lcB.dispose();
    }
  }

  process.stdout.write(JSON.stringify({
    baselineSha: commit,
    control: mode === 'control',
    baselineHashes: baseline.hashes,
    currentHashes: candidate.hashes,
    node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
    warmup: 3, rounds,
    scope: 'CPU upload packing (packGaussianRasterUpload) and buffer validation/cloning/Cholesky encoding (GaussianUploadBuffers.update with mock WebGL2 buffers, cholesky encoding, cpu tile storage). Excludes PLY decode, raster preparation and real GPU upload.',
    results,
  }, null, 2) + '\n');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
