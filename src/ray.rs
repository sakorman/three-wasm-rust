use crate::bounds::{ray_interval, ray_interval_f64, transform_aabb};
use crate::math::Mat4;
use crate::{SceneGraph, SceneSnapshot, MAX_NODES};
use wasm_bindgen::prelude::*;

const MAX_TRIANGLES: usize = 100_000;
const MAX_RAYS: usize = 100_000;
const BVH_BINS: usize = 8;
const BVH_LEAF_MAX: usize = 4;
const TLAS_LEAF_MAX: usize = 2;
const MISS: [f64; 4] = [-1., 0., 0., 0.];
const CLOSEST_MISS: [f64; 5] = [-1., 0., 0., 0., 0.];
const SCENE_MISS: [f64; 6] = [-1., 0., 0., 0., 0., 0.];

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
    item_bounds: &[[f32; 6]],
    centroids: &[[f64; 3]],
    order: &mut [u32],
    range_start: usize,
    depth: usize,
    leaf_max: usize,
    nodes: &mut Vec<BvhNode>,
) -> usize {
    let mut node_bounds = empty_bounds();
    let mut c_min = [f64::INFINITY; 3];
    let mut c_max = [f64::NEG_INFINITY; 3];
    for &id in order.iter() {
        let idx = id as usize;
        node_bounds = union_bounds(&node_bounds, &item_bounds[idx]);
        let c = centroids[idx];
        for axis in 0..3 {
            c_min[axis] = c_min[axis].min(c[axis]);
            c_max[axis] = c_max[axis].max(c[axis]);
        }
    }
    let node_index = nodes.len();
    if order.len() <= leaf_max {
        nodes.push(BvhNode {
            bounds: node_bounds,
            first_or_right: range_start as u32,
            count: order.len() as u32,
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
            for &id in order.iter() {
                let idx = id as usize;
                let bin =
                    (((centroids[idx][axis] - c_min[axis]) * scale) as usize).min(BVH_BINS - 1);
                counts[bin] += 1;
                bins[bin] = union_bounds(&bins[bin], &item_bounds[idx]);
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
        let mut right = order.len();
        while left < right {
            let idx = order[left] as usize;
            let bin = (((centroids[idx][axis] - min_val) * scale) as usize).min(BVH_BINS - 1);
            if bin < best_split {
                left += 1;
            } else {
                right -= 1;
                order.swap(left, right);
            }
        }
        if left == 0 || left == order.len() {
            order.len() / 2
        } else {
            left
        }
    } else {
        order.len() / 2
    };

    nodes.push(BvhNode {
        bounds: node_bounds,
        first_or_right: 0,
        count: 0,
    });
    let (left_slice, right_slice) = order.split_at_mut(mid);
    build_bvh_node(
        item_bounds,
        centroids,
        left_slice,
        range_start,
        depth + 1,
        leaf_max,
        nodes,
    );
    let right_node = build_bvh_node(
        item_bounds,
        centroids,
        right_slice,
        range_start + mid,
        depth + 1,
        leaf_max,
        nodes,
    );
    nodes[node_index].first_or_right = right_node as u32;
    node_index
}

fn refit_bvh_nodes(nodes: &mut [BvhNode], order: &[u32], leaf_bounds: impl Fn(&[u32]) -> [f32; 6]) {
    for node_index in (0..nodes.len()).rev() {
        let node = nodes[node_index];
        let bounds = if node.count > 0 {
            let start = node.first_or_right as usize;
            let end = start + node.count as usize;
            leaf_bounds(&order[start..end])
        } else {
            let left = nodes[node_index + 1].bounds;
            let right = nodes[node.first_or_right as usize].bounds;
            union_bounds(&left, &right)
        };
        nodes[node_index].bounds = bounds;
    }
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
        self.trace_closest_f64(
            origin.map(f64::from),
            direction.map(f64::from),
            t_min,
            t_max,
            cull_back_faces,
        )
    }

    fn trace_closest_f64(
        &self,
        origin: [f64; 3],
        direction: [f64; 3],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> [f64; 5] {
        if self.nodes.is_empty() {
            return CLOSEST_MISS;
        }
        let root_hit = ray_interval_f64(&self.nodes[0].bounds, &origin, &direction, t_min, t_max);
        if root_hit[0] < 0. {
            return CLOSEST_MISS;
        }
        let ray = RayFrame::new(origin, direction);
        let mut best_t = t_max;
        let mut best_tri = u32::MAX;
        let mut best_weights = [0.; 3];
        let mut stack = [(0_u32, 0_f64); 128];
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
            let left_hit = ray_interval_f64(
                &self.nodes[left_idx as usize].bounds,
                &origin,
                &direction,
                t_min,
                best_t,
            );
            let right_hit = ray_interval_f64(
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
        build_bvh_node(
            &tri_bounds,
            &centroids,
            &mut tri_order,
            0,
            0,
            BVH_LEAF_MAX,
            &mut nodes,
        );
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
        refit_bvh_nodes(&mut self.nodes, &self.tri_order, |tri_ids| {
            let mut merged = empty_bounds();
            for &tri_id in tri_ids {
                merged = union_bounds(
                    &merged,
                    &triangle_bounds(&self.positions, &self.indices[tri_id as usize]),
                );
            }
            merged
        });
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
        let (origin_chunks, direction_chunks) =
            validate_ray_batch(origins, directions, t_min, t_max)?;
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

type RayChunks<'a> = (&'a [[f32; 3]], &'a [[f32; 3]]);

fn validate_ray_batch<'a>(
    origins: &'a [f32],
    directions: &'a [f32],
    t_min: f64,
    t_max: f64,
) -> Result<RayChunks<'a>, String> {
    if !origins.len().is_multiple_of(3)
        || origins.len() != directions.len()
        || origins.len() / 3 > MAX_RAYS
    {
        return Err(
            "expected matching finite xyz origin and direction pairs, at most 100000 rays".into(),
        );
    }
    let origin_chunks = origins.as_chunks::<3>().0;
    let direction_chunks = directions.as_chunks::<3>().0;
    for (origin, direction) in origin_chunks.iter().zip(direction_chunks) {
        validate_ray(origin, direction, t_min, t_max)?;
    }
    Ok((origin_chunks, direction_chunks))
}

#[derive(Clone, Copy)]
struct SceneInstance {
    node: u32,
    geometry: u32,
    bounds: [f32; 6],
    inv_rows: [[f64; 3]; 3],
    translation: [f64; 3],
    pickable: bool,
}

fn compute_instance_record(
    graph: &SceneGraph,
    node: u32,
    geometry: u32,
    geometries: &[TriangleBvh],
    index: usize,
) -> Result<SceneInstance, String> {
    let offset = node as usize * 16;
    let world: &Mat4 = graph.worlds[offset..offset + 16].try_into().unwrap();
    let translation = [
        f64::from(world[12]),
        f64::from(world[13]),
        f64::from(world[14]),
    ];
    let Some(local_bounds) = geometries[geometry as usize]
        .nodes
        .first()
        .map(|n| n.bounds)
    else {
        return Ok(SceneInstance {
            node,
            geometry,
            bounds: [0.; 6],
            inv_rows: [[0.; 3]; 3],
            translation,
            pickable: false,
        });
    };
    let bounds = transform_aabb(world, &local_bounds)
        .map_err(|error| format!("{error} at instance {index}"))?;
    let c0 = [world[0], world[1], world[2]].map(f64::from);
    let c1 = [world[4], world[5], world[6]].map(f64::from);
    let c2 = [world[8], world[9], world[10]].map(f64::from);
    let cof0 = cross(c1, c2);
    let cof1 = cross(c2, c0);
    let cof2 = cross(c0, c1);
    let det = dot(c0, cof0);
    if det == 0. || !det.is_finite() {
        return Ok(SceneInstance {
            node,
            geometry,
            bounds,
            inv_rows: [[0.; 3]; 3],
            translation,
            pickable: false,
        });
    }
    let inv_rows = [
        cof0.map(|v| v / det),
        cof1.map(|v| v / det),
        cof2.map(|v| v / det),
    ];
    let pickable = inv_rows.iter().flatten().all(|v| v.is_finite());
    Ok(SceneInstance {
        node,
        geometry,
        bounds,
        inv_rows,
        translation,
        pickable,
    })
}

fn build_tlas(instances: &[SceneInstance]) -> (Vec<BvhNode>, Vec<u32>) {
    let mut item_bounds = Vec::with_capacity(instances.len());
    let mut centroids = Vec::with_capacity(instances.len());
    let mut tlas_order = Vec::with_capacity(instances.len());
    for (id, inst) in instances.iter().enumerate() {
        item_bounds.push(inst.bounds);
        centroids.push([
            0.5 * (f64::from(inst.bounds[0]) + f64::from(inst.bounds[3])),
            0.5 * (f64::from(inst.bounds[1]) + f64::from(inst.bounds[4])),
            0.5 * (f64::from(inst.bounds[2]) + f64::from(inst.bounds[5])),
        ]);
        if inst.pickable {
            tlas_order.push(id as u32);
        }
    }
    if tlas_order.is_empty() {
        return (Vec::new(), tlas_order);
    }
    let mut tlas_nodes = Vec::with_capacity(tlas_order.len() * 2);
    build_bvh_node(
        &item_bounds,
        &centroids,
        &mut tlas_order,
        0,
        0,
        TLAS_LEAF_MAX,
        &mut tlas_nodes,
    );
    (tlas_nodes, tlas_order)
}

/// Two-level SAH scene BVH (world-space instance TLAS + local-space `TriangleBvh` BLAS).
#[wasm_bindgen]
pub struct SceneBvh {
    geometries: Vec<TriangleBvh>,
    instances: Vec<SceneInstance>,
    tlas_nodes: Vec<BvhNode>,
    tlas_order: Vec<u32>,
    snapshot: Option<SceneSnapshot>,
    tlas_dirty: bool,
}

impl Default for SceneBvh {
    fn default() -> Self {
        Self::new()
    }
}

impl SceneBvh {
    fn ensure_ready(&self, graph: &SceneGraph) -> Result<(), String> {
        graph.ensure_ready()?;
        if self.tlas_dirty {
            return Err(
                "scene BVH bounds are out of date; refit or rebuild before querying".into(),
            );
        }
        if self.instances.is_empty() {
            return Ok(());
        }
        let Some(snapshot) = &self.snapshot else {
            return Err("scene BVH is not synchronized with the scene graph".into());
        };
        if !snapshot.belongs_to(graph) || !snapshot.is_current() {
            return Err("scene BVH is out of date with scene graph; refit before querying".into());
        }
        Ok(())
    }

    fn sync_instances(&mut self, graph: &SceneGraph, rebuild_tlas: bool) -> Result<(), String> {
        graph.ensure_ready()?;
        if let Some(snapshot) = &self.snapshot {
            if !snapshot.belongs_to(graph) {
                return Err("scene BVH belongs to a different SceneGraph".into());
            }
        }
        let mut updated = Vec::with_capacity(self.instances.len());
        let mut pickable_changed = false;
        for (index, prev) in self.instances.iter().enumerate() {
            if prev.node as usize >= graph.node_count() {
                return Err(format!("invalid node index at instance {index}"));
            }
            let next =
                compute_instance_record(graph, prev.node, prev.geometry, &self.geometries, index)?;
            pickable_changed |= next.pickable != prev.pickable;
            updated.push(next);
        }
        let next_snapshot = graph.snapshot()?;
        if rebuild_tlas || pickable_changed {
            let (tlas_nodes, tlas_order) = build_tlas(&updated);
            self.instances = updated;
            self.tlas_nodes = tlas_nodes;
            self.tlas_order = tlas_order;
        } else {
            self.instances = updated;
            let instances = &self.instances;
            refit_bvh_nodes(&mut self.tlas_nodes, &self.tlas_order, |inst_ids| {
                let mut merged = empty_bounds();
                for &inst_id in inst_ids {
                    merged = union_bounds(&merged, &instances[inst_id as usize].bounds);
                }
                merged
            });
        }
        self.snapshot = Some(next_snapshot);
        self.tlas_dirty = false;
        Ok(())
    }

    fn trace_closest(
        &self,
        origin: [f32; 3],
        direction: [f32; 3],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> [f64; 6] {
        if self.tlas_nodes.is_empty() {
            return SCENE_MISS;
        }
        let root_hit = ray_interval(
            &self.tlas_nodes[0].bounds,
            &origin,
            &direction,
            t_min,
            t_max,
        );
        if root_hit[0] < 0. {
            return SCENE_MISS;
        }
        let dir_f64 = direction.map(f64::from);
        let origin_f64 = origin.map(f64::from);
        let mut best_t = t_max;
        let mut best_inst = u32::MAX;
        let mut best_tri = u32::MAX;
        let mut best_weights = [0.; 3];
        let mut stack = [(0_u32, 0_f64); 128];
        let mut sp = 1_usize;
        stack[0] = (0, root_hit[0]);
        while sp > 0 {
            sp -= 1;
            let (node_index, node_enter) = stack[sp];
            if node_enter > best_t {
                continue;
            }
            let node = self.tlas_nodes[node_index as usize];
            if node.count > 0 {
                let start = node.first_or_right as usize;
                let end = start + node.count as usize;
                for &inst_id in &self.tlas_order[start..end] {
                    let inst = &self.instances[inst_id as usize];
                    let inst_hit = ray_interval(&inst.bounds, &origin, &direction, t_min, best_t);
                    if inst_hit[0] < 0. {
                        continue;
                    }
                    let rel = subtract(origin_f64, inst.translation);
                    let local_origin = [
                        dot(inst.inv_rows[0], rel),
                        dot(inst.inv_rows[1], rel),
                        dot(inst.inv_rows[2], rel),
                    ];
                    let local_dir = [
                        dot(inst.inv_rows[0], dir_f64),
                        dot(inst.inv_rows[1], dir_f64),
                        dot(inst.inv_rows[2], dir_f64),
                    ];
                    let hit = self.geometries[inst.geometry as usize].trace_closest_f64(
                        local_origin,
                        local_dir,
                        t_min,
                        best_t,
                        cull_back_faces,
                    );
                    if hit[0] >= 0. {
                        let hit_tri = hit[0] as u32;
                        let hit_t = hit[1];
                        if hit_t < best_t
                            || (hit_t == best_t
                                && (inst_id < best_inst
                                    || (inst_id == best_inst && hit_tri < best_tri)))
                        {
                            best_t = hit_t;
                            best_inst = inst_id;
                            best_tri = hit_tri;
                            best_weights = [hit[2], hit[3], hit[4]];
                        }
                    }
                }
                continue;
            }
            let left_idx = node_index + 1;
            let right_idx = node.first_or_right;
            let left_hit = ray_interval(
                &self.tlas_nodes[left_idx as usize].bounds,
                &origin,
                &direction,
                t_min,
                best_t,
            );
            let right_hit = ray_interval(
                &self.tlas_nodes[right_idx as usize].bounds,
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
        if best_inst == u32::MAX {
            SCENE_MISS
        } else {
            [
                f64::from(best_inst),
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
impl SceneBvh {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            geometries: Vec::new(),
            instances: Vec::new(),
            tlas_nodes: Vec::new(),
            tlas_order: Vec::new(),
            snapshot: None,
            tlas_dirty: false,
        }
    }

    pub fn geometry_count(&self) -> usize {
        self.geometries.len()
    }

    pub fn instance_count(&self) -> usize {
        self.instances.len()
    }

    pub fn tlas_node_count(&self) -> usize {
        self.tlas_nodes.len()
    }

    /// Register one indexed mesh geometry, returning its geometry ID for instancing.
    pub fn add_geometry(&mut self, positions: &[f32], indices: &[u32]) -> Result<u32, String> {
        let bvh = TriangleBvh::new(positions, indices)?;
        let id = self.geometries.len() as u32;
        self.geometries.push(bvh);
        Ok(id)
    }

    /// Refit an existing geometry BLAS after vertex deformation. Call `refit` or `rebuild` before querying.
    pub fn update_geometry_positions(
        &mut self,
        geometry_id: u32,
        positions: &[f32],
    ) -> Result<(), String> {
        let geometry = self
            .geometries
            .get_mut(geometry_id as usize)
            .ok_or_else(|| format!("invalid geometry id {geometry_id}"))?;
        geometry.update_positions(positions)?;
        if !self.instances.is_empty() {
            self.tlas_dirty = true;
        }
        Ok(())
    }

    /// Replace an existing geometry BLAS transactionally. Call `refit` or `rebuild` before querying.
    pub fn replace_geometry(
        &mut self,
        geometry_id: u32,
        positions: &[f32],
        indices: &[u32],
    ) -> Result<(), String> {
        if geometry_id as usize >= self.geometries.len() {
            return Err(format!("invalid geometry id {geometry_id}"));
        }
        let bvh = TriangleBvh::new(positions, indices)?;
        self.geometries[geometry_id as usize] = bvh;
        if !self.instances.is_empty() {
            self.tlas_dirty = true;
        }
        Ok(())
    }

    /// Bind mesh instances to scene-graph nodes and registered geometries, building the SAH TLAS.
    pub fn set_instances(
        &mut self,
        graph: &SceneGraph,
        nodes: &[u32],
        geometries: &[u32],
    ) -> Result<(), String> {
        graph.ensure_ready()?;
        if nodes.len() > MAX_NODES || geometries.len() != nodes.len() {
            return Err(
                "expected matching node and geometry indices for at most 100000 instances".into(),
            );
        }
        for (index, (&node, &geometry)) in nodes.iter().zip(geometries).enumerate() {
            if node as usize >= graph.node_count() || geometry as usize >= self.geometries.len() {
                return Err(format!(
                    "invalid node or geometry index at instance {index}"
                ));
            }
        }
        let mut next_instances = Vec::with_capacity(nodes.len());
        for (index, (&node, &geometry)) in nodes.iter().zip(geometries).enumerate() {
            next_instances.push(compute_instance_record(
                graph,
                node,
                geometry,
                &self.geometries,
                index,
            )?);
        }
        let next_snapshot = graph.snapshot()?;
        let (tlas_nodes, tlas_order) = build_tlas(&next_instances);
        self.instances = next_instances;
        self.tlas_nodes = tlas_nodes;
        self.tlas_order = tlas_order;
        self.snapshot = Some(next_snapshot);
        self.tlas_dirty = false;
        Ok(())
    }

    /// Update world-space instance AABBs and inverse transforms and refit the TLAS in O(N).
    pub fn refit(&mut self, graph: &SceneGraph) -> Result<(), String> {
        self.sync_instances(graph, false)
    }

    /// Update world-space instance AABBs and inverse transforms and rebuild the SAH TLAS.
    pub fn rebuild(&mut self, graph: &SceneGraph) -> Result<(), String> {
        self.sync_instances(graph, true)
    }

    /// Closest hit in world coordinates: `[instance_index, triangle_index, t, w0, w1, w2]` or `[-1, 0, 0, 0, 0, 0]`.
    pub fn closest_hit(
        &self,
        graph: &SceneGraph,
        origin: &[f32],
        direction: &[f32],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> Result<Vec<f64>, String> {
        validate_ray(origin, direction, t_min, t_max)?;
        self.ensure_ready(graph)?;
        let origin: [f32; 3] = origin.try_into().unwrap();
        let direction: [f32; 3] = direction.try_into().unwrap();
        Ok(self
            .trace_closest(origin, direction, t_min, t_max, cull_back_faces)
            .to_vec())
    }

    /// Closest hit for each ray in packed `[x, y, z, ...]` batches (6 floats per ray).
    pub fn ray_hits_batch(
        &self,
        graph: &SceneGraph,
        origins: &[f32],
        directions: &[f32],
        t_min: f64,
        t_max: f64,
        cull_back_faces: bool,
    ) -> Result<Vec<f64>, String> {
        let (origin_chunks, direction_chunks) =
            validate_ray_batch(origins, directions, t_min, t_max)?;
        self.ensure_ready(graph)?;
        let mut results = Vec::with_capacity(origin_chunks.len() * 6);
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

    #[test]
    fn scene_bvh_matches_world_to_local_linear_hits_across_transforms_and_reflections() {
        let cube_pos = [
            -1., -1., 1., 1., -1., 1., 1., 1., 1., -1., 1., 1., -1., -1., -1., -1., 1., -1., 1.,
            1., -1., 1., -1., -1.,
        ];
        let cube_idx = [
            0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 3, 2, 6, 3, 6, 5, 4, 7, 1, 4, 1, 0, 1, 7, 6, 1, 6,
            2, 4, 0, 3, 4, 3, 5,
        ];
        let tri_pos = [-1., -1., 0., 1., -1., 0., 0., 1., 0.];
        let tri_idx = [0, 1, 2];

        // Parent node 0 mirrored (-1, 1, 1), rotated child 1, sheared/scaled root 2, zero-scale 3.
        let mut graph = SceneGraph::new(
            &[-1, 0, -1, -1, -1],
            &[
                0.,
                0.,
                -2.,
                0.,
                0.,
                0.,
                1.,
                -1.,
                1.,
                1., // node 0: mirrored parent
                -2.5,
                0.5,
                -1.,
                0.,
                0.38268343,
                0.,
                0.923_879_5,
                1.5,
                2.,
                0.5, // node 1: child
                2.,
                0.,
                -4.,
                0.,
                0.,
                0.25881905,
                0.965_925_8,
                1.2,
                0.8,
                1.5, // node 2
                0.,
                0.,
                -1.,
                0.,
                0.,
                0.,
                1.,
                0.,
                1.,
                1., // node 3: zero-scale singular
                -2.5,
                0.5,
                -3.,
                0.,
                0.,
                0.,
                1.,
                1.,
                1.,
                1., // node 4: empty geometry
            ],
        )
        .unwrap();

        let mut scene = SceneBvh::new();
        let g_cube = scene.add_geometry(&cube_pos, &cube_idx).unwrap();
        let g_tri = scene.add_geometry(&tri_pos, &tri_idx).unwrap();
        let g_empty = scene.add_geometry(&tri_pos, &[]).unwrap();
        scene
            .set_instances(
                &graph,
                &[1, 2, 0, 3, 4],
                &[g_cube, g_tri, g_tri, g_cube, g_empty],
            )
            .unwrap();
        assert_eq!(scene.geometry_count(), 3);
        assert_eq!(scene.instance_count(), 5);
        assert!(scene.tlas_node_count() > 0);

        let linear_pick = |g: &SceneGraph,
                           origin: [f32; 3],
                           direction: [f32; 3],
                           t_min: f64,
                           t_max: f64,
                           cull: bool|
         -> [f64; 6] {
            let mut best = SCENE_MISS;
            let mut best_t = t_max;
            let mut best_inst = u32::MAX;
            let mut best_tri = u32::MAX;
            let origin_f64 = origin.map(f64::from);
            let dir_f64 = direction.map(f64::from);
            let instances = [
                (0_u32, 1_usize, &cube_pos[..], &cube_idx[..]),
                (1, 2, &tri_pos[..], &tri_idx[..]),
                (2, 0, &tri_pos[..], &tri_idx[..]),
                (3, 3, &cube_pos[..], &cube_idx[..]),
            ];
            for (inst_id, node, pos, idx) in instances {
                let off = node * 16;
                let world: &Mat4 = g.worlds[off..off + 16].try_into().unwrap();
                let c0 = [world[0], world[1], world[2]].map(f64::from);
                let c1 = [world[4], world[5], world[6]].map(f64::from);
                let c2 = [world[8], world[9], world[10]].map(f64::from);
                let cof0 = cross(c1, c2);
                let cof1 = cross(c2, c0);
                let cof2 = cross(c0, c1);
                let det = dot(c0, cof0);
                if det == 0. || !det.is_finite() {
                    continue;
                }
                let inv = [
                    cof0.map(|v| v / det),
                    cof1.map(|v| v / det),
                    cof2.map(|v| v / det),
                ];
                let trans = [world[12], world[13], world[14]].map(f64::from);
                let rel = subtract(origin_f64, trans);
                let lo = [dot(inv[0], rel), dot(inv[1], rel), dot(inv[2], rel)];
                let ld = [
                    dot(inv[0], dir_f64),
                    dot(inv[1], dir_f64),
                    dot(inv[2], dir_f64),
                ];
                let frame = RayFrame::new(lo, ld);
                let pos_chunks = pos.as_chunks::<3>().0;
                for (tri_id, tri) in idx.as_chunks::<3>().0.iter().enumerate() {
                    let tri_id = tri_id as u32;
                    let verts = tri.map(|id| pos_chunks[id as usize].map(f64::from));
                    let hit = intersect_triangle(&frame, verts, [t_min, best_t], cull);
                    if hit[0] >= 0.
                        && (hit[0] < best_t
                            || (hit[0] == best_t
                                && (inst_id < best_inst
                                    || (inst_id == best_inst && tri_id < best_tri))))
                    {
                        best_t = hit[0];
                        best_inst = inst_id;
                        best_tri = tri_id;
                        best = [
                            f64::from(inst_id),
                            f64::from(tri_id),
                            hit[0],
                            hit[1],
                            hit[2],
                            hit[3],
                        ];
                    }
                }
            }
            best
        };

        let mut origins = Vec::new();
        let mut directions = Vec::new();
        for ix in -4..=4 {
            for iy in -2..=2 {
                let ox = ix as f32 * 0.7;
                let oy = iy as f32 * 0.7;
                origins.extend_from_slice(&[ox, oy, 5.]);
                directions.extend_from_slice(&[0.05 * ix as f32, -0.04 * iy as f32, -1.]);
            }
        }
        for cull in [false, true] {
            let batch = scene
                .ray_hits_batch(&graph, &origins, &directions, 0., 20., cull)
                .unwrap();
            let mut hit_count = 0;
            for (r, (o, d)) in origins
                .as_chunks::<3>()
                .0
                .iter()
                .zip(directions.as_chunks::<3>().0)
                .enumerate()
            {
                let single = scene.closest_hit(&graph, o, d, 0., 20., cull).unwrap();
                let expected = linear_pick(&graph, *o, *d, 0., 20., cull);
                assert_eq!(single, expected, "cull={cull} ray={r}");
                assert_eq!(&batch[r * 6..r * 6 + 6], &expected);
                if single[0] >= 0. {
                    hit_count += 1;
                }
            }
            assert!(hit_count > 5);
        }

        // Dynamic transform + singular->invertible transition via refit and geometry deformation.
        graph
            .set_transform(3, &[0., 0., 2., 0., 0., 0., 1., 0.5, 0.5, 0.5])
            .unwrap();
        assert!(scene
            .closest_hit(&graph, &[0., 0., 5.], &[0., 0., -1.], 0., 20., true)
            .is_err());
        graph.update_world_matrices().unwrap();
        assert!(scene
            .closest_hit(&graph, &[0., 0., 5.], &[0., 0., -1.], 0., 20., true)
            .is_err());
        scene.refit(&graph).unwrap();
        let hit_scaled = scene
            .closest_hit(&graph, &[0., 0., 5.], &[0., 0., -1.], 0., 20., true)
            .unwrap();
        assert_eq!(hit_scaled[0], 3.);

        let moved_tri = [-1., -1., 1., 1., -1., 1., 0., 1., 1.];
        scene.update_geometry_positions(g_tri, &moved_tri).unwrap();
        assert!(scene
            .closest_hit(&graph, &[0., 0., 5.], &[0., 0., -1.], 0., 20., true)
            .is_err());
        scene.rebuild(&graph).unwrap();
        let hit_after = scene
            .closest_hit(&graph, &[2., 0., 5.], &[0., 0., -1.], 0., 20., true)
            .unwrap();
        assert_eq!(hit_after[0], 1.);
    }

    #[test]
    fn scene_bvh_tie_breaks_by_instance_order_and_rejects_invalid_updates() {
        let graph = SceneGraph::new(
            &[-1, -1],
            &[
                0., 0., 0., 0., 0., 0., 1., 1., 1., 1., // inst 0
                0., 0., 0., 0., 0., 0., 1., 1., 1., 1., // inst 1 (coincident)
            ],
        )
        .unwrap();
        let other_graph =
            SceneGraph::new(&[-1], &[0., 0., 0., 0., 0., 0., 1., 1., 1., 1.]).unwrap();
        let mut scene = SceneBvh::new();
        let g = scene.add_geometry(&TRIANGLE, &[0, 1, 2]).unwrap();
        scene.set_instances(&graph, &[0, 1], &[g, g]).unwrap();

        let hit = scene
            .closest_hit(&graph, &[0.2, 0.2, 2.], &[0., 0., -1.], 0., 10., false)
            .unwrap();
        assert_eq!(hit[0], 0.);
        assert!(scene
            .closest_hit(
                &other_graph,
                &[0.2, 0.2, 2.],
                &[0., 0., -1.],
                0.,
                10.,
                false
            )
            .is_err());
        assert!(scene.update_geometry_positions(9, &TRIANGLE).is_err());
        assert!(scene.set_instances(&graph, &[0, 5], &[g, g]).is_err());
        // Failed updates preserve valid existing scene BVH.
        assert_eq!(
            scene
                .closest_hit(&graph, &[0.2, 0.2, 2.], &[0., 0., -1.], 0., 10., false)
                .unwrap()[0],
            0.
        );
    }
}
