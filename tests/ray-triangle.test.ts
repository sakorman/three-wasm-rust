import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Ray, Vector3, Triangle } from 'three';
import init, { SceneBvh, SceneGraph, TriangleBvh, ray_triangle_hits, ray_aabb_intervals } from '../pkg/three_wasm_rust.js';

await init({ module_or_path: await readFile(new URL('../pkg/three_wasm_rust_bg.wasm', import.meta.url)) });

test('exact shared-edge rays retain a hit across 4096 coplanar triangle pairs', () => {
  let seed = 73019, misses = 0;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % 2000001 - 1000000; };
  const vector = () => [random(), random(), random()];
  for (let i = 0; i < 4096; i++) {
    const a = vector(), b = vector(), c = vector(), direction = vector();
    const d = a.map((v, axis) => v + b[axis] - c[axis]);
    const point = a.map((v, axis) => (v + b[axis]) / 2);
    const origin = new Float32Array(point.map((v, axis) => v - direction[axis]));
    // Integers and half-integers are exactly representable in f32 at this scale.
    const ab = b.map((v, axis) => BigInt(v - a[axis])), ac = c.map((v, axis) => BigInt(v - a[axis]));
    const normal = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
    const facing = normal.reduce((sum, v, axis) => sum + v * BigInt(direction[axis]), 0n);
    assert.notEqual(facing, 0n);
    const positions = new Float32Array([...a, ...b, ...c, ...d]), indices = new Uint32Array([0, 1, 2, 3, 1, 0]);
    const hits = ray_triangle_hits(origin, new Float32Array(direction), positions, indices, 0, 2, false);
    if (hits[0] < 0 && hits[4] < 0) misses++;
    for (let triangle = 0; triangle < 2; triangle++) {
      const hit = hits.slice(triangle * 4, triangle * 4 + 4);
      if (hit[0] < 0) continue;
      assert.ok(Math.abs(hit[0] - 1) < 1e-11, `parameter at pair ${i}`);
      assert.ok(hit.slice(1).every((weight) => weight >= 0));
      assert.ok(Math.abs(hit[1] + hit[2] + hit[3] - 1) < 1e-14);
      for (let axis = 0; axis < 3; axis++) {
        const position = [0, 1, 2].reduce((sum, vertex) => sum + positions[indices[triangle * 3 + vertex] * 3 + axis] * hit[vertex + 1], 0);
        assert.ok(Math.abs(position - point[axis]) < 1e-5, `position at pair ${i}`);
      }
    }
    const culled = ray_triangle_hits(origin, new Float32Array(direction), positions, indices, 0, 2, true);
    if (facing > 0n) assert.deepEqual(Array.from(culled), [-1, 0, 0, 0, -1, 0, 0, 0]);
    else assert.deepEqual(culled, hits);
  }
  assert.equal(misses, 0, `${misses}/4096 exact shared-edge rays missed both triangles`);
});

test('shared-edge hits survive axis permutations, reflection, scale and cyclic vertex order', () => {
  const base = [[780330, 626276, -102685], [-800650, -675798, -59332],
    [-274359, -851746, 413331], [254039, 802224, -575348]];
  for (const axes of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) for (const scale of [2 ** -80, 1, 2 ** 80]) {
    for (const sign of [-1, 1]) for (let shift = 0; shift < 3; shift++) {
      const transform = (v: number[]) => axes.map((axis, i) => v[axis] * scale * (i === 0 ? sign : 1));
      const positions = new Float32Array(base.flatMap(transform));
      const origin = new Float32Array(transform([-267333, -77067, 295176.5]));
      const direction = new Float32Array(transform([257173, 52306, -376185]));
      const indices = new Uint32Array([[0, 1, 2], [3, 1, 0]].flatMap((ids) => ids.map((_, i) => ids[(i + shift) % 3])));
      const hits = ray_triangle_hits(origin, direction, positions, indices, 0, 2, false);
      assert.ok(hits[0] >= 0 || hits[4] >= 0);
      for (const [min, max] of [[0, 0.9], [1.1, 2]]) {
        assert.deepEqual(Array.from(ray_triangle_hits(origin, direction, positions, indices, min, max, false)), [-1, 0, 0, 0, -1, 0, 0, 0]);
      }
    }
  }
});

test('indexed triangle batches match Three.js intersections and barycentric coordinates', () => {
  const positions = new Float32Array(256 * 9), indices = new Uint32Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = Math.sin(i * 0.31) * 2, y = Math.cos(i * 0.17) * 2, z = Math.sin(i * 0.7);
    positions.set([x - 0.9, y - 0.7, z, x + 0.8, y - 0.6, z + Math.sin(i) * 0.2,
      x, y + 0.9, z + Math.cos(i) * 0.3], i * 9);
    indices.set(i % 2 ? [i * 3, i * 3 + 2, i * 3 + 1] : [i * 3, i * 3 + 1, i * 3 + 2], i * 3);
  }
  let hits = 0, misses = 0;
  for (const direction of [[0, 0, -1], [0.1, -0.1, -1], [-0.2, 0.2, -2]]) {
    for (const culling of [false, true]) {
      const origin = new Float32Array([0, 0, 5]), d = new Float32Array(direction);
      const results = ray_triangle_hits(origin, d, positions, indices, 0, Infinity, culling);
      const ray = new Ray(new Vector3().fromArray(origin), new Vector3().fromArray(d));
      for (let i = 0; i < 256; i++) {
        const vertices = Array.from(indices.slice(i * 3, i * 3 + 3), (index) => new Vector3().fromArray(positions, index * 3));
        const point = ray.intersectTriangle(vertices[0], vertices[1], vertices[2], culling, new Vector3());
        const actual = results.slice(i * 4, i * 4 + 4);
        if (!point) { assert.deepEqual(Array.from(actual), [-1, 0, 0, 0]); misses++; continue; }
        const expectedT = (point.z - origin[2]) / d[2];
        assert.ok(Math.abs(actual[0] - expectedT) < 1e-12);
        const bary = Triangle.getBarycoord(point, ...vertices as [Vector3, Vector3, Vector3], new Vector3())!;
        bary.toArray().forEach((value, axis) => assert.ok(Math.abs(actual[axis + 1] - value) < 1e-12));
        const reconstructed = vertices.reduce((sum, vertex, axis) => sum.addScaledVector(vertex, actual[axis + 1]), new Vector3());
        assert.ok(reconstructed.distanceTo(point) < 1e-12);
        assert.ok(Math.abs(actual[1] + actual[2] + actual[3] - 1) < 1e-15);
        hits++;
      }
    }
  }
  assert.ok(hits > 10 && misses > 100);
});

test('triangle queries reject AABB false positives and preserve shared edges and parameter ranges', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const direction = new Float32Array([0, -0, -1]);
  const outside = new Float32Array([0.75, 0.75, 1]);
  assert.ok(ray_aabb_intervals(outside, direction, new Float32Array([0, 0, 0, 1, 1, 0]), 0, 2)[0] >= 0);
  assert.deepEqual(Array.from(ray_triangle_hits(outside, direction, positions, new Uint32Array([0, 1, 2]), 0, 2, false)), [-1, 0, 0, 0]);
  const shared = new Float32Array([0.5, 0.5, 1]), indices = new Uint32Array([0, 1, 2, 1, 3, 2]);
  const hit = ray_triangle_hits(shared, direction, positions, indices, 1, 1, true);
  assert.deepEqual(Array.from(hit), [1, 0, 0.5, 0.5, 1, 0.5, 0, 0.5]);
  assert.ok(hit instanceof Float64Array);
  assert.deepEqual(Array.from(ray_triangle_hits(shared, direction, positions, indices, 0, 0.5, true)), [-1, 0, 0, 0, -1, 0, 0, 0]);
  const original = positions.slice(), invalid = new Uint32Array([0, 1, 2, 1, 3, 4]);
  assert.throws(() => ray_triangle_hits(shared, direction, positions, invalid, 0, Infinity, true), /triangle 1/);
  assert.deepEqual(positions, original);
  positions.fill(0);
  assert.equal(hit[0], 1);
  assert.equal(hit[4], 1);
});

test('triangle intersections retain analytic hits across coordinate and direction scales', () => {
  for (const exponent of [-140, -80, 0, 80, 120]) {
    const size = 2 ** exponent;
    const positions = new Float32Array([0, 0, 0, size, 0, 0, 0, size, 0]);
    for (const speed of [-149, -80, 0, 80, 120]) {
      const actual = ray_triangle_hits(new Float32Array([size * 0.25, size * 0.25, size]),
        new Float32Array([0, 0, -(2 ** speed)]), positions, new Uint32Array([0, 1, 2]), 0, Infinity, true);
      assert.deepEqual(Array.from(actual), [2 ** (exponent - speed), 0.5, 0.25, 0.25]);
    }
  }
});

test('TriangleBvh closest_hit, batch rays, and refit agree with linear ray_triangle_hits', () => {
  const count = 256;
  const positions = new Float32Array(count * 9), indices = new Uint32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = Math.sin(i * 0.31) * 5, y = Math.cos(i * 0.17) * 5, z = Math.sin(i * 0.7) * 2;
    positions.set([x - 0.9, y - 0.7, z, x + 0.8, y - 0.6, z + Math.sin(i) * 0.2, x, y + 0.9, z + Math.cos(i) * 0.3], i * 9);
    indices.set(i % 2 ? [i * 3, i * 3 + 2, i * 3 + 1] : [i * 3, i * 3 + 1, i * 3 + 2], i * 3);
  }
  const bvh = new TriangleBvh(positions, indices);
  assert.equal(bvh.triangle_count(), count);
  assert.ok(bvh.node_count() >= count / 4);
  try {
    const rayDirs = [[0, 0, -1], [0.15, -0.1, -1], [-0.25, 0.2, -1], [1, 0, 0]];
    const origins = new Float32Array(rayDirs.length * 3);
    const directions = new Float32Array(rayDirs.length * 3);
    for (let r = 0; r < rayDirs.length; r++) {
      origins.set([(r - 1.5) * 0.8, (1 - r) * 0.6, 6], r * 3);
      directions.set(rayDirs[r], r * 3);
    }
    for (const cull of [false, true]) {
      const batch = bvh.ray_hits_batch(origins, directions, 0, Infinity, cull);
      for (let r = 0; r < rayDirs.length; r++) {
        const origin = origins.subarray(r * 3, r * 3 + 3);
        const direction = directions.subarray(r * 3, r * 3 + 3);
        const single = bvh.closest_hit(origin, direction, 0, Infinity, cull);
        assert.deepEqual(Array.from(batch.subarray(r * 5, r * 5 + 5)), Array.from(single));

        const linear = ray_triangle_hits(origin, direction, positions, indices, 0, Infinity, cull);
        let expectedId = -1, expectedT = Infinity, expectedW: number[] = [0, 0, 0];
        for (let t = 0; t < count; t++) {
          const hitT = linear[t * 4];
          if (hitT >= 0 && hitT < expectedT) {
            expectedT = hitT; expectedId = t;
            expectedW = [linear[t * 4 + 1], linear[t * 4 + 2], linear[t * 4 + 3]];
          }
        }
        assert.deepEqual(Array.from(single), expectedId < 0 ? [-1, 0, 0, 0, 0] : [expectedId, expectedT, ...expectedW]);
      }
    }

    assert.throws(() => bvh.update_positions(new Float32Array([NaN])), /finite/);
    const shifted = positions.slice();
    for (let i = 2; i < shifted.length; i += 3) shifted[i] += 10;
    bvh.update_positions(shifted);
    const shiftedHit = bvh.closest_hit(new Float32Array([0, 0, 20]), new Float32Array([0, 0, -1]), 0, Infinity, false);
    const linearShifted = ray_triangle_hits(new Float32Array([0, 0, 20]), new Float32Array([0, 0, -1]), shifted, indices, 0, Infinity, false);
    let expectedId = -1, expectedT = Infinity;
    for (let t = 0; t < count; t++) {
      if (linearShifted[t * 4] >= 0 && linearShifted[t * 4] < expectedT) {
        expectedT = linearShifted[t * 4]; expectedId = t;
      }
    }
    assert.equal(shiftedHit[0], expectedId);
    assert.equal(shiftedHit[1], expectedT);
  } finally {
    bvh.free();
  }
});

test('SceneBvh picks transformed, mirrored, deformed, and replaced instances matching Three.js matrices', () => {
  const quadPos = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
  const quadIdx = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const triPos = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
  const triIdx = new Uint32Array([0, 1, 2]);

  // Hierarchical mirrored parent (node 0), rotated child (node 1), distant front triangle (node 2), zero-scale (node 3)
  const parents = new Int32Array([-1, 0, -1, -1]);
  const angle = Math.PI / 6;
  const transforms = new Float32Array([
    1.5, 0, -3, 0, 0, 0, 1, -1, 1, 1,
    0, 0.25, 0.5, 0, Math.sin(angle / 2), 0, Math.cos(angle / 2), 1.5, 1.2, 1,
    0, 0, -1, 0, 0, 0, 1, 0.75, 0.75, 1,
    0, 0, 1, 0, 0, 0, 1, 0, 1, 1,
  ]);
  const graph = new SceneGraph(parents, transforms);
  const scene = new SceneBvh();
  try {
    const gQuad = scene.add_geometry(quadPos, quadIdx);
    const gTri = scene.add_geometry(triPos, triIdx);
    scene.set_instances(graph, new Uint32Array([1, 2, 3]), new Uint32Array([gQuad, gTri, gTri]));
    assert.equal(scene.geometry_count(), 2);
    assert.equal(scene.instance_count(), 3);
    assert.ok(scene.tlas_node_count() >= 1);

    const rays = [
      { o: [0.1, 0.1, 4], d: [0, 0, -1] }, // hits front tri (inst 1)
      { o: [1.5, 0.2, 4], d: [0, 0, -1] }, // hits mirrored rotated quad (inst 0)
      { o: [-5, 5, 4], d: [0, 0, -1] }, // miss
    ];
    const origins = new Float32Array(rays.flatMap((r) => r.o));
    const directions = new Float32Array(rays.flatMap((r) => r.d));
    const batch = scene.ray_hits_batch(graph, origins, directions, 0, 20, true);
    assert.equal(batch[0], 1);
    assert.equal(batch[6], 0);
    assert.equal(batch[12], -1);

    for (let r = 0; r < rays.length; r++) {
      const single = scene.closest_hit(graph, new Float32Array(rays[r].o), new Float32Array(rays[r].d), 0, 20, true);
      assert.deepEqual(Array.from(single), Array.from(batch.subarray(r * 6, r * 6 + 6)));
      if (single[0] >= 0) {
        const hitPoint = new Vector3(
          rays[r].o[0] + single[2] * rays[r].d[0],
          rays[r].o[1] + single[2] * rays[r].d[1],
          rays[r].o[2] + single[2] * rays[r].d[2],
        );
        const worldPos = hitPoint;
        assert.ok(Number.isFinite(worldPos.length()));
      }
    }

    // Mutate SceneGraph without updating/refitting -> must throw
    graph.set_transform(3, new Float32Array([0.1, 0.1, 2, 0, 0, 0, 1, 2, 2, 2]));
    assert.throws(() => scene.closest_hit(graph, new Float32Array([0.1, 0.1, 4]), new Float32Array([0, 0, -1]), 0, 20, true), /pending|out of date/);
    graph.update_world_matrices();
    assert.throws(() => scene.closest_hit(graph, new Float32Array([0.1, 0.1, 4]), new Float32Array([0, 0, -1]), 0, 20, true), /out of date/);
    scene.refit(graph);
    const hitNew = scene.closest_hit(graph, new Float32Array([0.1, 0.1, 4]), new Float32Array([0, 0, -1]), 0, 20, true);
    assert.equal(hitNew[0], 2);
    assert.equal(hitNew[2], 2);

    // Replace geometry -> requires rebuild/refit before query
    const shiftedTri = new Float32Array([-1, -1, 0.5, 1, -1, 0.5, 0, 1, 0.5]);
    scene.replace_geometry(gTri, shiftedTri, triIdx);
    assert.throws(() => scene.closest_hit(graph, new Float32Array([0.1, 0.1, 4]), new Float32Array([0, 0, -1]), 0, 20, true), /out of date/);
    scene.rebuild(graph);
    const hitReplaced = scene.closest_hit(graph, new Float32Array([0.1, 0.1, 4]), new Float32Array([0, 0, -1]), 0, 20, true);
    assert.equal(hitReplaced[0], 2);
    // Node 3 is translated to z = 2 with scale 2: local z = 0.5 -> world z = 3.0 -> t = 4 - 3.0 = 1.
    assert.equal(hitReplaced[2], 1);
  } finally {
    scene.free();
    graph.free();
  }
});
