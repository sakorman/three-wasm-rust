import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as THREE from 'three';
import init from '../pkg/three_wasm_rust.js';
import { gaussianPlyFixture, plyValue } from './fixtures/gaussian-ply.ts';
import { composeThreeModelToPositiveZCamera, evaluateGaussianPlyShColors, GaussianPlyDecoder, GaussianPlyScene, modelCameraPositionFromThreeWorld, packGaussianRasterUpload, parseGaussianSplatPly, prepareGaussianPlyForThreeCamera, prepareGaussianRaster, transformGaussianPlyToCameraSpace } from '../web/engine/index.ts';

await init({ module_or_path: await readFile(new URL('../pkg/three_wasm_rust_bg.wasm', import.meta.url)) });

const fields = [
  'rot_2', 'f_rest_0', 'f_rest_1', 'f_rest_2', 'f_rest_3', 'f_rest_4', 'f_rest_5', 'f_rest_6', 'f_rest_7', 'f_rest_8', 'scale_1', 'x', 'f_dc_2', 'rot_0', 'opacity', 'z',
  'scale_0', 'f_dc_0', 'rot_3', 'y', 'scale_2', 'f_dc_1', 'rot_1',
] as const;

type Vertex = Record<(typeof fields)[number], number>;

function binaryPly(vertices: Vertex[], names: readonly (typeof fields)[number][] = fields, types: Partial<Record<(typeof fields)[number], string>> = {}): ArrayBuffer {
  const header = [
    'ply', 'format binary_little_endian 1.0', 'comment synthetic trained splats', `element vertex ${vertices.length}`,
    ...names.map(name => `property ${types[name] ?? 'float'} ${name}`), 'element face 0', 'end_header', '',
  ].join('\n');
  const headerBytes = new TextEncoder().encode(header);
  const buffer = new ArrayBuffer(headerBytes.length + vertices.length * names.length * Float32Array.BYTES_PER_ELEMENT);
  new Uint8Array(buffer).set(headerBytes);
  const view = new DataView(buffer);
  for (let row = 0; row < vertices.length; row++) {
    for (let column = 0; column < names.length; column++) {
      view.setFloat32(headerBytes.length + (row * names.length + column) * 4, vertices[row][names[column]], true);
    }
  }
  return buffer;
}

function fullShPly(degree: 2 | 3): ArrayBuffer {
  const base = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const rest = Array.from({ length: 3 * ((degree + 1) ** 2 - 1) }, (_, index) => `f_rest_${index}`);
  const names = [...base, ...rest];
  const header = new TextEncoder().encode(['ply', 'format binary_little_endian 1.0', 'element vertex 1', ...names.map(name => `property float ${name}`), 'end_header', ''].join('\n'));
  const buffer = new ArrayBuffer(header.length + names.length * Float32Array.BYTES_PER_ELEMENT);
  new Uint8Array(buffer).set(header);
  const view = new DataView(buffer);
  names.forEach((name, index) => {
    const value = name === 'z' ? 2 : name === 'rot_0' ? 1 : name === rest.at(-1) ? .25 : 0;
    view.setFloat32(header.length + index * 4, value, true);
  });
  return buffer;
}

function vertex(values: Partial<Vertex>): Vertex {
  return {
    x: 0, y: 0, z: 2, f_dc_0: 0, f_dc_1: 0, f_dc_2: 0,
    f_rest_0: 0, f_rest_1: 0, f_rest_2: 0, f_rest_3: 0, f_rest_4: 0, f_rest_5: 0, f_rest_6: 0, f_rest_7: 0, f_rest_8: 0,
    opacity: 0, scale_0: 0, scale_1: 0, scale_2: 0, rot_0: 1, rot_1: 0, rot_2: 0, rot_3: 0,
    ...values,
  };
}

function close(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) <= 2e-6 * Math.max(1, Math.abs(expected)), `${actual} != ${expected}`);
}

test('trained binary PLY decodes activated attributes and degree-zero SH into the Gaussian preparation input', () => {
  const source = parseGaussianSplatPly(binaryPly([
    vertex({ x: 1, y: 2, z: 3, scale_1: Math.log(2), scale_2: Math.log(3) }),
    vertex({ x: -.25, y: .5, z: 4, f_dc_0: 1, f_dc_1: -10, f_dc_2: .5, opacity: Math.log(3), scale_0: Math.log(2), scale_1: Math.log(3), scale_2: Math.log(4), rot_0: Math.SQRT1_2, rot_3: Math.SQRT1_2 }),
  ]));
  assert.deepEqual(Array.from(source.centers), [1, 2, 3, -.25, .5, 4]);
  assert.deepEqual(Array.from(source.opacities), [.5, .75]);
  close(source.colors[0], .5); close(source.colors[1], .5); close(source.colors[2], .5);
  close(source.colors[3], .5 + .28209479177387814); assert.equal(source.colors[4], 0); close(source.colors[5], .5 + .5 * .28209479177387814);
  assert.equal(source.shDegree, 1);
  assert.equal(source.shCoefficients.length, 24);
  const expectedCovariance = [1, 0, 0, 4, 0, 9, 9, 0, 0, 4, 0, 16];
  source.covariances.forEach((value, index) => close(value, expectedCovariance[index]));
  const cameraSource = transformGaussianPlyToCameraSpace(source, new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1,
  ]));
  assert.deepEqual(Array.from(cameraSource.centers), [1, 2, 4, -.25, .5, 5]);
  assert.deepEqual(Array.from(cameraSource.covariances), Array.from(source.covariances));
  source.opacities[0] = .1; source.colors[0] = 9;
  assert.equal(cameraSource.opacities[0], .5);
  assert.equal(cameraSource.colors[0], .5);

  const prepared = prepareGaussianRaster({
    ...cameraSource, cutoff: .1,
    camera: { focalX: 96, focalY: 96, principalX: 128, principalY: 96, near: 1, far: 5, width: 256, height: 192 },
  });
  assert.deepEqual(Array.from(prepared.originalIds), [1, 0]);
  assert.equal(prepared.colors.length, 6);
  close(prepared.colors[0], cameraSource.colors[3]);
  close(prepared.colors[3], cameraSource.colors[0]);
});

test('degree-zero PLY colors match decoded DC at every splat center and away from the model', () => {
  const source = parseGaussianSplatPly(binaryPly([
    vertex({ x: 1, y: 2, z: 3, f_dc_0: -4, f_dc_2: 3 }),
    vertex({ x: -1, y: -2, z: -3, f_dc_1: 1 }),
  ], fields.filter(name => !name.startsWith('f_rest_'))));
  assert.equal(source.shDegree, 0);
  const expected = source.colors.slice();
  source.colors.fill(0); // The evaluator must read the SH coefficients, not cached RGB.
  for (const camera of [source.centers.slice(0, 3), source.centers.slice(3), new Float32Array(3)]) {
    assert.deepEqual(evaluateGaussianPlyShColors(source, camera), expected);
  }
  assert.equal(expected[0], 0);
  assert.ok(expected[2] > 1);
});

test('complete degree-one PLY coefficients produce view-dependent linear RGB in model coordinates', () => {
  const source = parseGaussianSplatPly(binaryPly([vertex({ f_rest_4: 1 })]));
  const evaluated = evaluateGaussianPlyShColors(source, new Float32Array([0, 0, 0]));
  assert.deepEqual(Array.from(source.colors), [.5, .5, .5]);
  assert.equal(evaluated[0], .5);
  close(evaluated[1], .5 + .4886025119029199);
  assert.equal(evaluated[2], .5);
  assert.throws(() => evaluateGaussianPlyShColors(source, new Float32Array([0, 0, 2])), /coincides/);
  for (const degree of [2, 3] as const) {
    const decoded = parseGaussianSplatPly(fullShPly(degree));
    assert.equal(decoded.shDegree, degree);
    assert.equal(decoded.shCoefficients.length, 3 * (degree + 1) ** 2);
    assert.equal(decoded.shCoefficients.at(-1), .25);
  }
});

test('PLY preparation evaluates retained SH in source order and still rejects invalid culled attributes', () => {
  for (const degree of [0, 1, 2, 3] as const) {
    const source = parseGaussianSplatPly(gaussianPlyFixture(5, degree).buffer);
    source.centers.set([0, 0, 0, 0, 0, -2, 0, 0, -4, 0, 0, 2, 100, 0, -3]);
    const coefficientStride = 3 * (degree + 1) ** 2;
    const saved = source.shCoefficients.slice(), centers = source.centers.slice();
    const model = new THREE.Matrix4(), view = new THREE.Matrix4();
    const options = {
      source, modelToWorld: new Float32Array(model.elements), threeWorldToView: new Float32Array(view.elements),
      threeCameraWorldPosition: new Float32Array([0, 0, 0]), cutoff: .01, tileSize: 16,
      camera: { focalX: 32, focalY: 32, principalX: 16, principalY: 16, near: .1, far: 10, width: 32, height: 32 },
    };
    const subset = (data: Float32Array, stride: number) => data.slice(stride, stride * 3);
    const selected = { ...source, centers: subset(source.centers, 3), covariances: subset(source.covariances, 6),
      opacities: subset(source.opacities, 1), colors: subset(source.colors, 3), shCoefficients: subset(source.shCoefficients, coefficientStride) };
    const expected = evaluateGaussianPlyShColors(selected, options.threeCameraWorldPosition);
    const prepared = prepareGaussianPlyForThreeCamera(options);
    assert.deepEqual(Array.from(prepared.originalIds), [2, 1]);
    assert.deepEqual(prepared.colors, new Float32Array([...expected.slice(3), ...expected.slice(0, 3)]));
    assert.deepEqual(source.shCoefficients, saved);
    assert.deepEqual(source.centers, centers);
    source.shCoefficients[0] = NaN;
    assert.throws(() => prepareGaussianPlyForThreeCamera(options), /SH coefficient/);
    source.shCoefficients.set(saved);
    source.centers[0] = NaN;
    assert.throws(() => prepareGaussianPlyForThreeCamera(options), /center/);
  }
});

test('trained PLY parser rejects truncated, unsupported and invalid source records before preparation', () => {
  const valid = binaryPly([vertex({})]);
  assert.throws(() => parseGaussianSplatPly(valid.slice(0, valid.byteLength - 1)), /truncated/);
  assert.throws(() => parseGaussianSplatPly(binaryPly([vertex({})], fields.filter(name => name !== 'f_dc_2'))), /missing vertex property: f_dc_2/);
  assert.throws(() => parseGaussianSplatPly(binaryPly([vertex({})], fields, { x: 'double' })), /x must use f32/);
  assert.throws(() => parseGaussianSplatPly(binaryPly([vertex({ rot_0: 0 })])), /rotation must be non-zero/);
  assert.throws(() => parseGaussianSplatPly(new TextEncoder().encode('ply\nformat ascii 1.0\nelement vertex 0\nend_header\n').buffer), /binary_little_endian/);
  assert.throws(() => parseGaussianSplatPly(new TextEncoder().encode('ply\nformat binary_little_endian 1.0\nproperty float x\nelement vertex 0\nend_header\n').buffer), /property must follow an element/);
  assert.throws(() => parseGaussianSplatPly(new TextEncoder().encode('ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty list uchar int vertex_indices\nend_header\n').buffer), /list properties/);
  const source = parseGaussianSplatPly(valid);
  const singularAffine = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.throws(() => transformGaussianPlyToCameraSpace(source, singularAffine), /invertible/);
});

test('PLY row decoding preserves unaligned reordered fields across all SH degrees', () => {
  for (const degree of [0, 1, 2, 3] as const) for (const count of [0, 1, 257]) {
    const { buffer } = gaussianPlyFixture(count, degree), before = new Uint8Array(buffer).slice();
    const source = parseGaussianSplatPly(buffer), coefficients = (degree + 1) ** 2;
    assert.equal(source.shDegree, degree);
    assert.equal(source.centers.length, count * 3);
    assert.equal(source.covariances.length, count * 6);
    assert.equal(source.shCoefficients.length, count * coefficients * 3);
    for (let row = 0; row < count; row++) {
      for (let channel = 0; channel < 3; channel++) {
        assert.equal(source.centers[row * 3 + channel], plyValue(['x', 'y', 'z'][channel], row));
        const dc = plyValue(`f_dc_${channel}`, row);
        assert.equal(source.shCoefficients[row * coefficients * 3 + channel], dc);
        assert.equal(source.colors[row * 3 + channel], Math.fround(Math.max(0, dc * .28209479177387814 + .5)));
        for (let basis = 1; basis < coefficients; basis++) {
          assert.equal(source.shCoefficients[(row * coefficients + basis) * 3 + channel],
            plyValue(`f_rest_${channel * (coefficients - 1) + basis - 1}`, row));
        }
      }
      const logit = plyValue('opacity', row), exp = Math.exp(logit);
      assert.equal(source.opacities[row], Math.fround(logit >= 0 ? 1 / (1 + Math.exp(-logit)) : exp / (1 + exp)));
      const covariance = source.covariances.subarray(row * 6, row * 6 + 6);
      for (const [component, axis] of [[0, 0], [3, 1], [5, 2]]) {
        close(covariance[component], Math.exp(2 * plyValue(`scale_${axis}`, row)));
      }
      assert.deepEqual([covariance[1], covariance[2], covariance[4]], [0, 0, 0]);
    }
    assert.deepEqual(new Uint8Array(buffer), before);
  }
});

test('PLY row decoding rejects non-finite fields without retaining scratch values', () => {
  const { buffer, fields, bodyOffset, stride } = gaussianPlyFixture(3, 3), view = new DataView(buffer);
  const reference = parseGaussianSplatPly(buffer);
  for (const { name, offset } of fields) {
    const address = bodyOffset + 2 * stride + offset, value = view.getFloat32(address, true);
    for (const invalid of [NaN, Infinity, -Infinity]) {
      view.setFloat32(address, invalid, true);
      assert.throws(() => parseGaussianSplatPly(buffer), {
        message: `Gaussian PLY ${name} must be finite at vertex 2`,
      });
    }
    view.setFloat32(address, value, true);
  }
  assert.deepEqual(parseGaussianSplatPly(buffer), reference);
  const xOffset = fields.find(field => field.name === 'x')!.offset;
  view.setFloat32(bodyOffset + xOffset, -0, true);
  assert.ok(Object.is(parseGaussianSplatPly(buffer).centers[0], -0));
  new Uint8Array(buffer).fill(0);
  assert.equal(reference.centers[0], -.5);
});

test('PLY covariance decoding keeps chunk boundaries and reports global error indices', () => {
  const count = (1 << 16) + 1, { buffer, fields, stride, bodyOffset } = gaussianPlyFixture(count, 0);
  const source = parseGaussianSplatPly(buffer);
  assert.equal(source.centers.length, count * 3);
  assert.equal(source.covariances.length, count * 6);
  for (const row of [0, count - 2, count - 1]) {
    assert.equal(source.centers[row * 3], plyValue('x', row));
    assert.equal(source.covariances[row * 6], Math.fround(Math.exp(2 * plyValue('scale_0', row))));
  }
  const rotation = fields.find(field => field.name === 'rot_0')!;
  new DataView(buffer).setFloat32(bodyOffset + (count - 1) * stride + rotation.offset, 0, true);
  assert.throws(() => parseGaussianSplatPly(buffer), new RegExp(`rotation must be non-zero at splat ${count - 1}`));
});

test('reusable PLY decoder keeps one bounded scratch capacity across replacement loads', () => {
  const decoder = new GaussianPlyDecoder();
  const large = gaussianPlyFixture((1 << 16) + 1, 0).buffer;
  const small = gaussianPlyFixture(1, 0).buffer;
  assert.equal(decoder.scratchBytes, 14 * 4);
  decoder.decode(large);
  const retained = decoder.scratchBytes;
  assert.equal(retained, (14 + 3 * (1 << 16) + 4 * (1 << 16)) * 4);
  decoder.decode(small);
  assert.equal(decoder.scratchBytes, retained);
  decoder.clear();
  assert.equal(decoder.scratchBytes, 0);
  decoder.decode(small);
  assert.equal(decoder.scratchBytes, 14 * 4 + 7 * 4);
});

test('Three.js model and view matrices compose into the positive-z Gaussian camera convention', () => {
  const model = new THREE.Matrix4().compose(
    new THREE.Vector3(1, -2, -3),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(.2, -.5, .1)),
    new THREE.Vector3(2, 1.5, .75),
  );
  const camera = new THREE.PerspectiveCamera(55, 1.6, .1, 100);
  camera.position.set(4, 3, 7);
  camera.lookAt(1, -2, -3);
  camera.updateMatrixWorld();
  const matrix = composeThreeModelToPositiveZCamera(
    Float32Array.from(model.elements),
    Float32Array.from(camera.matrixWorldInverse.elements),
  );
  const modelCameraPosition = modelCameraPositionFromThreeWorld(
    Float32Array.from(model.elements),
    Float32Array.from(camera.getWorldPosition(new THREE.Vector3()).toArray()),
  );
  const expectedModelCameraPosition = camera.getWorldPosition(new THREE.Vector3()).applyMatrix4(model.clone().invert());
  expectedModelCameraPosition.toArray().forEach((value, index) => close(modelCameraPosition[index], value));
  const expected = new THREE.Matrix4()
    .makeScale(1, 1, -1)
    .multiply(camera.matrixWorldInverse)
    .multiply(model);
  expected.elements.forEach((value, index) => close(matrix[index], value));
  const cameraSource = transformGaussianPlyToCameraSpace({
    centers: new Float32Array([0, 0, 0]),
    covariances: new Float32Array([1, 0, 0, 1, 0, 1]),
    opacities: new Float32Array([.5]),
    colors: new Float32Array([.2, .4, .6]),
    shDegree: 0,
    shCoefficients: new Float32Array([-.3, -.1, .3]),
  }, matrix);
  const expectedCenter = new THREE.Vector3().applyMatrix4(expected);
  [expectedCenter.x, expectedCenter.y, expectedCenter.z].forEach((value, index) => close(cameraSource.centers[index], value));
  assert.ok(cameraSource.centers[2] > 0);
});

test('trained PLY prepares a Three.js camera view without mixing SH and raster coordinate spaces', () => {
  const source = parseGaussianSplatPly(binaryPly([vertex({ f_rest_4: 1 })]));
  const model = new THREE.Matrix4().compose(
    new THREE.Vector3(1, -2, -3),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(.2, -.5, .1)),
    new THREE.Vector3(2, 1.5, .75),
  );
  const camera = new THREE.PerspectiveCamera(55, 1.6, .1, 100);
  camera.position.set(4, 3, 7);
  camera.lookAt(1, -2, -3);
  camera.updateMatrixWorld();
  const modelToWorld = Float32Array.from(model.elements);
  const threeWorldToView = Float32Array.from(camera.matrixWorldInverse.elements);
  const threeCameraWorldPosition = Float32Array.from(camera.getWorldPosition(new THREE.Vector3()).toArray());
  const rasterCamera = { focalX: 256, focalY: 256, principalX: 256, principalY: 160, near: .1, far: 100, width: 512, height: 320 };
  const prepared = prepareGaussianPlyForThreeCamera({
    source, modelToWorld, threeWorldToView, threeCameraWorldPosition,
    cutoff: .1, camera: rasterCamera, tileSize: 32,
  });
  const expectedColors = evaluateGaussianPlyShColors(source, modelCameraPositionFromThreeWorld(modelToWorld, threeCameraWorldPosition));
  const expectedCameraSource = transformGaussianPlyToCameraSpace(source, composeThreeModelToPositiveZCamera(modelToWorld, threeWorldToView));
  const expected = prepareGaussianRaster({ ...expectedCameraSource, colors: expectedColors, cutoff: .1, camera: rasterCamera, tileSize: 32 });
  assert.deepEqual(Array.from(prepared.originalIds), Array.from(expected.originalIds));
  assert.deepEqual(Array.from(prepared.screenCenters), Array.from(expected.screenCenters));
  assert.deepEqual(Array.from(prepared.colors), Array.from(expected.colors));
  assert.deepEqual(Array.from(prepared.depths), Array.from(expected.depths));
  assert.deepEqual(Array.from(prepared.tiles?.packed ?? []), Array.from(expected.tiles?.packed ?? []));
  assert.deepEqual(Array.from(source.colors), [.5, .5, .5]);
  assert.throws(() => prepareGaussianPlyForThreeCamera({
    source, modelToWorld, threeWorldToView, threeCameraWorldPosition: new Float32Array([0, 0]),
    cutoff: .1, camera: rasterCamera,
  }), /three values/);
});

test('prepared PLY views own their attributes independently of sources and other views', () => {
  for (const degree of [0, 1, 2, 3] as const) for (const tiled of [false, true]) {
    const source = parseGaussianSplatPly(gaussianPlyFixture(3, degree).buffer);
    source.opacities[1] = .001;
    const options = { source,
      modelToWorld: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      threeWorldToView: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]),
      threeCameraWorldPosition: new Float32Array([0, 0, 5]), cutoff: .01, filterVariance: .3,
      camera: { focalX: 32, focalY: 32, principalX: 32, principalY: 24, near: .1, far: 100, width: 64, height: 48 },
      clipPlane: { normal: new Float32Array([.2, .1, -1]), offset: -2.5 },
      ...(tiled && { tileSize: 16 }),
    };
    const inputBefore = structuredClone(options);
    const view = prepareGaussianPlyForThreeCamera(options), reference = structuredClone(view);
    assert.ok(view.originalIds.length > 0);
    assert.ok(!view.originalIds.includes(1));
    assert.deepEqual(options, inputBefore);
    for (const value of Object.values(view)) {
      if (ArrayBuffer.isView(value)) (value as Float32Array | Uint32Array).fill(777);
    }
    view.tiles?.packed.fill(777);
    assert.deepEqual(options, inputBefore);
    assert.deepEqual(prepareGaussianPlyForThreeCamera(options), reference);

    const preserved = prepareGaussianPlyForThreeCamera(options);
    for (const value of Object.values(source)) if (value instanceof Float32Array) value.fill(0);
    options.modelToWorld.fill(0); options.threeWorldToView.fill(0); options.threeCameraWorldPosition.fill(0);
    options.clipPlane.normal.fill(0);
    assert.deepEqual(preserved, reference);

    // Invalid attributes must still be checked even when the corresponding splat is culled.
    const invalid = structuredClone(inputBefore);
    invalid.source.colors[3] = NaN;
    assert.throws(() => prepareGaussianPlyForThreeCamera(invalid), /color/);
    invalid.source.colors[3] = 0;
    invalid.source.opacities[1] = -1;
    assert.throws(() => prepareGaussianPlyForThreeCamera(invalid), /opacit/);
  }
});

test('PLY view preparation crosses SH evaluation chunk boundaries and preserves retained splat error indices', () => {
  const count = 8197, degree = 3, stride = 3 * (degree + 1) ** 2;
  const source = {
    centers: new Float32Array(count * 3),
    covariances: new Float32Array(count * 6),
    opacities: new Float32Array(count).fill(0.7),
    colors: new Float32Array(count * 3).fill(0.5),
    shDegree: 3 as const,
    shCoefficients: new Float32Array(count * stride),
  };
  for (let i = 0; i < count; i++) {
    source.centers.set([((i % 97) - 48) * 0.01, ((Math.floor(i / 97) % 89) - 44) * 0.01, 2 + i * 0.0001], i * 3);
    source.covariances.set([0.002, 0, 0, 0.002, 0, 0.002], i * 6);
    for (let j = 0; j < stride; j++) source.shCoefficients[i * stride + j] = ((i + j) % 11 - 5) / 32;
  }
  const options = {
    source,
    modelToWorld: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    threeWorldToView: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]),
    threeCameraWorldPosition: new Float32Array([0, 0, 5]),
    cutoff: 0.01,
    camera: { focalX: 256, focalY: 256, principalX: 256, principalY: 160, near: 0.1, far: 10, width: 512, height: 320 },
  };
  // Coincide the camera position parameter with a retained splat in the second SH chunk (index >= 8192).
  const prepared = prepareGaussianPlyForThreeCamera(options);
  assert.equal(prepared.originalIds.length, count);
  const targetSplat = 8195;
  const origId = prepared.originalIds[targetSplat];
  assert.throws(() => prepareGaussianPlyForThreeCamera({
    ...options,
    threeCameraWorldPosition: source.centers.slice(origId * 3, origId * 3 + 3),
  }), new RegExp(`coincides with splat ${targetSplat}\\b`));
  // Check unrolled validation catches tail components at exact indices.
  const badSh = source.shCoefficients.length - 1;
  source.shCoefficients[badSh] = Infinity;
  assert.throws(() => prepareGaussianPlyForThreeCamera(options), new RegExp(`component ${badSh}\\b`));
});

test('GaussianPlyScene matches prepareGaussianPlyForThreeCamera + packGaussianRasterUpload across SH degrees and clip/tile modes', () => {
  for (const shDegree of [0, 3] as const) {
    const ply = gaussianPlyFixture(64, shDegree).buffer;
    const source = new GaussianPlyDecoder().decode(ply);
    const scene = new GaussianPlyScene(source.centers, source.covariances, source.opacities, source.shCoefficients, source.shDegree);
    assert.equal(scene.splat_count(), source.opacities.length);
    assert.equal(scene.sh_degree(), shDegree);

    const modelToWorld = new Float32Array(new THREE.Matrix4().makeTranslation(0.2, -0.1, 0.05).elements);
    const threeCameraWorldPosition = new Float32Array([0.1, 0.15, 4.5]);
    const threeWorldToView = new Float32Array(new THREE.Matrix4().makeTranslation(0.1, 0.15, 4.5).invert().elements);
    const camera = { focalX: 256, focalY: 256, principalX: 128, principalY: 96, near: 0.1, far: 25, width: 256, height: 192 };
    const worldToCamera = composeThreeModelToPositiveZCamera(modelToWorld, threeWorldToView);
    const modelCameraPos = modelCameraPositionFromThreeWorld(modelToWorld, threeCameraWorldPosition);

    try {
      for (const mode of [
        { clipPlane: { normal: new Float32Array([0.15, -0.1, -1]), offset: -3.2 }, tileSize: 32 },
        { clipPlane: undefined, tileSize: undefined },
      ]) {
        const expected = packGaussianRasterUpload(prepareGaussianPlyForThreeCamera({
          source,
          modelToWorld,
          threeWorldToView,
          threeCameraWorldPosition,
          cutoff: 0.01,
          camera,
          filterVariance: 0.3,
          ...(mode.clipPlane && { clipPlane: mode.clipPlane }),
          ...(mode.tileSize !== undefined && { tileSize: mode.tileSize }),
        }));

        const quadView = scene.prepare_upload(
          worldToCamera, modelCameraPos, 0.01,
          camera.focalX, camera.focalY, camera.principalX, camera.principalY,
          camera.near, camera.far, camera.width, camera.height, 0.3,
          mode.clipPlane !== undefined, mode.clipPlane?.normal ?? new Float32Array(0), mode.clipPlane?.offset ?? 0,
          mode.tileSize ?? 0,
        );
        const cholView = scene.prepare_cholesky_upload(
          worldToCamera, modelCameraPos, 0.01,
          camera.focalX, camera.focalY, camera.principalX, camera.principalY,
          camera.near, camera.far, camera.width, camera.height, 0.3,
          mode.clipPlane !== undefined, mode.clipPlane?.normal ?? new Float32Array(0), mode.clipPlane?.offset ?? 0,
          mode.tileSize ?? 0,
        );

        try {
          const quadSplat = quadView.take_splat_data();
          const quadIds = quadView.take_original_ids();
          const quadTiles = mode.tileSize !== undefined ? quadView.take_tiles_packed() : undefined;
          assert.deepEqual(quadIds, expected.originalIds);
          assert.equal(quadSplat.length, expected.splatData.length);
          for (let i = 0; i < quadSplat.length; i++) assert.ok(Object.is(quadSplat[i], expected.splatData[i]));
          if (expected.tiles) assert.deepEqual(quadTiles, expected.tiles.packed);
          else assert.equal(quadTiles, undefined);

          const cholSplat = cholView.take_splat_data();
          const cholIds = cholView.take_original_ids();
          assert.deepEqual(cholIds, expected.originalIds);
          for (let r = 0; r < cholIds.length; r++) {
            const off = r * 15;
            const cxx = expected.splatData[off + 4], cxy = expected.splatData[off + 5], cyy = expected.splatData[off + 6];
            const root = Math.sqrt(cxx);
            assert.equal(cholSplat[off + 4], Math.fround(root));
            assert.equal(cholSplat[off + 5], Math.fround(cxy / root));
            assert.equal(cholSplat[off + 6], Math.fround(Math.sqrt((cxx * cyy - cxy * cxy) / cxx)));
          }
        } finally {
          quadView.free();
          cholView.free();
        }
      }
    } finally {
      scene.free();
    }
  }
});
