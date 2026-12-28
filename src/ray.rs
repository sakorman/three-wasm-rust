use crate::bounds::ray_interval;
use wasm_bindgen::prelude::*;

const MAX_TRIANGLES: usize = 100_000;
const MAX_RAYS: usize = 100_000;
const BVH_BINS: usize = 8;
const BVH_LEAF_MAX: usize = 4;
const MISS: [f64; 4] = [-1., 0., 0., 0.];
const CLOSEST_MISS: [f64; 5] = [-1., 0., 0., 0., 0.];

pub(crate) fn validate_ray(
    origin: &[f32],
    direction: &[f32],
    t_min: f64,
    t_max: f64,
) -> Result<(), String> {
    if origin.len() != 3
        || direction.len() != 3
        || origin.iter().chain(direction).any(|v| !v.is_finite())
        || direction.iter().all(|&v| v == 0.)
        || !t_min.is_finite()
        || t_min < 0.
        || t_max.is_nan()
        || t_max < t_min
    {
        return Err("expected a finite ray with nonzero direction and 0 <= t_min <= t_max".into());
    }
    Ok(())
}

#[inline(always)]
fn subtract(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline(always)]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
#[inline(always)]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

struct RayFrame {
    origin: [f64; 3],
    direction: [f64; 3],
    axes: [usize; 3],
    shear: [f64; 2],
}

impl RayFrame {
    fn new(origin: [f64; 3], direction: [f64; 3]) -> Self {
        let mut z = 0;
        for axis in 1..3 {
            if direction[axis].abs() > direction[z].abs() {
                z = axis;
            }
        }
        let x = (z + 1) % 3;
        let y = (z + 2) % 3;
        Self {
            origin,
            direction,
            axes: [x, y, z],
            shear: [direction[x] / direction[z], direction[y] / direction[z]],
        }
    }

    #[inline(always)]
    fn project(&self, vertex: [f64; 3]) -> [f64; 3] {
        let relative = subtract(vertex, self.origin);
        let [x, y, z] = self.axes;
        [
            relative[x] - self.shear[0] * relative[z],
            relative[y] - self.shear[1] * relative[z],
            relative[z] / self.direction[z],
        ]
    }
}

#[inline(always)]
fn intersect_triangle(
    ray: &RayFrame,
    vertices: [[f64; 3]; 3],
    range: [f64; 2],
    cull_back_faces: bool,
) -> [f64; 4] {
    let [a, b, c] = vertices;
    let ab = subtract(b, a);
    let ac = subtract(c, a);
    let facing = dot(cross(ab, ac), ray.direction);
    if facing == 0. || (cull_back_faces && facing > 0.) {
        return MISS;
    }
    let [a, b, c] = [ray.project(a), ray.project(b), ray.project(c)];
    // Reversing a shared edge only reverses its sign, independent of the third vertex.
    let edges = [
        b[0] * c[1] - b[1] * c[0],
        c[0] * a[1] - c[1] * a[0],
        a[0] * b[1] - a[1] * b[0],
    ];
    if edges.iter().any(|&edge| edge < 0.) && edges.iter().any(|&edge| edge > 0.) {
        return MISS;
    }
    let determinant: f64 = edges.iter().sum();
    if determinant == 0. {
        return MISS;
    }
    let weights = edges.map(|edge| edge / determinant);
    let t = dot(weights, [a[2], b[2], c[2]]);
    if !t.is_finite() || t < range[0] || t > range[1] {
        return MISS;
    }
    [t, weights[0], weights[1], weights[2]]
}

#[inline(always)]
fn validate_mesh_inputs(positions: &[f32], indices: &[u32]) -> Result<(), String> {
    if !positions.len().is_multiple_of(3)
        || positions.iter().any(|v| !v.is_finite())
        || !indices.len().is_multiple_of(3)
        || indices.len() / 3 > MAX_TRIANGLES
    {
        return Err("expected finite xyz positions and at most 100000 indexed triangles".into());
    }
    let vertex_count = positions.len() / 3;
    for (index, triangle) in indices.as_chunks::<3>().0.iter().enumerate() {
        if triangle.iter().any(|&id| id as usize >= vertex_count) {
            return Err(format!("invalid vertex index at triangle {index}"));
        }
    }
    Ok(())
}

/// Intersect one ray with indexed triangles in the same coordinate space.
/// Each result is [t, weight_a, weight_b, weight_c], or [-1, 0, 0, 0] for a miss.
#[wasm_bindgen]
pub fn ray_triangle_hits(
    origin: &[f32],
    direction: &[f32],
    positions: &[f32],
    indices: &[u32],
    t_min: f64,
    t_max: f64,
    cull_back_faces: bool,
) -> Result<Vec<f64>, String> {
    validate_ray(origin, direction, t_min, t_max)?;
    validate_mesh_inputs(positions, indices)?;
    let positions = positions.as_chunks::<3>().0;
    let origin: [f32; 3] = origin.try_into().unwrap();
    let direction: [f32; 3] = direction.try_into().unwrap();
    let origin = origin.map(f64::from);
    let direction = direction.map(f64::from);
    let ray = RayFrame::new(origin, direction);
    let mut hits = Vec::with_capacity(indices.len() / 3 * 4);
    for triangle in indices.as_chunks::<3>().0 {
        let vertices = triangle.map(|id| positions[id as usize].map(f64::from));
        hits.extend_from_slice(&intersect_triangle(
            &ray,
            vertices,
            [t_min, t_max],
            cull_back_faces,
        ));
    }
    Ok(hits)
}

#[derive(Clone, Copy)]
struct BvhNode {
    bounds: [f32; 6],
    first_or_right: u32,
    count: u32,
}

fn empty_bounds() -> [f32; 6] {
    [
        f32::INFINITY,
        f32::INFINITY,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
    ]
}

fn union_bounds(a: &[f32; 6], b: &[f32; 6]) -> [f32; 6] {
    [
        a[0].min(b[0]),
        a[1].min(b[1]),
        a[2].min(b[2]),
        a[3].max(b[3]),
        a[4].max(b[4]),
        a[5].max(b[5]),
    ]
}

fn triangle_bounds(positions: &[[f32; 3]], triangle: &[u32; 3]) -> [f32; 6] {
    let a = positions[triangle[0] as usize];
    let b = positions[triangle[1] as usize];
    let c = positions[triangle[2] as usize];
    [
        a[0].min(b[0]).min(c[0]),
        a[1].min(b[1]).min(c[1]),
        a[2].min(b[2]).min(c[2]),
        a[0].max(b[0]).max(c[0]),
        a[1].max(b[1]).max(c[1]),
        a[2].max(b[2]).max(c[2]),
    ]
}

fn bounds_surface_area(bounds: &[f32; 6]) -> f64 {
    let dx = (f64::from(bounds[3]) - f64::from(bounds[0])).max(0.);
    let dy = (f64::from(bounds[4]) - f64::from(bounds[1])).max(0.);
    let dz = (f64::from(bounds[5]) - f64::from(bounds[2])).max(0.);
    2. * (dx * dy + dy * dz + dz * dx)
}

fn build_bvh_node(
    tri_bounds: &[[f32; 6]],
    centroids: &[[f64; 3]],
    tri_order: &mut [u32],
    range_start: usize,
    depth: usize,
    nodes: &mut Vec<BvhNode>,
) -> usize {
    let mut node_bounds = empty_bounds();
    let mut c_min = [f64::INFINITY; 3];
    let mut c_max = [f64::NEG_INFINITY; 3];
    for &id in tri_order.iter() {
        let idx = id as usize;
        node_bounds = union_bounds(&node_bounds, &tri_bounds[idx]);
        let c = centroids[idx];
        for axis in 0..3 {
            c_min[axis] = c_min[axis].min(c[axis]);
            c_max[axis] = c_max[axis].max(c[axis]);
        }
    }
    let node_index = nodes.len();
    if tri_order.len() <= BVH_LEAF_MAX {
        nodes.push(BvhNode {
            bounds: node_bounds,
            first_or_right: range_start as u32,
            count: tri_order.len() as u32,
        });
        return node_index;
    }

    let mut best_axis = None;
    let mut best_split = 0_usize;
    let mut best_cost = f64::INFINITY;
    if depth < 40 {
        for axis in 0..3 {
            let span = c_max[axis] - c_min[axis];
            if !span.is_finite() || span <= 0. {
                continue;
            }
            let mut counts = [0_usize; BVH_BINS];
            let mut bins = [empty_bounds(); BVH_BINS];
            let scale = BVH_BINS as f64 / span;
            for &id in tri_order.iter() {
                let idx = id as usize;
                let bin =
                    (((centroids[idx][axis] - c_min[axis]) * scale) as usize).min(BVH_BINS - 1);
                counts[bin] += 1;
                bins[bin] = union_bounds(&bins[bin], &tri_bounds[idx]);
            }
            let mut right_counts = [0_usize; BVH_BINS];
            let mut right_areas = [0_f64; BVH_BINS];
            let mut acc_count = 0_usize;
            let mut acc_bounds = empty_bounds();
            for bin in (1..BVH_BINS).rev() {
                acc_count += counts[bin];
                if counts[bin] > 0 {
                    acc_bounds = union_bounds(&acc_bounds, &bins[bin]);
                }
                right_counts[bin] = acc_count;
                right_areas[bin] = if acc_count > 0 {
                    bounds_surface_area(&acc_bounds)
                } else {
                    0.
                };
            }
            acc_count = 0;
            acc_bounds = empty_bounds();
            for split in 1..BVH_BINS {
                acc_count += counts[split - 1];
                if counts[split - 1] > 0 {
                    acc_bounds = union_bounds(&acc_bounds, &bins[split - 1]);
                }
                if acc_count == 0 || right_counts[split] == 0 {
                    continue;
                }
                let cost = acc_count as f64 * bounds_surface_area(&acc_bounds)
                    + right_counts[split] as f64 * right_areas[split];
                if cost < best_cost {
                    best_cost = cost;
                    best_axis = Some((axis, c_min[axis], scale));
                    best_split = split;
                }
            }
        }
    }

    let mid = if let Some((axis, min_val, scale)) = best_axis {
        let mut left = 0_usize;
        let mut right = tri_order.len();
        while left < right {
            let idx = tri_order[left] as usize;
            let bin = (((centroids[idx][axis] - min_val) * scale) as usize).min(BVH_BINS - 1);
            if bin < best_split {
                left += 1;
            } else {
                right -= 1;
                tri_order.swap(left, right);
            }
        }
        if left == 0 || left == tri_order.len() {
            tri_order.len() / 2
        } else {
            left
        }
    } else {
        tri_order.len() / 2
    };

    nodes.push(BvhNode {
        bounds: node_bounds,
        first_or_right: 0,
        count: 0,
    });
    let (left_slice, right_slice) = tri_order.split_at_mut(mid);
    build_bvh_node(
        tri_bounds,
        centroids,
        left_slice,
        range_start,
        depth + 1,
        nodes,
    );
    let right_node = build_bvh_node(
        tri_bounds,
        centroids,
        right_slice,
        range_start + mid,
        depth + 1,
        nodes,
    );
    nodes[node_index].first_or_right = right_node as u32;
    node_index
}

/// Conservative AABB BVH over an indexed triangle mesh for exact ray queries.
#[wasm_bindgen]
pub struct TriangleBvh {
    positions: Vec<[f32; 3]>,
    indices: Vec<[u32; 3]>,
    nodes: Vec<BvhNode>,
    tri_order: Vec<u32>,
}

impl TriangleBvh {
    fn trace_closest(
        &self,
        origin: [f32; 3],
        direction: [f32; 3],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> [f64; 5] {
        if self.nodes.is_empty() {
            return CLOSEST_MISS;
        }
        let root_hit = ray_interval(&self.nodes[0].bounds, &origin, &direction, t_min, t_max);
        if root_hit[0] < 0. {
            return CLOSEST_MISS;
        }
        let ray = RayFrame::new(origin.map(f64::from), direction.map(f64::from));
        let mut best_t = t_max;
        let mut best_tri = u32::MAX;
        let mut best_weights = [0.; 3];
        let mut stack = [(0_u32, 0_f64); 64];
        let mut sp = 1_usize;
        stack[0] = (0, root_hit[0]);
        while sp > 0 {
            sp -= 1;
            let (node_index, node_enter) = stack[sp];
            if node_enter > best_t {
                continue;
            }
            let node = self.nodes[node_index as usize];
            if node.count > 0 {
                let start = node.first_or_right as usize;
                let end = start + node.count as usize;
                for &tri_id in &self.tri_order[start..end] {
                    let triangle = self.indices[tri_id as usize];
                    let vertices = triangle.map(|id| self.positions[id as usize].map(f64::from));
                    let hit = intersect_triangle(&ray, vertices, [t_min, best_t], cull_back_faces);
                    if hit[0] >= 0. && (hit[0] < best_t || (hit[0] == best_t && tri_id < best_tri))
                    {
                        best_t = hit[0];
                        best_tri = tri_id;
                        best_weights = [hit[1], hit[2], hit[3]];
                    }
                }
                continue;
            }
            let left_idx = node_index + 1;
            let right_idx = node.first_or_right;
            let left_hit = ray_interval(
                &self.nodes[left_idx as usize].bounds,
                &origin,
                &direction,
                t_min,
                best_t,
            );
            let right_hit = ray_interval(
                &self.nodes[right_idx as usize].bounds,
                &origin,
                &direction,
                t_min,
                best_t,
            );
            match (left_hit[0] >= 0., right_hit[0] >= 0.) {
                (true, true) => {
                    if left_hit[0] <= right_hit[0] {
                        stack[sp] = (right_idx, right_hit[0]);
                        stack[sp + 1] = (left_idx, left_hit[0]);
                    } else {
                        stack[sp] = (left_idx, left_hit[0]);
                        stack[sp + 1] = (right_idx, right_hit[0]);
                    }
                    sp += 2;
                }
                (true, false) => {
                    stack[sp] = (left_idx, left_hit[0]);
                    sp += 1;
                }
                (false, true) => {
                    stack[sp] = (right_idx, right_hit[0]);
                    sp += 1;
                }
                (false, false) => {}
            }
        }
        if best_tri == u32::MAX {
            CLOSEST_MISS
        } else {
            [
                f64::from(best_tri),
                best_t,
                best_weights[0],
                best_weights[1],
                best_weights[2],
            ]
        }
    }
}

#[wasm_bindgen]
impl TriangleBvh {
    #[wasm_bindgen(constructor)]
    pub fn new(positions: &[f32], indices: &[u32]) -> Result<TriangleBvh, String> {
        validate_mesh_inputs(positions, indices)?;
        let stored_positions = positions.as_chunks::<3>().0.to_vec();
        let stored_indices = indices.as_chunks::<3>().0.to_vec();
        let tri_count = stored_indices.len();
        if tri_count == 0 {
            return Ok(Self {
                positions: stored_positions,
                indices: stored_indices,
                nodes: Vec::new(),
                tri_order: Vec::new(),
            });
        }
        let mut tri_bounds = Vec::with_capacity(tri_count);
        let mut centroids = Vec::with_capacity(tri_count);
        for triangle in &stored_indices {
            let bounds = triangle_bounds(&stored_positions, triangle);
            centroids.push([
                0.5 * (f64::from(bounds[0]) + f64::from(bounds[3])),
                0.5 * (f64::from(bounds[1]) + f64::from(bounds[4])),
                0.5 * (f64::from(bounds[2]) + f64::from(bounds[5])),
            ]);
            tri_bounds.push(bounds);
        }
        let mut tri_order: Vec<u32> = (0..tri_count as u32).collect();
        let mut nodes = Vec::with_capacity(tri_count * 2);
        build_bvh_node(&tri_bounds, &centroids, &mut tri_order, 0, 0, &mut nodes);
        Ok(Self {
            positions: stored_positions,
            indices: stored_indices,
            nodes,
            tri_order,
        })
    }

    pub fn triangle_count(&self) -> usize {
        self.indices.len()
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    /// Update vertex positions and refit BVH AABBs bottom-up without reallocating topology.
    pub fn update_positions(&mut self, positions: &[f32]) -> Result<(), String> {
        if positions.len() != self.positions.len() * 3 || positions.iter().any(|v| !v.is_finite()) {
            return Err("expected finite xyz positions matching vertex count".into());
        }
        self.positions.copy_from_slice(positions.as_chunks::<3>().0);
        for node_index in (0..self.nodes.len()).rev() {
            let node = self.nodes[node_index];
            let bounds = if node.count > 0 {
                let start = node.first_or_right as usize;
                let end = start + node.count as usize;
                let mut merged = empty_bounds();
                for &tri_id in &self.tri_order[start..end] {
                    merged = union_bounds(
                        &merged,
                        &triangle_bounds(&self.positions, &self.indices[tri_id as usize]),
                    );
                }
                merged
            } else {
                let left = self.nodes[node_index + 1].bounds;
                let right = self.nodes[node.first_or_right as usize].bounds;
                union_bounds(&left, &right)
            };
            self.nodes[node_index].bounds = bounds;
        }
        Ok(())
    }

    /// Find the closest hit: `[triangle_index, t, weight_a, weight_b, weight_c]` or `[-1, 0, 0, 0, 0]`.
    pub fn closest_hit(
        &self,
        origin: &[f32],
        direction: &[f32],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> Result<Vec<f64>, String> {
        validate_ray(origin, direction, t_min, t_max)?;
        let origin: [f32; 3] = origin.try_into().unwrap();
        let direction: [f32; 3] = direction.try_into().unwrap();
        Ok(self
            .trace_closest(origin, direction, t_min, t_max, cull_back_faces)
            .to_vec())
    }

    /// Find the closest hit for each ray in packed `[x, y, z, ...]` batches.
    pub fn ray_hits_batch(
        &self,
        origins: &[f32],
        directions: &[f32],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> Result<Vec<f64>, String> {
        if !origins.len().is_multiple_of(3)
            || origins.len() != directions.len()
            || origins.len() / 3 > MAX_RAYS
        {
            return Err(
                "expected matching finite xyz origin and direction pairs, at most 100000 rays"
                    .into(),
            );
        }
        let origin_chunks = origins.as_chunks::<3>().0;
        let direction_chunks = directions.as_chunks::<3>().0;
        for (origin, direction) in origin_chunks.iter().zip(direction_chunks) {
            validate_ray(origin, direction, t_min, t_max)?;
        }
        let mut results = Vec::with_capacity(origin_chunks.len() * 5);
        for (&origin, &direction) in origin_chunks.iter().zip(direction_chunks) {
            results.extend_from_slice(&self.trace_closest(
                origin,
                direction,
                t_min,
                t_max,
                cull_back_faces,
            ));
        }
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TRIANGLE: [f32; 9] = [0., 0., 0., 1., 0., 0., 0., 1., 0.];

    #[test]
    fn shared_edges_do_not_fall_between_adjacent_triangles() {
        let positions = [
            780330., 626276., -102685., -800650., -675798., -59332., -274359., -851746., 413331.,
            254039., 802224., -575348.,
        ];
        let first = [0, 1, 2];
        let second = [3, 1, 0];
        for shift_a in 0..3 {
            for shift_b in 0..3 {
                let indices: Vec<_> = (0..3)
                    .map(|i| first[(i + shift_a) % 3])
                    .chain((0..3).map(|i| second[(i + shift_b) % 3]))
                    .collect();
                let hits = ray_triangle_hits(
                    &[-267333., -77067., 295176.5],
                    &[257173., 52306., -376185.],
                    &positions,
                    &indices,
                    0.,
                    2.,
                    false,
                )
                .unwrap();
                assert!(hits[0] >= 0. || hits[4] >= 0., "{indices:?}: {hits:?}");
                for hit in hits.as_chunks::<4>().0.iter().filter(|hit| hit[0] >= 0.) {
                    assert!((hit[0] - 1.).abs() < 1e-14);
                    assert!(hit[1..].iter().all(|&weight| weight >= 0.));
                    assert!((hit[1..].iter().sum::<f64>() - 1.).abs() < 1e-14);
                }
            }
        }
    }

    #[test]
    fn oblique_collinear_and_parallel_triangles_remain_misses() {
        for (positions, direction) in [
            ([0., 0., 0., 1., 2., 3., 2., 4., 6.], [2., -3., 7.]),
            ([0., 0., 0., 1., 2., 3., 2., -1., 4.], [3., 1., 7.]),
        ] {
            assert_eq!(
                ray_triangle_hits(
                    &[0.5, 0.5, 1.],
                    &direction,
                    &positions,
                    &[0, 1, 2],
                    0.,
                    f64::INFINITY,
                    false,
                )
                .unwrap(),
                MISS
            );
        }
    }

    #[test]
    fn triangle_hits_report_vertex_weights_and_surface_parameters() {
        for (point, weights) in [
            ([0.25, 0.25, 1.], [0.5, 0.25, 0.25]),
            ([0., 0., 1.], [1., 0., 0.]),
            ([0.5, 0.5, 1.], [0., 0.5, 0.5]),
        ] {
            let hit = ray_triangle_hits(
                &point,
                &[0., 0., -1.],
                &TRIANGLE,
                &[0, 1, 2],
                0.,
                f64::INFINITY,
                true,
            )
            .unwrap();
            assert_eq!(hit, [1., weights[0], weights[1], weights[2]]);
        }
        assert_eq!(
            ray_triangle_hits(
                &[0.75, 0.75, 1.],
                &[0., 0., -1.],
                &TRIANGLE,
                &[0, 1, 2],
                0.,
                2.,
                false
            )
            .unwrap(),
            MISS
        );
    }

    #[test]
    fn winding_culling_and_parameter_clipping_are_explicit() {
        for order in [[0, 1, 2], [0, 2, 1]] {
            let both_sides = ray_triangle_hits(
                &[0.25, 0.25, -1.],
                &[0., 0., 2.],
                &TRIANGLE,
                &order,
                0.5,
                0.5,
                false,
            )
            .unwrap();
            assert_eq!(both_sides, [0.5, 0.5, 0.25, 0.25]);
            let culled = ray_triangle_hits(
                &[0.25, 0.25, -1.],
                &[0., 0., 2.],
                &TRIANGLE,
                &order,
                0.,
                1.,
                true,
            )
            .unwrap();
            assert_eq!(culled[0], if order[1] == 1 { -1. } else { 0.5 });
        }
        assert_eq!(
            ray_triangle_hits(
                &[0.25, 0.25, 1.],
                &[0., 0., -1.],
                &TRIANGLE,
                &[0, 1, 2],
                0.,
                0.5,
                false
            )
            .unwrap(),
            MISS
        );
    }

    #[test]
    fn coplanar_parallel_and_degenerate_triangles_have_no_unique_hit() {
        for (origin, direction, indices) in [
            ([0.25, 0.25, 0.], [1., 0., 0.], [0, 1, 2]),
            ([0.25, 0.25, 1.], [1., 0., 0.], [0, 1, 2]),
            ([0.25, 0.25, 1.], [0., 0., -1.], [0, 0, 2]),
        ] {
            assert_eq!(
                ray_triangle_hits(
                    &origin,
                    &direction,
                    &TRIANGLE,
                    &indices,
                    0.,
                    f64::INFINITY,
                    false
                )
                .unwrap(),
                MISS
            );
        }
        assert_eq!(
            ray_triangle_hits(
                &[0.25, 0.25, 0.],
                &[0., 0., -1.],
                &TRIANGLE,
                &[0, 1, 2],
                0.,
                0.,
                false
            )
            .unwrap(),
            [0., 0.5, 0.25, 0.25]
        );
    }

    #[test]
    fn nonzero_small_triangles_and_directions_do_not_use_absolute_epsilon() {
        for scale in [2_f64.powi(-140) as f32, 1., 2_f64.powi(120) as f32] {
            let positions = TRIANGLE.map(|v| v * scale);
            let hit = ray_triangle_hits(
                &[scale * 0.25, scale * 0.25, scale],
                &[0., 0., -scale],
                &positions,
                &[0, 1, 2],
                0.,
                f64::INFINITY,
                true,
            )
            .unwrap();
            assert_eq!(hit, [1., 0.5, 0.25, 0.25]);
        }
        let hit = ray_triangle_hits(
            &[0.25, 0.25, 1.],
            &[0., 0., -f32::from_bits(1)],
            &TRIANGLE,
            &[0, 1, 2],
            0.,
            f64::INFINITY,
            true,
        )
        .unwrap();
        assert_eq!(hit[0], 2_f64.powi(149));
    }

    #[test]
    fn malformed_batches_are_rejected_before_producing_hits() {
        let origin = [0., 0., 1.];
        let direction = [0., 0., -1.];
        assert!(
            ray_triangle_hits(&origin, &direction, &[0.; 8], &[0, 1, 2], 0., 1., false).is_err()
        );
        assert!(ray_triangle_hits(
            &origin,
            &direction,
            &[f32::NAN; 9],
            &[0, 1, 2],
            0.,
            1.,
            false
        )
        .is_err());
        assert!(ray_triangle_hits(&origin, &direction, &TRIANGLE, &[0, 1], 0., 1., false).is_err());
        assert!(ray_triangle_hits(
            &origin,
            &direction,
            &TRIANGLE,
            &[0, 1, 2, 0, 1, 3],
            0.,
            1.,
            false
        )
        .unwrap_err()
        .contains("triangle 1"));
        assert!(
            ray_triangle_hits(&origin, &[0.; 3], &TRIANGLE, &[0, 1, 2], 0., 1., false).is_err()
        );
        assert!(
            ray_triangle_hits(&origin, &direction, &TRIANGLE, &[0, 1, 2], 2., 1., false).is_err()
        );
        assert!(ray_triangle_hits(
            &origin,
            &direction,
            &TRIANGLE,
            &vec![0; (MAX_TRIANGLES + 1) * 3],
            0.,
            1.,
            false
        )
        .is_err());
        assert_eq!(
            ray_triangle_hits(&origin, &direction, &[], &[], 0., 1., false).unwrap(),
            []
        );
    }

    #[test]
    fn bvh_matches_linear_hits_across_scales_ties_and_degenerate_splits() {
        let mut positions = Vec::new();
        let mut indices = Vec::new();
        // Mix multi-scale triangles, coincident centroids, and exponential outliers to exercise depth fallback.
        for i in 0..80_u32 {
            let x = (i % 10) as f32 * 1.5 - 7.0;
            let y = (i / 10) as f32 * 1.5 - 5.0;
            let z = ((i * 7) % 11) as f32 * 0.25;
            let base = (positions.len() / 3) as u32;
            positions.extend_from_slice(&[x, y, z, x + 1.2, y, z + 0.1, x + 0.3, y + 1.1, z - 0.1]);
            indices.extend_from_slice(&[base, base + 1, base + 2]);
        }
        // Duplicate exact coplanar triangle at different index to verify tie-breaking chooses smaller ID.
        let dup_base = (positions.len() / 3) as u32;
        positions.extend_from_slice(&[
            0., 0., 5., 2., 0., 5., 0., 2., 5., 0., 0., 5., 2., 0., 5., 0., 2., 5.,
        ]);
        let tri_first = (indices.len() / 3) as u32;
        indices.extend_from_slice(&[
            dup_base,
            dup_base + 1,
            dup_base + 2,
            dup_base + 3,
            dup_base + 4,
            dup_base + 5,
        ]);
        // Coincident centroids + exponential outlier triangles.
        for exp in 0..50_i32 {
            let s = 2_f32.powi(exp - 20);
            let base = (positions.len() / 3) as u32;
            positions.extend_from_slice(&[s, 0., -2., s + 0.1 * s, 0.1 * s, -2., s, 0.2 * s, -2.]);
            indices.extend_from_slice(&[base, base + 1, base + 2]);
        }

        let bvh = TriangleBvh::new(&positions, &indices).unwrap();
        assert_eq!(bvh.triangle_count(), indices.len() / 3);
        assert!(bvh.node_count() > 1);

        let origins = [
            0.25_f32, 0.25, 10., -4.0, -2.0, 10., 100., 100., 10., 0.5, 0.5, 5.0,
        ];
        let directions = [0., 0., -1., 0.1, -0.05, -1., 0., 0., -1., 0., 0., -1.];
        for cull in [false, true] {
            let batch = bvh
                .ray_hits_batch(&origins, &directions, 0., f64::INFINITY, cull)
                .unwrap();
            for r in 0..4 {
                let o = &origins[r * 3..r * 3 + 3];
                let d = &directions[r * 3..r * 3 + 3];
                let single = bvh.closest_hit(o, d, 0., f64::INFINITY, cull).unwrap();
                assert_eq!(&batch[r * 5..r * 5 + 5], &single[..]);

                let linear =
                    ray_triangle_hits(o, d, &positions, &indices, 0., f64::INFINITY, cull).unwrap();
                let mut expected_id = -1.0;
                let mut expected_t = f64::INFINITY;
                let mut expected_w = [0.; 3];
                for (tri_id, chunk) in linear.as_chunks::<4>().0.iter().enumerate() {
                    if chunk[0] >= 0. && chunk[0] < expected_t {
                        expected_t = chunk[0];
                        expected_id = tri_id as f64;
                        expected_w = [chunk[1], chunk[2], chunk[3]];
                    }
                }
                if expected_id < 0. {
                    assert_eq!(single, CLOSEST_MISS);
                } else {
                    assert_eq!(
                        single,
                        [
                            expected_id,
                            expected_t,
                            expected_w[0],
                            expected_w[1],
                            expected_w[2]
                        ]
                    );
                }
            }
        }
        let tie = bvh
            .closest_hit(&[0.25, 0.25, 8.], &[0., 0., -1.], 0., 4., true)
            .unwrap();
        assert_eq!(tie[0], f64::from(tri_first));

        let empty = TriangleBvh::new(&[], &[]).unwrap();
        assert_eq!(empty.triangle_count(), 0);
        assert_eq!(empty.node_count(), 0);
        assert_eq!(
            empty
                .closest_hit(&[0., 0., 1.], &[0., 0., -1.], 0., 10., false)
                .unwrap(),
            CLOSEST_MISS
        );
    }

    #[test]
    fn bvh_update_positions_refits_aabbs_and_rejects_invalid_inputs_transactionally() {
        let mut positions = vec![
            0., 0., 0., 2., 0., 0., 0., 2., 0., 0., 0., 2., 2., 0., 2., 0., 2., 2., -5., -5., -1.,
            -3., -5., -1., -5., -3., -1., 5., 5., 1., 7., 5., 1., 5., 7., 1., 0., 10., 0., 2., 10.,
            0., 0., 12., 0.,
        ];
        let indices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
        let mut bvh = TriangleBvh::new(&positions, &indices).unwrap();

        assert_eq!(
            bvh.closest_hit(&[0.25, 0.25, 5.], &[0., 0., -1.], 0., 10., false)
                .unwrap()[0],
            1.
        );
        // Invalid length or NaN must preserve original BVH bounds and hits.
        assert!(bvh
            .update_positions(&positions[..positions.len() - 1])
            .is_err());
        let mut bad = positions.clone();
        bad[3] = f32::NAN;
        assert!(bvh.update_positions(&bad).is_err());
        assert_eq!(
            bvh.closest_hit(&[0.25, 0.25, 5.], &[0., 0., -1.], 0., 10., false)
                .unwrap()[0],
            1.
        );

        // Move triangle 0 above triangle 1 (z = 4.0) and shift triangle 2 into a new region.
        positions[2] = 4.;
        positions[5] = 4.;
        positions[8] = 4.;
        positions[18] = 10.;
        positions[21] = 12.;
        positions[24] = 10.;
        bvh.update_positions(&positions).unwrap();

        let moved_front = bvh
            .closest_hit(&[0.25, 0.25, 5.], &[0., 0., -1.], 0., 10., false)
            .unwrap();
        assert_eq!(moved_front[0], 0.);
        assert_eq!(moved_front[1], 1.);
        let moved_far = bvh
            .closest_hit(&[10.25, -4.75, 5.], &[0., 0., -1.], 0., 10., false)
            .unwrap();
        assert_eq!(moved_far[0], 2.);
    }
}
