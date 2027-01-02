use crate::{
    bounds::add_outward,
    math::{multiply, Mat4},
};
use wasm_bindgen::prelude::*;

const MAX_SPLATS: usize = 1_000_000;
const MAX_TILES: usize = 1_000_000;
const MAX_TILE_REFERENCES: usize = 4_000_000;
const THREE_TO_POSITIVE_Z: Mat4 = [
    1., 0., 0., 0., 0., 1., 0., 0., 0., 0., -1., 0., 0., 0., 0., 1.,
];
const SH_C0: f64 = 0.282_094_791_773_878_14;
const SH_C1: f64 = 0.488_602_511_902_919_9;
const SH_C2: [f64; 5] = [
    1.092_548_430_592_079_2,
    -1.092_548_430_592_079_2,
    0.315_391_565_252_520_05,
    -1.092_548_430_592_079_2,
    0.546_274_215_296_039_6,
];
const SH_C3: [f64; 7] = [
    -0.590_043_589_926_643_5,
    2.890_611_442_640_554,
    -0.457_045_799_464_465_8,
    0.373_176_332_590_115_4,
    -0.457_045_799_464_465_8,
    1.445_305_721_320_277,
    -0.590_043_589_926_643_5,
];

fn valid_screen_covariance(covariance: &[f32; 3]) -> bool {
    let [xx, xy, yy] = covariance.map(f64::from);
    covariance.iter().all(|value| value.is_finite()) && xx > 0. && yy > 0. && xx * yy - xy * xy > 0.
}

fn valid_camera_covariance_finite(covariance: &[f32; 6]) -> bool {
    let [xx, xy, xz, yy, yz, zz] = covariance.map(f64::from);
    xx > 0.
        && xx * yy - xy * xy > 0.
        && (xx * (yy * zz - yz * yz) - xy * (xy * zz - yz * xz) + xz * (xy * yz - yy * xz)) > 0.
}

fn valid_camera_covariance(covariance: &[f32; 6]) -> bool {
    covariance.iter().all(|value| value.is_finite()) && valid_camera_covariance_finite(covariance)
}

#[derive(Copy, Clone)]
struct SplatErr {
    message: &'static str,
    index: Option<usize>,
}

impl SplatErr {
    #[inline(always)]
    const fn msg(message: &'static str) -> Self {
        Self {
            message,
            index: None,
        }
    }

    #[inline(always)]
    const fn at(message: &'static str, index: usize) -> Self {
        Self {
            message,
            index: Some(index),
        }
    }

    #[cold]
    #[inline(never)]
    fn into_string(self) -> String {
        match self.index {
            Some(index) => format!("{} {index}", self.message),
            None => self.message.into(),
        }
    }
}

fn finite_f32(value: f64, message: &str) -> Result<f32, String> {
    let value = value as f32;
    if value.is_finite() {
        Ok(value)
    } else {
        Err(message.into())
    }
}

#[inline(always)]
fn finite_f32_err(value: f64, message: &'static str) -> Result<f32, SplatErr> {
    let value = value as f32;
    if value.is_finite() {
        Ok(value)
    } else {
        Err(SplatErr::msg(message))
    }
}

fn sh_basis(
    degree: u32,
    center: &[f32; 3],
    camera: &[f32; 3],
    index: usize,
) -> Result<[f64; 16], SplatErr> {
    let mut result = [0.; 16];
    result[0] = SH_C0;
    if degree == 0 {
        return Ok(result);
    }
    let direction = [
        f64::from(center[0]) - f64::from(camera[0]),
        f64::from(center[1]) - f64::from(camera[1]),
        f64::from(center[2]) - f64::from(camera[2]),
    ];
    let maximum = direction
        .iter()
        .fold(0_f64, |maximum, value| maximum.max(value.abs()));
    if maximum == 0. {
        return Err(SplatErr::at(
            "Gaussian SH camera position coincides with splat",
            index,
        ));
    }
    let unit = direction.map(|value| value / maximum);
    let length = maximum * (unit.iter().map(|value| value * value).sum::<f64>()).sqrt();
    if !length.is_finite() || length == 0. {
        return Err(SplatErr::at(
            "Gaussian SH direction is invalid at splat",
            index,
        ));
    }
    let [x, y, z] = direction.map(|value| value / length);
    result[1] = -SH_C1 * y;
    result[2] = SH_C1 * z;
    result[3] = -SH_C1 * x;
    if degree >= 2 {
        let xx = x * x;
        let yy = y * y;
        let zz = z * z;
        result[4] = SH_C2[0] * x * y;
        result[5] = SH_C2[1] * y * z;
        result[6] = SH_C2[2] * (2. * zz - xx - yy);
        result[7] = SH_C2[3] * x * z;
        result[8] = SH_C2[4] * (xx - yy);
    }
    if degree >= 3 {
        let xx = x * x;
        let yy = y * y;
        let zz = z * z;
        result[9] = SH_C3[0] * y * (3. * xx - yy);
        result[10] = SH_C3[1] * x * y * z;
        result[11] = SH_C3[2] * y * (4. * zz - xx - yy);
        result[12] = SH_C3[3] * z * (2. * zz - 3. * xx - 3. * yy);
        result[13] = SH_C3[4] * x * (4. * zz - xx - yy);
        result[14] = SH_C3[5] * z * (xx - yy);
        result[15] = SH_C3[6] * x * (xx - 3. * yy);
    }
    Ok(result)
}

fn affine_camera_matrix<'a>(values: &'a [f32], label: &str) -> Result<&'a Mat4, String> {
    let matrix: &Mat4 = values
        .try_into()
        .map_err(|_| format!("Gaussian {label} matrix must contain 16 values"))?;
    if matrix.iter().any(|value| !value.is_finite()) {
        return Err(format!("Gaussian {label} matrix must be finite"));
    }
    if matrix[3] != 0. || matrix[7] != 0. || matrix[11] != 0. || matrix[15] != 1. {
        return Err(format!("Gaussian {label} matrix must be affine"));
    }
    let linear = [
        [
            f64::from(matrix[0]),
            f64::from(matrix[4]),
            f64::from(matrix[8]),
        ],
        [
            f64::from(matrix[1]),
            f64::from(matrix[5]),
            f64::from(matrix[9]),
        ],
        [
            f64::from(matrix[2]),
            f64::from(matrix[6]),
            f64::from(matrix[10]),
        ],
    ];
    let determinant = linear[0][0] * (linear[1][1] * linear[2][2] - linear[1][2] * linear[2][1])
        - linear[0][1] * (linear[1][0] * linear[2][2] - linear[1][2] * linear[2][0])
        + linear[0][2] * (linear[1][0] * linear[2][1] - linear[1][1] * linear[2][0]);
    if !determinant.is_finite() || determinant == 0. {
        return Err(format!(
            "Gaussian {label} matrix must have an invertible linear part"
        ));
    }
    Ok(matrix)
}

/// Decode the scale and rotation parameterization used by trained 3D Gaussian PLY files.
///
/// Each input scale is a natural logarithm and each rotation is a `[w, x, y, z]`
/// quaternion. The returned covariance uses `[xx, xy, xz, yy, yz, zz]` per splat.
/// Every output is rounded to f32 before its positive-definiteness check so callers can
/// pass it directly to the projection routines.
#[wasm_bindgen]
pub fn gaussian_covariances_from_log_scales_rotations(
    log_scales: &[f32],
    rotations: &[f32],
) -> Result<Vec<f32>, String> {
    if !log_scales.len().is_multiple_of(3)
        || rotations.len() != log_scales.len() / 3 * 4
        || log_scales.len() / 3 > MAX_SPLATS
    {
        return Err(
            "expected three log scales and four quaternion values per splat, at most 1000000 splats"
                .into(),
        );
    }
    let mut result = Vec::with_capacity(log_scales.len() / 3 * 6);
    for (index, (log_scale, rotation)) in log_scales
        .as_chunks::<3>()
        .0
        .iter()
        .zip(rotations.as_chunks::<4>().0)
        .enumerate()
    {
        if !log_scale.iter().all(|value| value.is_finite())
            || !rotation.iter().all(|value| value.is_finite())
        {
            return Err(format!(
                "Gaussian scale or rotation is non-finite at splat {index}"
            ));
        }
        let scale = log_scale.map(|value| f64::from(value).exp());
        if !scale.iter().all(|value| value.is_finite() && *value > 0.) {
            return Err(format!(
                "Gaussian scale is outside the finite positive range at splat {index}"
            ));
        }
        let rotation = rotation.map(f64::from);
        let maximum = rotation
            .iter()
            .fold(0_f64, |maximum, value| maximum.max(value.abs()));
        if maximum == 0. {
            return Err(format!(
                "Gaussian rotation must be non-zero at splat {index}"
            ));
        }
        let normalized = rotation.map(|value| value / maximum);
        let length = normalized
            .iter()
            .map(|value| value * value)
            .sum::<f64>()
            .sqrt();
        if !length.is_finite() || length == 0. {
            return Err(format!(
                "Gaussian rotation cannot be normalized at splat {index}"
            ));
        }
        let [w, x, y, z] = normalized.map(|value| value / length);
        let rotation_matrix = [
            [
                1. - 2. * (y * y + z * z),
                2. * (x * y - w * z),
                2. * (x * z + w * y),
            ],
            [
                2. * (x * y + w * z),
                1. - 2. * (x * x + z * z),
                2. * (y * z - w * x),
            ],
            [
                2. * (x * z - w * y),
                2. * (y * z + w * x),
                1. - 2. * (x * x + y * y),
            ],
        ];
        let squared_scale = scale.map(|value| value * value);
        let covariance = [
            (0..3)
                .map(|axis| {
                    rotation_matrix[0][axis] * rotation_matrix[0][axis] * squared_scale[axis]
                })
                .sum(),
            (0..3)
                .map(|axis| {
                    rotation_matrix[0][axis] * rotation_matrix[1][axis] * squared_scale[axis]
                })
                .sum(),
            (0..3)
                .map(|axis| {
                    rotation_matrix[0][axis] * rotation_matrix[2][axis] * squared_scale[axis]
                })
                .sum(),
            (0..3)
                .map(|axis| {
                    rotation_matrix[1][axis] * rotation_matrix[1][axis] * squared_scale[axis]
                })
                .sum(),
            (0..3)
                .map(|axis| {
                    rotation_matrix[1][axis] * rotation_matrix[2][axis] * squared_scale[axis]
                })
                .sum(),
            (0..3)
                .map(|axis| {
                    rotation_matrix[2][axis] * rotation_matrix[2][axis] * squared_scale[axis]
                })
                .sum(),
        ];
        let covariance =
            covariance.map(|value| finite_f32(value, "Gaussian covariance exceeds f32 range"));
        let [xx, xy, xz, yy, yz, zz] = covariance;
        let covariance = [xx?, xy?, xz?, yy?, yz?, zz?];
        if !valid_camera_covariance(&covariance) {
            return Err(format!(
                "Gaussian covariance from scale and rotation is not positive definite in f32 at splat {index}"
            ));
        }
        result.extend_from_slice(&covariance);
    }
    Ok(result)
}

#[inline(never)]
fn evaluate_sh_rgb_higher(
    center: &[f32; 3],
    splat_coefficients: &[f32],
    degree: u32,
    camera_position: &[f32; 3],
    index: usize,
) -> Result<[f32; 3], SplatErr> {
    let coefficient_count = (degree as usize + 1).pow(2);
    let basis = sh_basis(degree, center, camera_position, index)?;
    let mut rgb = [0_f64; 3];
    for (&basis_value, triple) in basis[..coefficient_count]
        .iter()
        .zip(splat_coefficients.as_chunks::<3>().0)
    {
        rgb[0] += f64::from(triple[0]) * basis_value;
        rgb[1] += f64::from(triple[1]) * basis_value;
        rgb[2] += f64::from(triple[2]) * basis_value;
    }
    if !rgb[0].is_finite() || !rgb[1].is_finite() || !rgb[2].is_finite() {
        if splat_coefficients.iter().any(|value| !value.is_finite()) {
            return Err(SplatErr::at(
                "Gaussian SH coefficient is non-finite at splat",
                index,
            ));
        }
        return Err(SplatErr::msg(
            "Gaussian SH color is outside the finite f32 range",
        ));
    }
    Ok([
        finite_f32_err(
            (rgb[0] + 0.5).max(0.),
            "Gaussian SH color is outside the finite f32 range",
        )?,
        finite_f32_err(
            (rgb[1] + 0.5).max(0.),
            "Gaussian SH color is outside the finite f32 range",
        )?,
        finite_f32_err(
            (rgb[2] + 0.5).max(0.),
            "Gaussian SH color is outside the finite f32 range",
        )?,
    ])
}

#[inline(always)]
fn evaluate_sh_rgb(
    center: &[f32; 3],
    splat_coefficients: &[f32],
    degree: u32,
    camera_position: &[f32; 3],
    index: usize,
) -> Result<[f32; 3], SplatErr> {
    if !center.iter().all(|value| value.is_finite()) {
        return Err(SplatErr::at(
            "Gaussian SH center is non-finite at splat",
            index,
        ));
    }
    if degree == 0 {
        let mut rgb = [0_f32; 3];
        for (channel, &coefficient) in splat_coefficients[..3].iter().enumerate() {
            if !coefficient.is_finite() {
                return Err(SplatErr::at(
                    "Gaussian SH coefficient is non-finite at splat",
                    index,
                ));
            }
            rgb[channel] = finite_f32_err(
                (f64::from(coefficient) * SH_C0 + 0.5).max(0.),
                "Gaussian SH color is outside the finite f32 range",
            )?;
        }
        return Ok(rgb);
    }
    evaluate_sh_rgb_higher(center, splat_coefficients, degree, camera_position, index)
}

/// Evaluate degree-zero through degree-three RGB spherical harmonics for trained Gaussians.
///
/// `coefficients` is packed per splat as coefficient-major RGB triples: `[r0, g0, b0,
/// r1, g1, b1, ...]`. Centers and `camera_position` must use the same coordinate system.
/// Degree zero uses only the DC coefficient and allows coincident centers and camera.
/// Degrees one through three require a nonzero viewing direction for each center.
/// The output is non-negative linear RGB after the original 3DGS `+0.5` bias.
#[wasm_bindgen]
pub fn gaussian_sh_colors(
    centers: &[f32],
    coefficients: &[f32],
    degree: u32,
    camera_position: &[f32],
) -> Result<Vec<f32>, String> {
    if degree > 3 {
        return Err("Gaussian SH degree must be between 0 and 3".into());
    }
    if !centers.len().is_multiple_of(3) || centers.len() / 3 > MAX_SPLATS {
        return Err(
            "Gaussian SH centers must use three values per splat, at most 1000000 splats".into(),
        );
    }
    let camera_position: &[f32; 3] = camera_position
        .try_into()
        .map_err(|_| "Gaussian SH camera position must contain three values")?;
    if !camera_position.iter().all(|value| value.is_finite()) {
        return Err("Gaussian SH camera position must be finite".into());
    }
    let coefficient_count = (degree as usize + 1).pow(2);
    let expected_coefficients = centers
        .len()
        .checked_mul(coefficient_count)
        .ok_or("Gaussian SH coefficient count overflows")?;
    if coefficients.len() != expected_coefficients {
        return Err("Gaussian SH coefficient count does not match centers and degree".into());
    }
    let mut result = Vec::with_capacity(centers.len());
    for (index, (center, splat_coefficients)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(coefficients.chunks_exact(coefficient_count * 3))
        .enumerate()
    {
        result.extend_from_slice(
            &evaluate_sh_rgb(center, splat_coefficients, degree, camera_position, index)
                .map_err(SplatErr::into_string)?,
        );
    }
    Ok(result)
}

/// Compose a Three.js model matrix and negative-z view matrix for Gaussian preparation.
///
/// Inputs are column-major affine matrices. The result is
/// `diag(1, 1, -1, 1) * three_world_to_view * model_to_world`, expressed in the
/// positive-z camera convention used by the remaining Gaussian functions. Every input
/// and the composed result must have an invertible affine linear part.
#[wasm_bindgen]
pub fn gaussian_compose_three_camera(
    model_to_world: &[f32],
    three_world_to_view: &[f32],
) -> Result<Vec<f32>, String> {
    let model_to_world = affine_camera_matrix(model_to_world, "model-to-world")?;
    let three_world_to_view = affine_camera_matrix(three_world_to_view, "Three.js world-to-view")?;
    let camera = multiply(
        &THREE_TO_POSITIVE_Z,
        &multiply(three_world_to_view, model_to_world),
    );
    affine_camera_matrix(&camera, "composed positive-z camera")?;
    Ok(camera.to_vec())
}

/// Convert a world-space camera position into the model space of trained Gaussian centers.
///
/// `model_to_world` is a column-major affine matrix. This applies its inverse to the camera
/// position without depending on Three.js, so the result can be supplied to
/// `gaussian_sh_colors()` together with model-space PLY centers.
#[wasm_bindgen]
pub fn gaussian_model_camera_position(
    model_to_world: &[f32],
    world_camera_position: &[f32],
) -> Result<Vec<f32>, String> {
    let matrix = affine_camera_matrix(model_to_world, "model-to-world")?;
    let world_camera_position: &[f32; 3] = world_camera_position
        .try_into()
        .map_err(|_| "Gaussian world camera position must contain three values")?;
    if !world_camera_position.iter().all(|value| value.is_finite()) {
        return Err("Gaussian world camera position must be finite".into());
    }
    let [a, b, c] = [
        f64::from(matrix[0]),
        f64::from(matrix[4]),
        f64::from(matrix[8]),
    ];
    let [d, e, f] = [
        f64::from(matrix[1]),
        f64::from(matrix[5]),
        f64::from(matrix[9]),
    ];
    let [g, h, i] = [
        f64::from(matrix[2]),
        f64::from(matrix[6]),
        f64::from(matrix[10]),
    ];
    let determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    let inverse = [
        [
            (e * i - f * h) / determinant,
            (c * h - b * i) / determinant,
            (b * f - c * e) / determinant,
        ],
        [
            (f * g - d * i) / determinant,
            (a * i - c * g) / determinant,
            (c * d - a * f) / determinant,
        ],
        [
            (d * h - e * g) / determinant,
            (b * g - a * h) / determinant,
            (a * e - b * d) / determinant,
        ],
    ];
    let translated = [
        f64::from(world_camera_position[0]) - f64::from(matrix[12]),
        f64::from(world_camera_position[1]) - f64::from(matrix[13]),
        f64::from(world_camera_position[2]) - f64::from(matrix[14]),
    ];
    inverse
        .map(|row| {
            row.iter()
                .zip(translated)
                .map(|(value, position)| value * position)
                .sum::<f64>()
        })
        .map(|value| {
            finite_f32(
                value,
                "Gaussian model camera position is outside the finite f32 range",
            )
        })
        .into_iter()
        .collect()
}

fn affine_linear_translation(matrix: &Mat4) -> ([[f64; 3]; 3], [f64; 3]) {
    let linear = [
        [
            f64::from(matrix[0]),
            f64::from(matrix[4]),
            f64::from(matrix[8]),
        ],
        [
            f64::from(matrix[1]),
            f64::from(matrix[5]),
            f64::from(matrix[9]),
        ],
        [
            f64::from(matrix[2]),
            f64::from(matrix[6]),
            f64::from(matrix[10]),
        ],
    ];
    let translation = [
        f64::from(matrix[12]),
        f64::from(matrix[13]),
        f64::from(matrix[14]),
    ];
    (linear, translation)
}

fn transform_one_splat_camera_space(
    center: &[f32; 3],
    covariance: &[f32; 6],
    linear: &[[f64; 3]; 3],
    translation: &[f64; 3],
    index: usize,
) -> Result<[f32; 9], SplatErr> {
    let center = center.map(f64::from);
    let transformed_center = [
        (0..3)
            .map(|axis| linear[0][axis] * center[axis])
            .sum::<f64>()
            + translation[0],
        (0..3)
            .map(|axis| linear[1][axis] * center[axis])
            .sum::<f64>()
            + translation[1],
        (0..3)
            .map(|axis| linear[2][axis] * center[axis])
            .sum::<f64>()
            + translation[2],
    ];
    let [xx, xy, xz, yy, yz, zz] = covariance.map(f64::from);
    let m = [
        [
            linear[0][0] * xx + linear[0][1] * xy + linear[0][2] * xz,
            linear[0][0] * xy + linear[0][1] * yy + linear[0][2] * yz,
            linear[0][0] * xz + linear[0][1] * yz + linear[0][2] * zz,
        ],
        [
            linear[1][0] * xx + linear[1][1] * xy + linear[1][2] * xz,
            linear[1][0] * xy + linear[1][1] * yy + linear[1][2] * yz,
            linear[1][0] * xz + linear[1][1] * yz + linear[1][2] * zz,
        ],
        [
            linear[2][0] * xx + linear[2][1] * xy + linear[2][2] * xz,
            linear[2][0] * xy + linear[2][1] * yy + linear[2][2] * yz,
            linear[2][0] * xz + linear[2][1] * yz + linear[2][2] * zz,
        ],
    ];
    let transformed_covariance = |row: usize, column: usize| {
        m[row][0] * linear[column][0]
            + m[row][1] * linear[column][1]
            + m[row][2] * linear[column][2]
    };
    let output = [
        finite_f32_err(
            transformed_center[0],
            "transformed Gaussian center exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_center[1],
            "transformed Gaussian center exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_center[2],
            "transformed Gaussian center exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_covariance(0, 0),
            "transformed Gaussian covariance exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_covariance(0, 1),
            "transformed Gaussian covariance exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_covariance(0, 2),
            "transformed Gaussian covariance exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_covariance(1, 1),
            "transformed Gaussian covariance exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_covariance(1, 2),
            "transformed Gaussian covariance exceeds f32 range",
        )?,
        finite_f32_err(
            transformed_covariance(2, 2),
            "transformed Gaussian covariance exceeds f32 range",
        )?,
    ];
    if !valid_camera_covariance_finite(&[
        output[3], output[4], output[5], output[6], output[7], output[8],
    ]) {
        return Err(SplatErr::at(
            "transformed Gaussian covariance is not positive definite in f32 at splat",
            index,
        ));
    }
    Ok(output)
}

/// Transform model-space Gaussian centers and covariances into camera space.
///
/// `world_to_camera` is a column-major affine matrix for column vectors, matching
/// Three.js and WebGL storage. Each result contains nine f32 values:
/// `[centerX, centerY, centerZ, xx, xy, xz, yy, yz, zz]`. The linear part is
/// applied as `R * covariance * Rᵀ`; translation affects only centers. The matrix
/// must be non-singular and affine because perspective division does not preserve a
/// Gaussian covariance.
#[wasm_bindgen]
pub fn gaussian_transform_camera_space(
    centers: &[f32],
    covariances: &[f32],
    world_to_camera: &[f32],
) -> Result<Vec<f32>, String> {
    if !centers.len().is_multiple_of(3)
        || covariances.len() != centers.len() / 3 * 6
        || centers.len() / 3 > MAX_SPLATS
    {
        return Err(
            "expected xyz centers and six covariance values per splat, at most 1000000 splats"
                .into(),
        );
    }
    let matrix = affine_camera_matrix(world_to_camera, "world-to-camera")?;
    let (linear, translation) = affine_linear_translation(matrix);
    for (index, (center, covariance)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .enumerate()
    {
        if !center.iter().all(|value| value.is_finite()) || !valid_camera_covariance(covariance) {
            return Err(format!(
                "invalid Gaussian center or covariance at splat {index}"
            ));
        }
    }
    let mut result = Vec::with_capacity(centers.len() / 3 * 9);
    for (index, (center, covariance)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .enumerate()
    {
        let output =
            transform_one_splat_camera_space(center, covariance, &linear, &translation, index)
                .map_err(SplatErr::into_string)?;
        result.extend_from_slice(&output);
    }
    Ok(result)
}

fn project_one_splat(
    center: &[f32; 3],
    covariance: &[f32; 6],
    fx: f64,
    fy: f64,
    px: f64,
    py: f64,
    index: usize,
) -> Result<[f32; 6], SplatErr> {
    let [x, y, z] = center.map(f64::from);
    let [xx, xy, xz, yy, yz, zz] = covariance.map(f64::from);
    let inv_z = 1. / z;
    let inv_z2 = inv_z * inv_z;
    let jx = [fx * inv_z, 0., -fx * x * inv_z2];
    let jy = [0., fy * inv_z, -fy * y * inv_z2];
    let c_xx = jx[0] * (jx[0] * xx + jx[2] * xz) + jx[2] * (jx[0] * xz + jx[2] * zz);
    let c_xy = jx[0] * (jy[1] * xy + jy[2] * xz) + jx[2] * (jy[1] * yz + jy[2] * zz);
    let c_yy = jy[1] * (jy[1] * yy + jy[2] * yz) + jy[2] * (jy[1] * yz + jy[2] * zz);
    let projected = [
        finite_f32_err(
            fx * x * inv_z + px,
            "projected Gaussian center exceeds f32 range",
        )?,
        finite_f32_err(
            fy * y * inv_z + py,
            "projected Gaussian center exceeds f32 range",
        )?,
        finite_f32_err(z, "Gaussian depth exceeds f32 range")?,
        finite_f32_err(c_xx, "projected Gaussian covariance exceeds f32 range")?,
        finite_f32_err(c_xy, "projected Gaussian covariance exceeds f32 range")?,
        finite_f32_err(c_yy, "projected Gaussian covariance exceeds f32 range")?,
    ];
    // Check the stored precision consumed by bounds and conic inversion.
    if !valid_screen_covariance(&[projected[3], projected[4], projected[5]]) {
        return Err(SplatErr::at(
            "projected Gaussian covariance is not positive definite in f32 at splat",
            index,
        ));
    }
    Ok(projected)
}

/// Project camera-space 3D Gaussian covariances into pixel-space ellipses.
/// Inputs use `[xx, xy, xz, yy, yz, zz]`; output is
/// `[pixelX, pixelY, depth, screenXX, screenXY, screenYY]` per splat.
/// Reject a batch if its rounded f32 screen covariance loses positive definiteness.
#[wasm_bindgen]
pub fn gaussian_project_covariances(
    centers: &[f32],
    covariances: &[f32],
    focal_x: f32,
    focal_y: f32,
    principal_x: f32,
    principal_y: f32,
) -> Result<Vec<f32>, String> {
    if !centers.len().is_multiple_of(3)
        || covariances.len() != centers.len() / 3 * 6
        || centers.len() / 3 > MAX_SPLATS
    {
        return Err(
            "expected xyz centers and six covariance values per splat, at most 1000000 splats"
                .into(),
        );
    }
    if [focal_x, focal_y, principal_x, principal_y]
        .iter()
        .any(|value| !value.is_finite())
        || focal_x <= 0.
        || focal_y <= 0.
    {
        return Err("camera intrinsics must be finite with positive focal lengths".into());
    }
    for (index, (center, covariance)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .enumerate()
    {
        if !center.iter().all(|value| value.is_finite())
            || center[2] <= 0.
            || !valid_camera_covariance(covariance)
        {
            return Err(format!(
                "invalid Gaussian center, depth or covariance at splat {index}"
            ));
        }
    }
    let fx = f64::from(focal_x);
    let fy = f64::from(focal_y);
    let px = f64::from(principal_x);
    let py = f64::from(principal_y);
    let mut result = Vec::with_capacity(centers.len() / 3 * 6);
    for (index, (center, covariance)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .enumerate()
    {
        let projected = project_one_splat(center, covariance, fx, fy, px, py, index)
            .map_err(SplatErr::into_string)?;
        result.extend_from_slice(&projected);
    }
    Ok(result)
}

fn validate_clip_plane(plane_normal: &[f32], plane_offset: f32) -> Result<([f64; 3], f64), String> {
    if plane_normal.len() != 3
        || !plane_normal.iter().all(|value| value.is_finite())
        || !plane_offset.is_finite()
    {
        return Err(
            "Gaussian clip plane must have three finite normal values and a finite offset".into(),
        );
    }
    let normal_length = plane_normal
        .iter()
        .map(|&value| f64::from(value).powi(2))
        .sum::<f64>()
        .sqrt();
    if !normal_length.is_finite() || normal_length == 0. {
        return Err("Gaussian clip plane normal must be nonzero".into());
    }
    let normal = [
        f64::from(plane_normal[0]) / normal_length,
        f64::from(plane_normal[1]) / normal_length,
        f64::from(plane_normal[2]) / normal_length,
    ];
    let offset = f64::from(plane_offset) / normal_length;
    Ok((normal, offset))
}

#[allow(clippy::too_many_arguments)]
#[inline(always)]
fn clip_coefficients_from_inverse(
    center: &[f32; 3],
    covariance: &[f32; 6],
    inverse: &[f64; 3],
    fx: f64,
    fy: f64,
    normal: &[f64; 3],
    offset: f64,
    index: usize,
) -> Result<[f32; 3], SplatErr> {
    let [x, y, z] = center.map(f64::from);
    let [xx, xy, xz, yy, yz, zz] = covariance.map(f64::from);
    let inv_z = 1. / z;
    let inv_z2 = inv_z * inv_z;
    let mx = [fx * inv_z, 0., -fx * x * inv_z2];
    let my = [0., fy * inv_z, -fy * y * inv_z2];
    let sigma_normal = [
        xx * normal[0] + xy * normal[1] + xz * normal[2],
        xy * normal[0] + yy * normal[1] + yz * normal[2],
        xz * normal[0] + yz * normal[1] + zz * normal[2],
    ];
    let b = [
        mx[0] * sigma_normal[0] + mx[2] * sigma_normal[2],
        my[1] * sigma_normal[1] + my[2] * sigma_normal[2],
    ];
    let inverse_b = [
        inverse[0] * b[0] + inverse[1] * b[1],
        inverse[1] * b[0] + inverse[2] * b[1],
    ];
    let variance = normal
        .iter()
        .zip(sigma_normal)
        .map(|(normal, value)| *normal * value)
        .sum::<f64>();
    let conditional_variance = variance - b[0] * inverse_b[0] - b[1] * inverse_b[1];
    if !conditional_variance.is_finite() || !variance.is_finite() || variance <= 0. {
        return Err(SplatErr::at(
            "invalid Gaussian clip variance at splat",
            index,
        ));
    }
    // The affine conditional distribution can degenerate when a plane coordinate
    // is determined by screen position. Scale the floor by the marginal variance
    // so changing world units does not change the projected clip transition.
    let standard_deviation = conditional_variance.max(variance * 1e-8).sqrt();
    let signed_distance = offset - (normal[0] * x + normal[1] * y + normal[2] * z);
    Ok([
        finite_f32_err(
            inverse_b[0] / standard_deviation,
            "Gaussian clip coefficient exceeds f32 range",
        )?,
        finite_f32_err(
            inverse_b[1] / standard_deviation,
            "Gaussian clip coefficient exceeds f32 range",
        )?,
        finite_f32_err(
            signed_distance / standard_deviation,
            "Gaussian clip coefficient exceeds f32 range",
        )?,
    ])
}

#[allow(clippy::too_many_arguments)]
fn clip_coefficients_from_screen_covariance(
    center: &[f32; 3],
    covariance: &[f32; 6],
    filtered_cov_2d: &[f32; 3],
    fx: f64,
    fy: f64,
    normal: &[f64; 3],
    offset: f64,
    index: usize,
) -> Result<[f32; 3], SplatErr> {
    let covariance_2d = filtered_cov_2d.map(f64::from);
    let determinant = covariance_2d[0] * covariance_2d[2] - covariance_2d[1] * covariance_2d[1];
    let inverse = [
        covariance_2d[2] / determinant,
        -covariance_2d[1] / determinant,
        covariance_2d[0] / determinant,
    ];
    clip_coefficients_from_inverse(center, covariance, &inverse, fx, fy, normal, offset, index)
}

/// Build affine-EWA half-space clipping coefficients for screen-space Gaussian shaders.
///
/// `plane_normal` and `plane_offset` describe the kept side
/// `dot(plane_normal, position) <= plane_offset` in camera space. The normal
/// is normalized internally, so scaling both plane inputs leaves the result
/// unchanged. Each output is `[kx, ky, h]`; for a pixel displacement
/// `delta = projected_center - pixel`, multiply the un-clipped alpha by
/// `normal_cdf(kx * delta.x + ky * delta.y + h)`.
#[wasm_bindgen]
pub fn gaussian_halfspace_clip_coefficients(
    centers: &[f32],
    covariances: &[f32],
    focal_x: f32,
    focal_y: f32,
    plane_normal: &[f32],
    plane_offset: f32,
) -> Result<Vec<f32>, String> {
    gaussian_filtered_halfspace_clip_coefficients(
        centers,
        covariances,
        focal_x,
        focal_y,
        plane_normal,
        plane_offset,
        0.,
    )
}

/// Half-space coefficients after isotropic screen-space Gaussian filtering.
///
/// Independent screen blur changes the conditional distribution through
/// `A + filter_variance * I`, but leaves `J * Sigma * normal` unchanged.
/// Projection and filtering round to f32 in the same order as the raster pipeline.
#[wasm_bindgen]
pub fn gaussian_filtered_halfspace_clip_coefficients(
    centers: &[f32],
    covariances: &[f32],
    focal_x: f32,
    focal_y: f32,
    plane_normal: &[f32],
    plane_offset: f32,
    filter_variance: f32,
) -> Result<Vec<f32>, String> {
    if !filter_variance.is_finite() || filter_variance < 0. {
        return Err("Gaussian filter variance must be finite and nonnegative".into());
    }
    if !centers.len().is_multiple_of(3)
        || covariances.len() != centers.len() / 3 * 6
        || centers.len() / 3 > MAX_SPLATS
    {
        return Err(
            "expected xyz centers and six covariance values per splat, at most 1000000 splats"
                .into(),
        );
    }
    if !focal_x.is_finite() || !focal_y.is_finite() || focal_x <= 0. || focal_y <= 0. {
        return Err("camera focal lengths must be finite and positive".into());
    }
    let (normal, offset) = validate_clip_plane(plane_normal, plane_offset)?;
    for (index, (center, covariance)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .enumerate()
    {
        if !center.iter().all(|value| value.is_finite())
            || center[2] <= 0.
            || !valid_camera_covariance(covariance)
        {
            return Err(format!(
                "invalid Gaussian center, depth or covariance at splat {index}"
            ));
        }
    }
    let fx = f64::from(focal_x);
    let fy = f64::from(focal_y);
    let mut result = Vec::with_capacity(centers.len());
    for (index, (center, covariance)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .enumerate()
    {
        let [x, y, z] = center.map(f64::from);
        let [xx, xy, xz, yy, yz, zz] = covariance.map(f64::from);
        let inv_z = 1. / z;
        let inv_z2 = inv_z * inv_z;
        let mx = [fx * inv_z, 0., -fx * x * inv_z2];
        let my = [0., fy * inv_z, -fy * y * inv_z2];
        let a_xx = mx[0] * (mx[0] * xx + mx[2] * xz) + mx[2] * (mx[0] * xz + mx[2] * zz);
        let a_xy = mx[0] * (my[1] * xy + my[2] * xz) + mx[2] * (my[1] * yz + my[2] * zz);
        let a_yy = my[1] * (my[1] * yy + my[2] * yz) + my[2] * (my[1] * yz + my[2] * zz);
        let covariance_2d = [
            finite_f32(a_xx, "projected Gaussian covariance exceeds f32 range")?,
            finite_f32(a_xy, "projected Gaussian covariance exceeds f32 range")?,
            finite_f32(a_yy, "projected Gaussian covariance exceeds f32 range")?,
        ];
        if !valid_screen_covariance(&covariance_2d) {
            return Err(format!(
                "projected Gaussian covariance is not positive definite in f32 at splat {index}"
            ));
        }
        let filtered_cov_2d = if filter_variance == 0. {
            covariance_2d
        } else {
            let filtered = [
                finite_f32(
                    f64::from(covariance_2d[0]) + f64::from(filter_variance),
                    "filtered Gaussian covariance exceeds f32 range",
                )?,
                covariance_2d[1],
                finite_f32(
                    f64::from(covariance_2d[2]) + f64::from(filter_variance),
                    "filtered Gaussian covariance exceeds f32 range",
                )?,
            ];
            if !valid_screen_covariance(&filtered) {
                return Err(format!(
                    "filtered Gaussian covariance is not positive definite in f32 at splat {index}"
                ));
            }
            filtered
        };
        let coeffs = clip_coefficients_from_screen_covariance(
            center,
            covariance,
            &filtered_cov_2d,
            fx,
            fy,
            &normal,
            offset,
            index,
        )
        .map_err(SplatErr::into_string)?;
        result.extend_from_slice(&coeffs);
    }
    Ok(result)
}

fn filter_one_screen_covariance(
    covariance: &[f32; 3],
    opacity: f32,
    filter_variance: f32,
    variance: f64,
    index: usize,
) -> Result<[f32; 4], SplatErr> {
    if filter_variance == 0. {
        return Ok([covariance[0], covariance[1], covariance[2], opacity]);
    }
    let [xx, xy, yy] = covariance.map(f64::from);
    let filtered = [
        finite_f32_err(
            xx + variance,
            "filtered Gaussian covariance exceeds f32 range",
        )?,
        covariance[1],
        finite_f32_err(
            yy + variance,
            "filtered Gaussian covariance exceeds f32 range",
        )?,
    ];
    if !valid_screen_covariance(&filtered) {
        return Err(SplatErr::at(
            "filtered Gaussian covariance is not positive definite in f32 at splat",
            index,
        ));
    }
    let determinant = xx * yy - xy * xy;
    let filtered_determinant = f64::from(filtered[0]) * f64::from(filtered[2]) - xy * xy;
    let compensated = finite_f32_err(
        f64::from(opacity) * (determinant / filtered_determinant).sqrt(),
        "filtered Gaussian opacity exceeds f32 range",
    )?;
    if !(0. ..=1.).contains(&compensated) {
        return Err(SplatErr::at(
            "filtered Gaussian opacity is invalid at splat",
            index,
        ));
    }
    Ok([filtered[0], filtered[1], filtered[2], compensated])
}

/// Apply an isotropic screen-space low-pass filter to projected covariances.
///
/// Each output is `[xx, xy, yy, opacity]`. The filter adds
/// `filter_variance * I` to the covariance, then scales peak opacity by
/// `sqrt(det(original) / det(filtered))` so the continuous Gaussian integral
/// is preserved. The returned f32 covariance, rather than an intermediate
/// f64 value, defines the compensation used by later bounds and raster stages.
#[wasm_bindgen]
pub fn gaussian_filter_screen_covariances(
    covariances: &[f32],
    opacities: &[f32],
    filter_variance: f32,
) -> Result<Vec<f32>, String> {
    if !filter_variance.is_finite() || filter_variance < 0. {
        return Err("Gaussian filter variance must be finite and nonnegative".into());
    }
    if opacities.len() > MAX_SPLATS || covariances.len() != opacities.len() * 3 {
        return Err("expected three covariance values per opacity, at most 1000000 splats".into());
    }
    let covariances = covariances.as_chunks::<3>().0;
    for (index, (covariance, &opacity)) in covariances.iter().zip(opacities).enumerate() {
        if !opacity.is_finite()
            || !(0. ..=1.).contains(&opacity)
            || !valid_screen_covariance(covariance)
        {
            return Err(format!(
                "invalid Gaussian opacity or positive-definite covariance at splat {index}"
            ));
        }
    }
    let variance = f64::from(filter_variance);
    let mut result = Vec::with_capacity(opacities.len() * 4);
    for (index, (covariance, &opacity)) in covariances.iter().zip(opacities).enumerate() {
        let filtered =
            filter_one_screen_covariance(covariance, opacity, filter_variance, variance, index)
                .map_err(SplatErr::into_string)?;
        result.extend_from_slice(&filtered);
    }
    Ok(result)
}

fn half_extent(variance: f64, radius_squared: f64) -> f32 {
    // One f32 step covers arithmetic rounding; half a pixel preserves boundary samples.
    let extent = if radius_squared == 0. {
        0.
    } else {
        ((variance * radius_squared).sqrt() as f32).next_up()
    };
    let padded = add_outward(f64::from(extent), 0.5, true);
    let rounded = padded as f32;
    if f64::from(rounded) < padded {
        rounded.next_up()
    } else {
        rounded
    }
}

/// Pixel half-extents for alpha = opacity * exp(-0.5 * dᵀ covariance⁻¹ d).
/// Covariances are packed [xx, xy, yy]. Opacity below cutoff returns [0, 0].
#[wasm_bindgen]
pub fn gaussian_screen_bounds(
    covariances: &[f32],
    opacities: &[f32],
    cutoff: f32,
) -> Result<Vec<f32>, String> {
    if !cutoff.is_finite() || cutoff <= 0. || cutoff > 1. {
        return Err("Gaussian cutoff must be finite and in (0, 1]".into());
    }
    if opacities.len() > MAX_SPLATS || covariances.len() != opacities.len() * 3 {
        return Err("expected three covariance values per opacity, at most 1000000 splats".into());
    }
    let covariances = covariances.as_chunks::<3>().0;
    for (index, (covariance, &opacity)) in covariances.iter().zip(opacities).enumerate() {
        if !opacity.is_finite()
            || !(0. ..=1.).contains(&opacity)
            || !valid_screen_covariance(covariance)
        {
            return Err(format!(
                "invalid Gaussian opacity or positive-definite covariance at splat {index}"
            ));
        }
    }
    let mut result = Vec::with_capacity(opacities.len() * 2);
    for (covariance, &opacity) in covariances.iter().zip(opacities) {
        result.extend_from_slice(&bounds_for_one_splat(covariance, opacity, cutoff));
    }
    Ok(result)
}

fn bounds_for_one_splat(covariance: &[f32; 3], opacity: f32, cutoff: f32) -> [f32; 2] {
    if opacity < cutoff {
        return [0., 0.];
    }
    let radius_squared = 2. * (f64::from(opacity) / f64::from(cutoff)).ln();
    [
        half_extent(f64::from(covariance[0]), radius_squared),
        half_extent(f64::from(covariance[2]), radius_squared),
    ]
}

/// Return stable indices for splats whose peak opacity reaches the cutoff.
/// This lets a later renderer compact work before projection and rasterization.
#[wasm_bindgen]
pub fn gaussian_visible_indices(opacities: &[f32], cutoff: f32) -> Result<Vec<u32>, String> {
    if !cutoff.is_finite() || cutoff <= 0. || cutoff > 1. {
        return Err("Gaussian cutoff must be finite and in (0, 1]".into());
    }
    if opacities.len() > MAX_SPLATS {
        return Err("at most 1000000 Gaussian opacities are supported".into());
    }
    if opacities
        .iter()
        .any(|&value| !value.is_finite() || !(0. ..=1.).contains(&value))
    {
        return Err("Gaussian opacities must be finite values in [0, 1]".into());
    }
    Ok(opacities
        .iter()
        .enumerate()
        .filter_map(|(index, &opacity)| (opacity >= cutoff).then_some(index as u32))
        .collect())
}

fn descending_depth_key(depth: f32) -> u32 {
    // Both zeros compare equal; finite f32 keys otherwise follow numeric order.
    let bits = if depth == 0. { 0 } else { depth.to_bits() };
    let ascending = if bits & 0x8000_0000 == 0 {
        bits ^ 0x8000_0000
    } else {
        !bits
    };
    !ascending
}

fn validate_depth_candidates(depths: &[f32], indices: &[u32]) -> Result<(), String> {
    if depths.len() > MAX_SPLATS || indices.len() > depths.len() {
        return Err("expected at most 1000000 depths and no more candidates than depths".into());
    }
    if depths.iter().any(|value| !value.is_finite()) {
        return Err("Gaussian depths must be finite".into());
    }
    validate_candidate_indices(depths.len(), indices)
}

fn validate_candidate_indices(count: usize, indices: &[u32]) -> Result<(), String> {
    let mut seen = vec![0_u64; count.div_ceil(64)];
    for (candidate, &id) in indices.iter().enumerate() {
        let index = id as usize;
        if index >= count {
            return Err(format!(
                "Gaussian index out of range at candidate {candidate}"
            ));
        }
        let mask = 1_u64 << (index % 64);
        if seen[index / 64] & mask != 0 {
            return Err(format!("duplicate Gaussian index at candidate {candidate}"));
        }
        seen[index / 64] |= mask;
    }
    Ok(())
}

fn viewport_contains_splat(
    center_x: f32,
    center_y: f32,
    extent_x: f32,
    extent_y: f32,
    width: f64,
    height: f64,
) -> bool {
    let pairs = [(center_x, extent_x, width), (center_y, extent_y, height)];
    pairs.into_iter().all(|(center, extent, limit)| {
        let center = f64::from(center);
        let extent = f64::from(extent);
        extent > 0.
            && add_outward(center, extent, true) >= 0.
            && add_outward(center, -extent, false) <= limit
    })
}

/// Keep positive-area screen bounds intersecting [0, width] x [0, height].
/// Centers and half extents are packed xy pairs. Touching bounds retain their
/// original candidate order; this is a bounds test, not a visibility guarantee.
#[wasm_bindgen]
pub fn gaussian_viewport_indices(
    centers: &[f32],
    half_extents: &[f32],
    indices: &[u32],
    width: f64,
    height: f64,
) -> Result<Vec<u32>, String> {
    if !centers.len().is_multiple_of(2)
        || half_extents.len() != centers.len()
        || centers.len() / 2 > MAX_SPLATS
        || indices.len() > centers.len() / 2
    {
        return Err("expected paired xy centers and half extents, at most 1000000 splats and no more candidates than splats".into());
    }
    if !width.is_finite() || !height.is_finite() || width <= 0. || height <= 0. {
        return Err("Gaussian viewport dimensions must be finite and positive".into());
    }
    if centers.iter().any(|value| !value.is_finite())
        || half_extents
            .iter()
            .any(|&value| !value.is_finite() || value < 0.)
    {
        return Err(
            "Gaussian screen centers must be finite and half extents finite and nonnegative".into(),
        );
    }
    validate_candidate_indices(centers.len() / 2, indices)?;
    Ok(indices
        .iter()
        .copied()
        .filter(|&id| {
            let offset = id as usize * 2;
            viewport_contains_splat(
                centers[offset],
                centers[offset + 1],
                half_extents[offset],
                half_extents[offset + 1],
                width,
                height,
            )
        })
        .collect())
}

fn tile_dimensions(width: f64, height: f64, tile_size: f64) -> Result<(usize, usize), String> {
    const MAX_SAFE_INTEGER: f64 = ((1_u64 << 53) - 1) as f64;
    if [width, height, tile_size]
        .iter()
        .any(|value| !(1.0..=MAX_SAFE_INTEGER).contains(value) || value.fract() != 0.0)
    {
        return Err("Gaussian tile dimensions and tile size must be positive safe integers".into());
    }
    let columns = (width as u64).div_ceil(tile_size as u64);
    let rows = (height as u64).div_ceil(tile_size as u64);
    if columns.saturating_mul(rows) > MAX_TILES as u64 {
        return Err("at most 1000000 Gaussian tiles are supported".into());
    }
    Ok((columns as usize, rows as usize))
}

fn tile_axis_range(
    center: f32,
    extent: f32,
    length: f64,
    tile_size: f64,
    tile_count: usize,
) -> Option<(usize, usize)> {
    if extent == 0. {
        return None;
    }
    let lower = add_outward(f64::from(center), -f64::from(extent), false);
    let upper = add_outward(f64::from(center), f64::from(extent), true);
    if upper < 0. || lower > length {
        return None;
    }
    let first = (lower.max(0.) / tile_size).floor() as usize;
    let last = (upper.min(length) / tile_size).floor() as usize;
    Some((first.min(tile_count - 1), last.min(tile_count - 1)))
}

#[derive(Default)]
struct TileBinScratch {
    bounds: Vec<[u32; 4]>,
    counts: Vec<usize>,
}

fn bin_tile_bounds_with_scratch(
    count: usize,
    id_at: impl Fn(usize) -> u32,
    box_at: impl Fn(usize, u32) -> ([f32; 2], [f32; 2]),
    width: f64,
    height: f64,
    tile_size: f64,
    scratch: &mut TileBinScratch,
) -> Result<(usize, usize, Vec<u32>), String> {
    let (columns, rows) = tile_dimensions(width, height, tile_size)?;
    let tile_count = columns * rows;
    // Compact per-item tile bounds `[x0, y0, row_width, row_height]`; empty when `row_width == 0`.
    scratch.bounds.clear();
    scratch.bounds.reserve(count);
    scratch.counts.clear();
    scratch.counts.resize(tile_count, 0);
    let mut reference_count = 0_usize;
    for item in 0..count {
        let id = id_at(item);
        let (center, extent) = box_at(item, id);
        let Some((x0, x1)) = tile_axis_range(center[0], extent[0], width, tile_size, columns)
        else {
            scratch.bounds.push([0; 4]);
            continue;
        };
        let Some((y0, y1)) = tile_axis_range(center[1], extent[1], height, tile_size, rows) else {
            scratch.bounds.push([0; 4]);
            continue;
        };
        let row_width = x1 - x0 + 1;
        let row_height = y1 - y0 + 1;
        let references = row_width * row_height;
        reference_count = reference_count
            .checked_add(references)
            .filter(|&count| count <= MAX_TILE_REFERENCES)
            .ok_or("at most 4000000 Gaussian tile references are supported")?;
        scratch
            .bounds
            .push([x0 as u32, y0 as u32, row_width as u32, row_height as u32]);
        let mut row_start = y0 * columns + x0;
        for _ in 0..row_height {
            for count in &mut scratch.counts[row_start..row_start + row_width] {
                *count += 1;
            }
            row_start += columns;
        }
    }
    let mut result = vec![0_u32; tile_count + 1 + reference_count];
    if reference_count == 0 {
        return Ok((columns, rows, result));
    }
    let (offsets, entries) = result.split_at_mut(tile_count + 1);
    let mut start = 0;
    for (tile, &count) in scratch.counts.iter().enumerate() {
        offsets[tile] = start as u32;
        start += count;
    }
    let cursors = &mut scratch.counts;
    for tile in 0..tile_count {
        cursors[tile] = offsets[tile] as usize;
    }
    offsets[tile_count] = reference_count as u32;
    for (item, &[x0, y0, row_width, row_height]) in scratch.bounds.iter().enumerate() {
        if row_width == 0 {
            continue;
        }
        let id = id_at(item);
        let row_width = row_width as usize;
        let mut row_start = y0 as usize * columns + x0 as usize;
        for _ in 0..row_height {
            for cursor in &mut cursors[row_start..row_start + row_width] {
                entries[*cursor] = id;
                *cursor += 1;
            }
            row_start += columns;
        }
    }
    Ok((columns, rows, result))
}

fn bin_tile_bounds(
    count: usize,
    id_at: impl Fn(usize) -> u32,
    box_at: impl Fn(usize, u32) -> ([f32; 2], [f32; 2]),
    width: f64,
    height: f64,
    tile_size: f64,
) -> Result<(usize, usize, Vec<u32>), String> {
    let mut scratch = TileBinScratch::default();
    bin_tile_bounds_with_scratch(count, id_at, box_at, width, height, tile_size, &mut scratch)
}

fn bin_tile_indices(
    centers: &[f32],
    half_extents: &[f32],
    count: usize,
    id_at: impl Fn(usize) -> u32,
    width: f64,
    height: f64,
    tile_size: f64,
) -> Result<(usize, usize, Vec<u32>), String> {
    bin_tile_bounds(
        count,
        id_at,
        |_, id| {
            let offset = id as usize * 2;
            (
                [centers[offset], centers[offset + 1]],
                [half_extents[offset], half_extents[offset + 1]],
            )
        },
        width,
        height,
        tile_size,
    )
}

/// Bin screen-space Gaussian bounds into row-major tiles.
///
/// Viewport dimensions and tile size must be positive JavaScript safe integers.
/// The output begins with `tile_count + 1` offsets, followed by candidate IDs.
/// `tile_count` is `ceil(width / tile_size) * ceil(height / tile_size)`. For
/// tile `t`, its offsets index the candidate IDs following the offset table. Each tile keeps
/// input candidate order. Bounds touching a tile edge are retained so callers
/// can use the result for conservative raster work submission.
#[wasm_bindgen]
pub fn gaussian_tile_bins(
    centers: &[f32],
    half_extents: &[f32],
    indices: &[u32],
    width: f64,
    height: f64,
    tile_size: f64,
) -> Result<Vec<u32>, String> {
    if !centers.len().is_multiple_of(2)
        || half_extents.len() != centers.len()
        || centers.len() / 2 > MAX_SPLATS
        || indices.len() > centers.len() / 2
    {
        return Err("expected paired xy centers and half extents, at most 1000000 splats and no more candidates than splats".into());
    }
    if centers.iter().any(|value| !value.is_finite())
        || half_extents
            .iter()
            .any(|&value| !value.is_finite() || value < 0.)
    {
        return Err(
            "Gaussian screen centers must be finite and half extents finite and nonnegative".into(),
        );
    }
    validate_candidate_indices(centers.len() / 2, indices)?;
    let (_, _, packed) = bin_tile_indices(
        centers,
        half_extents,
        indices.len(),
        |item| indices[item],
        width,
        height,
        tile_size,
    )?;
    Ok(packed)
}

fn validate_tile_bin_ranges(
    depths: &[f32],
    tile_bins: &[u32],
    tile_count: usize,
) -> Result<usize, String> {
    if depths.len() > MAX_SPLATS {
        return Err("at most 1000000 Gaussian depths are supported".into());
    }
    if depths.iter().any(|value| !value.is_finite()) {
        return Err("Gaussian depths must be finite".into());
    }
    let offset_count = tile_count + 1;
    if tile_bins.len() < offset_count {
        return Err(
            "Gaussian tile bins must begin with one offset per tile plus a sentinel".into(),
        );
    }
    let entry_count = tile_bins.len() - offset_count;
    if entry_count > MAX_TILE_REFERENCES {
        return Err("at most 4000000 Gaussian tile references are supported".into());
    }
    let offsets = &tile_bins[..offset_count];
    if offsets[0] != 0 {
        return Err("Gaussian tile bin offsets must begin at zero".into());
    }
    let mut previous = 0_usize;
    for (tile, &offset) in offsets.iter().enumerate() {
        let offset = offset as usize;
        if offset < previous || offset > entry_count {
            return Err(format!("invalid Gaussian tile bin offset at tile {tile}"));
        }
        previous = offset;
    }
    if previous != entry_count {
        return Err("Gaussian tile bin sentinel must equal the entry count".into());
    }
    let entries = &tile_bins[offset_count..];
    let mut seen_in_tile = vec![0_u32; depths.len()];
    for tile in 0..tile_count {
        let marker = tile as u32 + 1;
        let start = offsets[tile] as usize;
        let end = offsets[tile + 1] as usize;
        for (entry, &id) in entries[start..end].iter().enumerate() {
            let id = id as usize;
            if id >= depths.len() {
                return Err(format!(
                    "Gaussian tile bin index out of range at tile {tile} entry {entry}"
                ));
            }
            if seen_in_tile[id] == marker {
                return Err(format!(
                    "duplicate Gaussian tile bin index at tile {tile} entry {entry}"
                ));
            }
            seen_in_tile[id] = marker;
        }
    }
    Ok(offset_count)
}

#[derive(Default)]
struct DepthSortScratch {
    ids: Vec<u32>,
    pairs_a: Vec<u64>,
    pairs_b: Vec<u64>,
}

fn prefix_sum(offsets: &mut [usize; 256]) {
    let mut prefix = 0;
    for count in offsets.iter_mut() {
        let length = *count;
        *count = prefix;
        prefix += length;
    }
}

fn stable_descending_depth_order_in_place(
    depths: &[f32],
    order: &mut [u32],
    scratch: &mut DepthSortScratch,
) -> bool {
    let len = order.len();
    if len < 2 {
        return false;
    }
    let mut counts = [[0_usize; 256]; 4];
    for &id in order.iter() {
        let key = descending_depth_key(depths[id as usize]);
        counts[0][(key & 255) as usize] += 1;
        counts[1][((key >> 8) & 255) as usize] += 1;
        counts[2][((key >> 16) & 255) as usize] += 1;
        counts[3][(key >> 24) as usize] += 1;
    }
    let first_key = descending_depth_key(depths[order[0] as usize]);
    let mut active = [0_usize; 4];
    let mut active_len = 0;
    for (pass, offsets) in counts.iter().enumerate() {
        if offsets[((first_key >> (pass * 8)) & 255) as usize] != len {
            active[active_len] = pass;
            active_len += 1;
        }
    }
    if active_len == 0 {
        return false;
    }
    if active_len == 1 {
        let pass = active[0];
        let shift = pass * 8;
        let offsets = &mut counts[pass];
        prefix_sum(offsets);
        if scratch.ids.len() < len {
            scratch.ids.resize(len, 0);
        }
        let dst = &mut scratch.ids[..len];
        for &id in order.iter() {
            let digit = ((descending_depth_key(depths[id as usize]) >> shift) & 255) as usize;
            dst[offsets[digit]] = id;
            offsets[digit] += 1;
        }
        return true;
    }

    if scratch.pairs_a.len() < len {
        scratch.pairs_a.resize(len, 0);
    }
    if active_len >= 3 && scratch.pairs_b.len() < len {
        scratch.pairs_b.resize(len, 0);
    }

    let first_pass = active[0];
    {
        let shift = first_pass * 8;
        let offsets = &mut counts[first_pass];
        prefix_sum(offsets);
        let dst = &mut scratch.pairs_a[..len];
        for &id in order.iter() {
            let key = descending_depth_key(depths[id as usize]);
            let digit = ((key >> shift) & 255) as usize;
            dst[offsets[digit]] = ((key as u64) << 32) | (id as u64);
            offsets[digit] += 1;
        }
    }

    let mut in_b = false;
    for &pass in &active[1..active_len - 1] {
        let shift = pass * 8 + 32;
        let offsets = &mut counts[pass];
        prefix_sum(offsets);
        let (src, dst): (&[u64], &mut [u64]) = if in_b {
            (&scratch.pairs_b[..len], &mut scratch.pairs_a[..len])
        } else {
            (&scratch.pairs_a[..len], &mut scratch.pairs_b[..len])
        };
        for &pair in src {
            let digit = ((pair >> shift) & 255) as usize;
            dst[offsets[digit]] = pair;
            offsets[digit] += 1;
        }
        in_b = !in_b;
    }

    let last_pass = active[active_len - 1];
    {
        let shift = last_pass * 8 + 32;
        let offsets = &mut counts[last_pass];
        prefix_sum(offsets);
        let src: &[u64] = if in_b {
            &scratch.pairs_b[..len]
        } else {
            &scratch.pairs_a[..len]
        };
        for &pair in src {
            let digit = ((pair >> shift) & 255) as usize;
            order[offsets[digit]] = pair as u32;
            offsets[digit] += 1;
        }
    }
    false
}

fn stable_descending_depth_order(
    depths: &[f32],
    order: &mut [u32],
    scratch: &mut DepthSortScratch,
) {
    if stable_descending_depth_order_in_place(depths, order, scratch) {
        order.copy_from_slice(&scratch.ids[..order.len()]);
    }
}

/// Sort every tile's unique Gaussian IDs by decreasing finite f32 depth.
///
/// `tile_bins` uses the offsets-and-entries layout returned by
/// [`gaussian_tile_bins`]. IDs may repeat in different tiles, but not in the
/// same tile. Offsets are preserved and equal depths retain their input order
/// within that tile.
#[wasm_bindgen]
pub fn gaussian_tile_depth_order(
    depths: &[f32],
    tile_bins: &[u32],
    tile_count: f64,
) -> Result<Vec<u32>, String> {
    if !(1.0..=MAX_TILES as f64).contains(&tile_count) || tile_count.fract() != 0.0 {
        return Err("Gaussian tile count must be an integer in 1..=1000000".into());
    }
    let tile_count = tile_count as usize;
    let offset_count = validate_tile_bin_ranges(depths, tile_bins, tile_count)?;
    let offsets = &tile_bins[..offset_count];
    let mut result = tile_bins.to_vec();
    let entries = &mut result[offset_count..];
    let mut scratch = DepthSortScratch::default();
    for tile in 0..tile_count {
        let start = offsets[tile] as usize;
        let end = offsets[tile + 1] as usize;
        stable_descending_depth_order(depths, &mut entries[start..end], &mut scratch);
    }
    Ok(result)
}

/// Keep candidate centers with near <= depth <= far, preserving candidate order.
/// Depth is positive forward; near must be finite and positive. Far may be +infinity.
/// This filters centers only, not the full Gaussian support volume.
#[wasm_bindgen]
pub fn gaussian_clip_depth_indices(
    depths: &[f32],
    indices: &[u32],
    near: f32,
    far: f32,
) -> Result<Vec<u32>, String> {
    if !valid_depth_clip_range(near, far) {
        return Err("expected finite near > 0 and far >= near for Gaussian depth clipping".into());
    }
    validate_depth_candidates(depths, indices)?;
    Ok(indices
        .iter()
        .copied()
        .filter(|&id| {
            let depth = depths[id as usize];
            depth >= near && depth <= far
        })
        .collect())
}

fn valid_depth_clip_range(near: f32, far: f32) -> bool {
    near.is_finite() && near > 0. && !far.is_nan() && far >= near
}

fn depth_support_radius(variance_z: f32, opacity: f32, cutoff: f32) -> f64 {
    if opacity == cutoff {
        return 0.;
    }
    // Each step expands the f64 approximation so culling cannot shrink support
    // merely because of the logarithm, product, square root or endpoint sum.
    let ratio = (f64::from(opacity) / f64::from(cutoff)).next_up();
    let radius_squared = (2. * ratio.ln()).next_up();
    (f64::from(variance_z).next_up() * radius_squared)
        .next_up()
        .sqrt()
        .next_up()
}

/// Keep candidates whose alpha support intersects the camera depth interval.
///
/// The support is derived from `alpha = opacity * exp(-0.5 * d^T Sigma^-1 d)`
/// at `cutoff`. Its maximum camera-z displacement is
/// `sqrt(2 * Sigma_zz * ln(opacity / cutoff))`. This retains a positive-depth
/// center when its support reaches the near or far plane; it does not clip the
/// Gaussian geometry or make the perspective projection exact near the camera.
/// Finite centers at or behind the camera plane are discarded before projection,
/// even when their support reaches in front of it. All attributes remain validated.
#[wasm_bindgen]
pub fn gaussian_clip_depth_support_indices(
    centers: &[f32],
    covariances: &[f32],
    opacities: &[f32],
    indices: &[u32],
    cutoff: f32,
    near: f32,
    far: f32,
) -> Result<Vec<u32>, String> {
    if !centers.len().is_multiple_of(3)
        || covariances.len() != centers.len() / 3 * 6
        || opacities.len() != centers.len() / 3
        || opacities.len() > MAX_SPLATS
        || indices.len() > opacities.len()
    {
        return Err("expected xyz centers, six covariance values and one opacity per splat, at most 1000000 splats and no more candidates than splats".into());
    }
    if !cutoff.is_finite() || cutoff <= 0. || cutoff > 1. {
        return Err("Gaussian cutoff must be finite and in (0, 1]".into());
    }
    if !valid_depth_clip_range(near, far) {
        return Err("expected finite near > 0 and far >= near for Gaussian depth clipping".into());
    }
    for (index, ((center, covariance), &opacity)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .zip(opacities)
        .enumerate()
    {
        if !center.iter().all(|value| value.is_finite())
            || !valid_camera_covariance(covariance)
            || !opacity.is_finite()
            || !(0. ..=1.).contains(&opacity)
        {
            return Err(format!(
                "invalid Gaussian center, depth, covariance or opacity at splat {index}"
            ));
        }
    }
    validate_candidate_indices(opacities.len(), indices)?;
    let near = f64::from(near);
    let far = f64::from(far);
    Ok(indices
        .iter()
        .copied()
        .filter(|&id| {
            let index = id as usize;
            let opacity = opacities[index];
            if opacity < cutoff || centers[index * 3 + 2] <= 0. {
                return false;
            }
            let depth = f64::from(centers[index * 3 + 2]);
            let radius = depth_support_radius(covariances[index * 6 + 5], opacity, cutoff);
            let lower = add_outward(depth, -radius, false);
            let upper = add_outward(depth, radius, true);
            lower <= far && upper >= near
        })
        .collect())
}

/// Sort a unique candidate list by decreasing finite f32 depth.
/// Larger depth means farther away. Equal depths retain candidate order.
#[wasm_bindgen]
pub fn gaussian_depth_order(depths: &[f32], indices: &[u32]) -> Result<Vec<u32>, String> {
    validate_depth_candidates(depths, indices)?;
    let mut order = indices.to_vec();
    if order.len() < 2 {
        return Ok(order);
    }
    let mut scratch = DepthSortScratch::default();
    if stable_descending_depth_order_in_place(depths, &mut order, &mut scratch) {
        Ok(scratch.ids)
    } else {
        Ok(order)
    }
}

fn f32_to_half_outward(value: f32) -> Result<u16, String> {
    if !value.is_finite() || value < 0. || value > 65504. {
        return Err("Gaussian extent must be finite and in [0, 65504]".into());
    }
    if value == 0. {
        return Ok(0);
    }
    let bits = value.to_bits();
    let exponent = ((bits >> 23) & 0xff) as i32 - 127 + 15;
    let mantissa = bits & 0x7f_ff_ff;
    if exponent <= 0 {
        if exponent < -10 {
            return Ok(1);
        }
        let value = mantissa | 0x80_00_00;
        let shift = (14 - exponent) as u32;
        let mut half = (value >> shift) as u16;
        let remainder = value & ((1 << shift) - 1);
        if remainder != 0 {
            half += 1;
        }
        return Ok(half);
    }
    let mut half = ((exponent as u16) << 10) | (mantissa >> 13) as u16;
    let remainder = mantissa & 0x1fff;
    // The validated upper bound keeps outward rounding finite.
    if remainder != 0 {
        half += 1;
    }
    Ok(half)
}

/// Pack nonnegative [halfWidth, halfHeight] pairs into one u32 per Gaussian.
/// The low/high 16-bit halves use IEEE 754 binary16 and preserve input order.
/// Each extent rounds upward so decoding cannot shrink the input bounds.
#[wasm_bindgen]
pub fn gaussian_pack_half_extents(half_extents: &[f32]) -> Result<Vec<u32>, String> {
    if !half_extents.len().is_multiple_of(2) || half_extents.len() / 2 > MAX_SPLATS {
        return Err("expected pairs of half extents, at most 1000000 splats".into());
    }
    half_extents
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            let width = u32::from(f32_to_half_outward(pair[0])?);
            let height = u32::from(f32_to_half_outward(pair[1])?);
            Ok(width | height << 16)
        })
        .collect()
}

/// Compact camera-space Gaussian raster preparation owned in WASM memory until taken by JS.
#[wasm_bindgen]
pub struct GaussianPreparedRaster {
    original_ids: Vec<u32>,
    screen_centers: Vec<f32>,
    screen_covariances: Vec<f32>,
    opacities: Vec<f32>,
    colors: Vec<f32>,
    depths: Vec<f32>,
    half_extents: Vec<f32>,
    clip_coefficients: Option<Vec<f32>>,
    tiles_packed: Option<Vec<u32>>,
    tile_columns: usize,
    tile_rows: usize,
}

#[wasm_bindgen]
impl GaussianPreparedRaster {
    pub fn take_original_ids(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.original_ids)
    }

    pub fn take_screen_centers(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.screen_centers)
    }

    pub fn take_screen_covariances(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.screen_covariances)
    }

    pub fn take_opacities(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.opacities)
    }

    pub fn take_colors(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.colors)
    }

    pub fn take_depths(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.depths)
    }

    pub fn take_half_extents(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.half_extents)
    }

    pub fn take_clip_coefficients(&mut self) -> Option<Vec<f32>> {
        self.clip_coefficients.take()
    }

    pub fn take_tiles_packed(&mut self) -> Option<Vec<u32>> {
        self.tiles_packed.take()
    }

    pub fn tile_columns(&self) -> usize {
        self.tile_columns
    }

    pub fn tile_rows(&self) -> usize {
        self.tile_rows
    }
}

#[allow(clippy::too_many_arguments)]
fn prepare_supported_raster<'a>(
    supported: &[u32],
    center_at: impl Fn(usize, usize) -> &'a [f32; 3],
    cov_at: impl Fn(usize, usize) -> &'a [f32; 6],
    opacities: &[f32],
    colors: &[f32],
    cutoff: f32,
    focal_x: f32,
    focal_y: f32,
    principal_x: f32,
    principal_y: f32,
    width: f64,
    height: f64,
    filter_variance: f32,
    has_clip_plane: bool,
    clip_normal: &[f32],
    clip_offset: f32,
    tile_size: f64,
) -> Result<GaussianPreparedRaster, String> {
    if [focal_x, focal_y, principal_x, principal_y]
        .iter()
        .any(|value| !value.is_finite())
        || focal_x <= 0.
        || focal_y <= 0.
    {
        return Err("camera intrinsics must be finite with positive focal lengths".into());
    }
    if !filter_variance.is_finite() || filter_variance < 0. {
        return Err("Gaussian filter variance must be finite and nonnegative".into());
    }
    if !width.is_finite() || !height.is_finite() || width <= 0. || height <= 0. {
        return Err("Gaussian viewport dimensions must be finite and positive".into());
    }

    let fx = f64::from(focal_x);
    let fy = f64::from(focal_y);
    let px = f64::from(principal_x);
    let py = f64::from(principal_y);
    let variance = f64::from(filter_variance);
    let supported_count = supported.len();

    let mut cand_screen_centers = Vec::with_capacity(supported_count * 2);
    let mut cand_depths = Vec::with_capacity(supported_count);
    let mut cand_screen_covs = Vec::with_capacity(supported_count * 3);
    for (local, &orig_id) in supported.iter().enumerate() {
        let projected = project_one_splat(
            center_at(local, orig_id as usize),
            cov_at(local, orig_id as usize),
            fx,
            fy,
            px,
            py,
            local,
        )
        .map_err(SplatErr::into_string)?;
        cand_screen_centers.extend_from_slice(&[projected[0], projected[1]]);
        cand_depths.push(projected[2]);
        cand_screen_covs.extend_from_slice(&[projected[3], projected[4], projected[5]]);
    }

    let mut cand_filtered_covs = Vec::with_capacity(supported_count * 3);
    let mut cand_filtered_opacities = Vec::with_capacity(supported_count);
    let mut cand_half_extents = Vec::with_capacity(supported_count * 2);
    let mut order = Vec::with_capacity(supported_count);
    for (local, (screen_cov, &orig_id)) in cand_screen_covs
        .as_chunks::<3>()
        .0
        .iter()
        .zip(supported)
        .enumerate()
    {
        let filtered = filter_one_screen_covariance(
            screen_cov,
            opacities[orig_id as usize],
            filter_variance,
            variance,
            local,
        )
        .map_err(SplatErr::into_string)?;
        let cov_2d = [filtered[0], filtered[1], filtered[2]];
        let filtered_opacity = filtered[3];
        cand_filtered_covs.extend_from_slice(&cov_2d);
        cand_filtered_opacities.push(filtered_opacity);
        let bounds = bounds_for_one_splat(&cov_2d, filtered_opacity, cutoff);
        cand_half_extents.extend_from_slice(&bounds);
        if viewport_contains_splat(
            cand_screen_centers[local * 2],
            cand_screen_centers[local * 2 + 1],
            bounds[0],
            bounds[1],
            width,
            height,
        ) {
            order.push(local as u32);
        }
    }

    let cand_clips = if has_clip_plane {
        let (normal, offset) = validate_clip_plane(clip_normal, clip_offset)?;
        let filtered_chunks = cand_filtered_covs.as_chunks::<3>().0;
        let mut clips = Vec::with_capacity(order.len() * 3);
        for (vis_index, &local_id) in order.iter().enumerate() {
            let local = local_id as usize;
            let orig = supported[local] as usize;
            let coeffs = clip_coefficients_from_screen_covariance(
                center_at(local, orig),
                cov_at(local, orig),
                &filtered_chunks[local],
                fx,
                fy,
                &normal,
                offset,
                vis_index,
            )
            .map_err(SplatErr::into_string)?;
            clips.extend_from_slice(&coeffs);
        }
        Some(clips)
    } else {
        None
    };

    let mut sort_scratch = DepthSortScratch::default();
    let out_count = order.len();
    let sorted_positions = if cand_clips.is_some() {
        let mut indexed: Vec<u32> = (0..out_count as u32).collect();
        let mut order_depths = Vec::with_capacity(out_count);
        for &local_id in &order {
            order_depths.push(cand_depths[local_id as usize]);
        }
        if stable_descending_depth_order_in_place(&order_depths, &mut indexed, &mut sort_scratch) {
            sort_scratch.ids
        } else {
            indexed
        }
    } else if stable_descending_depth_order_in_place(&cand_depths, &mut order, &mut sort_scratch) {
        sort_scratch.ids
    } else {
        std::mem::take(&mut order)
    };

    let mut original_ids = Vec::with_capacity(out_count);
    let mut screen_centers = Vec::with_capacity(out_count * 2);
    let mut screen_covariances = Vec::with_capacity(out_count * 3);
    let mut out_opacities = Vec::with_capacity(out_count);
    let mut out_colors = Vec::with_capacity(out_count * 3);
    let mut out_depths = Vec::with_capacity(out_count);
    let mut out_half_extents = Vec::with_capacity(out_count * 2);
    let mut clip_coefficients = cand_clips
        .as_ref()
        .map(|_| Vec::with_capacity(out_count * 3));

    for pos in sorted_positions {
        let pos = pos as usize;
        let local = if cand_clips.is_some() {
            order[pos] as usize
        } else {
            pos
        };
        let orig = supported[local];
        original_ids.push(orig);
        let c2 = local * 2;
        let c3 = local * 3;
        screen_centers.extend_from_slice(&cand_screen_centers[c2..c2 + 2]);
        screen_covariances.extend_from_slice(&cand_filtered_covs[c3..c3 + 3]);
        out_opacities.push(cand_filtered_opacities[local]);
        if colors.is_empty() {
            out_colors.extend_from_slice(&[1., 1., 1.]);
        } else {
            let col = orig as usize * 3;
            out_colors.extend_from_slice(&colors[col..col + 3]);
        }
        out_depths.push(cand_depths[local]);
        out_half_extents.extend_from_slice(&cand_half_extents[c2..c2 + 2]);
        if let (Some(src), Some(dst)) = (&cand_clips, &mut clip_coefficients) {
            let vc3 = pos * 3;
            dst.extend_from_slice(&src[vc3..vc3 + 3]);
        }
    }

    let (tile_columns, tile_rows, tiles_packed) = if tile_size != 0. {
        let (columns, rows, packed) = bin_tile_indices(
            &screen_centers,
            &out_half_extents,
            out_count,
            |index| index as u32,
            width,
            height,
            tile_size,
        )?;
        (columns, rows, Some(packed))
    } else {
        (0, 0, None)
    };

    Ok(GaussianPreparedRaster {
        original_ids,
        screen_centers,
        screen_covariances,
        opacities: out_opacities,
        colors: out_colors,
        depths: out_depths,
        half_extents: out_half_extents,
        clip_coefficients,
        tiles_packed,
        tile_columns,
        tile_rows,
    })
}

/// Prepare one compact camera view across culling, projection, filtering, sorting, clipping and tiling.
/// Pass an empty `colors` slice to default retained splats to white `[1, 1, 1]`, and `tile_size = 0`
/// to skip tile binning.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen]
pub fn gaussian_prepare_raster(
    centers: &[f32],
    covariances: &[f32],
    opacities: &[f32],
    colors: &[f32],
    cutoff: f32,
    focal_x: f32,
    focal_y: f32,
    principal_x: f32,
    principal_y: f32,
    near: f32,
    far: f32,
    width: f64,
    height: f64,
    filter_variance: f32,
    has_clip_plane: bool,
    clip_normal: &[f32],
    clip_offset: f32,
    tile_size: f64,
) -> Result<GaussianPreparedRaster, String> {
    if !centers.len().is_multiple_of(3)
        || covariances.len() != centers.len() / 3 * 6
        || opacities.len() != centers.len() / 3
        || opacities.len() > MAX_SPLATS
    {
        return Err("expected xyz centers, six covariance values and one opacity per splat, at most 1000000 splats".into());
    }
    if !colors.is_empty() && colors.len() != centers.len() {
        return Err("Gaussian colors must use one RGB triple per center".into());
    }
    if tile_size != 0. {
        tile_dimensions(width, height, tile_size)?;
    }
    for (index, &value) in colors.iter().enumerate() {
        if !value.is_finite() || value < 0. {
            return Err(format!(
                "Gaussian color must be finite and non-negative at component {index}"
            ));
        }
    }
    if !cutoff.is_finite() || cutoff <= 0. || cutoff > 1. {
        return Err("Gaussian cutoff must be finite and in (0, 1]".into());
    }
    if opacities
        .iter()
        .any(|&value| !value.is_finite() || !(0. ..=1.).contains(&value))
    {
        return Err("Gaussian opacities must be finite values in [0, 1]".into());
    }
    if !valid_depth_clip_range(near, far) {
        return Err("expected finite near > 0 and far >= near for Gaussian depth clipping".into());
    }
    let near_f64 = f64::from(near);
    let far_f64 = f64::from(far);
    let mut supported = Vec::new();
    for (index, ((center, covariance), &opacity)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .zip(opacities)
        .enumerate()
    {
        if !center.iter().all(|value| value.is_finite()) || !valid_camera_covariance(covariance) {
            return Err(format!(
                "invalid Gaussian center, depth, covariance or opacity at splat {index}"
            ));
        }
        if opacity < cutoff || center[2] <= 0. {
            continue;
        }
        let depth = f64::from(center[2]);
        let radius = depth_support_radius(covariance[5], opacity, cutoff);
        let lower = add_outward(depth, -radius, false);
        let upper = add_outward(depth, radius, true);
        if lower <= far_f64 && upper >= near_f64 {
            supported.push(index as u32);
        }
    }
    let center_chunks = centers.as_chunks::<3>().0;
    let cov_chunks = covariances.as_chunks::<6>().0;
    prepare_supported_raster(
        &supported,
        |_, orig| &center_chunks[orig],
        |_, orig| &cov_chunks[orig],
        opacities,
        colors,
        cutoff,
        focal_x,
        focal_y,
        principal_x,
        principal_y,
        width,
        height,
        filter_variance,
        has_clip_plane,
        clip_normal,
        clip_offset,
        tile_size,
    )
}

/// Transform model-space PLY centers and covariances by `world_to_camera` and prepare one
/// compact camera view in a single WASM call without returning intermediate full-scene arrays.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen]
pub fn gaussian_prepare_ply_raster(
    centers: &[f32],
    covariances: &[f32],
    opacities: &[f32],
    world_to_camera: &[f32],
    cutoff: f32,
    focal_x: f32,
    focal_y: f32,
    principal_x: f32,
    principal_y: f32,
    near: f32,
    far: f32,
    width: f64,
    height: f64,
    filter_variance: f32,
    has_clip_plane: bool,
    clip_normal: &[f32],
    clip_offset: f32,
    tile_size: f64,
) -> Result<GaussianPreparedRaster, String> {
    if !centers.len().is_multiple_of(3)
        || covariances.len() != centers.len() / 3 * 6
        || opacities.len() != centers.len() / 3
        || opacities.len() > MAX_SPLATS
    {
        return Err("expected xyz centers, six covariance values and one opacity per splat, at most 1000000 splats".into());
    }
    let matrix = affine_camera_matrix(world_to_camera, "world-to-camera")?;
    let (linear, translation) = affine_linear_translation(matrix);
    if tile_size != 0. {
        tile_dimensions(width, height, tile_size)?;
    }
    if !cutoff.is_finite() || cutoff <= 0. || cutoff > 1. {
        return Err("Gaussian cutoff must be finite and in (0, 1]".into());
    }
    if opacities
        .iter()
        .any(|&value| !value.is_finite() || !(0. ..=1.).contains(&value))
    {
        return Err("Gaussian opacities must be finite values in [0, 1]".into());
    }
    if !valid_depth_clip_range(near, far) {
        return Err("expected finite near > 0 and far >= near for Gaussian depth clipping".into());
    }
    let mut max_supported = 0usize;
    for (index, ((center, covariance), &opacity)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .zip(opacities)
        .enumerate()
    {
        if !center.iter().all(|value| value.is_finite()) || !valid_camera_covariance(covariance) {
            return Err(format!(
                "invalid Gaussian center or covariance at splat {index}"
            ));
        }
        max_supported += usize::from(opacity >= cutoff);
    }
    let near_f64 = f64::from(near);
    let far_f64 = f64::from(far);
    let mut supported = Vec::with_capacity(max_supported);
    let mut supported_centers = Vec::with_capacity(max_supported);
    let mut supported_covs = Vec::with_capacity(max_supported);
    for (index, ((center, covariance), &opacity)) in centers
        .as_chunks::<3>()
        .0
        .iter()
        .zip(covariances.as_chunks::<6>().0)
        .zip(opacities)
        .enumerate()
    {
        let transformed =
            transform_one_splat_camera_space(center, covariance, &linear, &translation, index)
                .map_err(SplatErr::into_string)?;
        if opacity < cutoff || transformed[2] <= 0. {
            continue;
        }
        let depth = f64::from(transformed[2]);
        let radius = depth_support_radius(transformed[8], opacity, cutoff);
        let lower = add_outward(depth, -radius, false);
        let upper = add_outward(depth, radius, true);
        if lower <= far_f64 && upper >= near_f64 {
            supported.push(index as u32);
            supported_centers.push([transformed[0], transformed[1], transformed[2]]);
            supported_covs.push([
                transformed[3],
                transformed[4],
                transformed[5],
                transformed[6],
                transformed[7],
                transformed[8],
            ]);
        }
    }
    prepare_supported_raster(
        &supported,
        |local, _| &supported_centers[local],
        |local, _| &supported_covs[local],
        opacities,
        &[],
        cutoff,
        focal_x,
        focal_y,
        principal_x,
        principal_y,
        width,
        height,
        filter_variance,
        has_clip_plane,
        clip_normal,
        clip_offset,
        tile_size,
    )
}

/// Fused packed upload returned by [`GaussianPlyScene::prepare_upload`].
#[wasm_bindgen]
pub struct GaussianPreparedUpload {
    splat_data: Vec<f32>,
    original_ids: Vec<u32>,
    tiles_packed: Option<Vec<u32>>,
    tile_columns: usize,
    tile_rows: usize,
}

#[wasm_bindgen]
impl GaussianPreparedUpload {
    pub fn take_splat_data(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.splat_data)
    }

    pub fn take_original_ids(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.original_ids)
    }

    pub fn take_tiles_packed(&mut self) -> Option<Vec<u32>> {
        self.tiles_packed.take()
    }

    pub fn tile_columns(&self) -> usize {
        self.tile_columns
    }

    pub fn tile_rows(&self) -> usize {
        self.tile_rows
    }
}

/// WASM-resident trained PLY scene holding static model attributes across camera frames
/// with reusable preparation scratch buffers.
#[wasm_bindgen]
pub struct GaussianPlyScene {
    centers: Vec<[f32; 3]>,
    covariances: Vec<[f32; 6]>,
    opacities: Vec<f32>,
    sh_coefficients: Vec<f32>,
    sh_degree: u32,
    cand_depths: Vec<f32>,
    cand_orig_ids: Vec<u32>,
    cand_records: Vec<[f32; 15]>,
    indexed: Vec<u32>,
    sort_scratch: DepthSortScratch,
    tile_scratch: TileBinScratch,
}

#[inline(always)]
fn conic_and_inverse_from_cov_2d(
    cov_2d: &[f32; 3],
    index: usize,
) -> Result<([f32; 3], [f64; 3]), SplatErr> {
    let xx = f64::from(cov_2d[0]);
    let xy = f64::from(cov_2d[1]);
    let yy = f64::from(cov_2d[2]);
    let det = xx * yy - xy * xy;
    if !det.is_finite() || xx <= 0. || yy <= 0. || det <= 0. {
        return Err(SplatErr::at(
            "Prepared Gaussian covariance is not positive definite at index",
            index,
        ));
    }
    let inv_xx = yy / det;
    let inv_xy = -xy / det;
    let inv_yy = xx / det;
    let conic_xx = inv_xx as f32;
    let conic_xy = inv_xy as f32;
    let conic_yy = inv_yy as f32;
    if !conic_xx.is_finite() || !conic_xy.is_finite() || !conic_yy.is_finite() {
        return Err(SplatErr::at(
            "Gaussian conic exceeds f32 range at index",
            index,
        ));
    }
    if conic_xx <= 0.
        || conic_yy <= 0.
        || f64::from(conic_xx) * f64::from(conic_yy) - f64::from(conic_xy).powi(2) <= 0.
    {
        return Err(SplatErr::at(
            "Gaussian conic is not positive definite after f32 rounding at index",
            index,
        ));
    }
    Ok(([conic_xx, conic_xy, conic_yy], [inv_xx, inv_xy, inv_yy]))
}

#[cfg(test)]
fn conic_from_cov_2d(cov_2d: &[f32; 3], index: usize) -> Result<[f32; 3], String> {
    conic_and_inverse_from_cov_2d(cov_2d, index)
        .map(|(conic, _)| conic)
        .map_err(SplatErr::into_string)
}

#[inline(always)]
fn cholesky_from_conic(conic: [f32; 3]) -> [f32; 3] {
    let xx = f64::from(conic[0]);
    let xy = f64::from(conic[1]);
    let yy = f64::from(conic[2]);
    let root = xx.sqrt();
    [
        root as f32,
        (xy / root) as f32,
        ((xx * yy - xy * xy) / xx).sqrt() as f32,
    ]
}

#[wasm_bindgen]
impl GaussianPlyScene {
    #[wasm_bindgen(constructor)]
    pub fn new(
        centers: &[f32],
        covariances: &[f32],
        opacities: &[f32],
        sh_coefficients: &[f32],
        sh_degree: u32,
    ) -> Result<GaussianPlyScene, String> {
        if sh_degree > 3 {
            return Err("Gaussian SH degree must be between 0 and 3".into());
        }
        if !centers.len().is_multiple_of(3)
            || covariances.len() != centers.len() / 3 * 6
            || opacities.len() != centers.len() / 3
            || opacities.len() > MAX_SPLATS
        {
            return Err("expected xyz centers, six covariance values and one opacity per splat, at most 1000000 splats".into());
        }
        let coef_count = (sh_degree as usize + 1).pow(2);
        let expected_sh = centers
            .len()
            .checked_mul(coef_count)
            .ok_or("Gaussian SH coefficient count overflows")?;
        if sh_coefficients.len() != expected_sh {
            return Err("Gaussian SH coefficient count does not match centers and degree".into());
        }
        if opacities
            .iter()
            .any(|&value| !value.is_finite() || !(0. ..=1.).contains(&value))
        {
            return Err("Gaussian opacities must be finite values in [0, 1]".into());
        }
        let center_chunks = centers.as_chunks::<3>().0;
        let cov_chunks = covariances.as_chunks::<6>().0;
        for (index, (center, covariance)) in center_chunks.iter().zip(cov_chunks).enumerate() {
            if !center.iter().all(|value| value.is_finite()) || !valid_camera_covariance(covariance)
            {
                return Err(format!(
                    "invalid Gaussian center or covariance at splat {index}"
                ));
            }
        }
        Ok(Self {
            centers: center_chunks.to_vec(),
            covariances: cov_chunks.to_vec(),
            opacities: opacities.to_vec(),
            sh_coefficients: sh_coefficients.to_vec(),
            sh_degree,
            cand_depths: Vec::new(),
            cand_orig_ids: Vec::new(),
            cand_records: Vec::new(),
            indexed: Vec::new(),
            sort_scratch: DepthSortScratch::default(),
            tile_scratch: TileBinScratch::default(),
        })
    }

    pub fn splat_count(&self) -> usize {
        self.opacities.len()
    }

    pub fn sh_degree(&self) -> u32 {
        self.sh_degree
    }

    /// Transform, cull, project, filter, clip, evaluate SH sequentially, depth-sort,
    /// pack `15×f32` quadratic GPU upload records and optionally bin tiles in a single WASM call.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_upload(
        &mut self,
        world_to_camera: &[f32],
        model_camera_position: &[f32],
        cutoff: f32,
        focal_x: f32,
        focal_y: f32,
        principal_x: f32,
        principal_y: f32,
        near: f32,
        far: f32,
        width: f64,
        height: f64,
        filter_variance: f32,
        has_clip_plane: bool,
        clip_normal: &[f32],
        clip_offset: f32,
        tile_size: f64,
    ) -> Result<GaussianPreparedUpload, String> {
        self.prepare_upload_with_encoding(
            world_to_camera,
            model_camera_position,
            cutoff,
            focal_x,
            focal_y,
            principal_x,
            principal_y,
            near,
            far,
            width,
            height,
            filter_variance,
            has_clip_plane,
            clip_normal,
            clip_offset,
            tile_size,
            false,
        )
    }

    /// Same single-pass preparation as [`Self::prepare_upload`], encoding Cholesky conic
    /// factors `[sqrt(cxx), cxy/sqrt(cxx), sqrt((cxx*cyy - cxy^2)/cxx)]` directly in WASM.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_cholesky_upload(
        &mut self,
        world_to_camera: &[f32],
        model_camera_position: &[f32],
        cutoff: f32,
        focal_x: f32,
        focal_y: f32,
        principal_x: f32,
        principal_y: f32,
        near: f32,
        far: f32,
        width: f64,
        height: f64,
        filter_variance: f32,
        has_clip_plane: bool,
        clip_normal: &[f32],
        clip_offset: f32,
        tile_size: f64,
    ) -> Result<GaussianPreparedUpload, String> {
        self.prepare_upload_with_encoding(
            world_to_camera,
            model_camera_position,
            cutoff,
            focal_x,
            focal_y,
            principal_x,
            principal_y,
            near,
            far,
            width,
            height,
            filter_variance,
            has_clip_plane,
            clip_normal,
            clip_offset,
            tile_size,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_upload_with_encoding(
        &mut self,
        world_to_camera: &[f32],
        model_camera_position: &[f32],
        cutoff: f32,
        focal_x: f32,
        focal_y: f32,
        principal_x: f32,
        principal_y: f32,
        near: f32,
        far: f32,
        width: f64,
        height: f64,
        filter_variance: f32,
        has_clip_plane: bool,
        clip_normal: &[f32],
        clip_offset: f32,
        tile_size: f64,
        encode_cholesky: bool,
    ) -> Result<GaussianPreparedUpload, String> {
        const STRIDE: usize = 15;
        let matrix = affine_camera_matrix(world_to_camera, "world-to-camera")?;
        let (linear, translation) = affine_linear_translation(matrix);
        let camera_position: &[f32; 3] = model_camera_position
            .try_into()
            .map_err(|_| "Gaussian SH camera position must contain three values")?;
        if !camera_position.iter().all(|value| value.is_finite()) {
            return Err("Gaussian SH camera position must be finite".into());
        }
        if tile_size != 0. {
            tile_dimensions(width, height, tile_size)?;
        }
        if !cutoff.is_finite() || cutoff <= 0. || cutoff > 1. {
            return Err("Gaussian cutoff must be finite and in (0, 1]".into());
        }
        if !valid_depth_clip_range(near, far) {
            return Err(
                "expected finite near > 0 and far >= near for Gaussian depth clipping".into(),
            );
        }
        if [focal_x, focal_y, principal_x, principal_y]
            .iter()
            .any(|value| !value.is_finite())
            || focal_x <= 0.
            || focal_y <= 0.
        {
            return Err("camera intrinsics must be finite with positive focal lengths".into());
        }
        if !filter_variance.is_finite() || filter_variance < 0. {
            return Err("Gaussian filter variance must be finite and nonnegative".into());
        }
        if !width.is_finite() || !height.is_finite() || width <= 0. || height <= 0. {
            return Err("Gaussian viewport dimensions must be finite and positive".into());
        }
        let clip_plane = if has_clip_plane {
            Some(validate_clip_plane(clip_normal, clip_offset)?)
        } else {
            None
        };

        let near_f64 = f64::from(near);
        let far_f64 = f64::from(far);
        let fx = f64::from(focal_x);
        let fy = f64::from(focal_y);
        let px = f64::from(principal_x);
        let py = f64::from(principal_y);
        let variance = f64::from(filter_variance);

        self.fill_ply_candidates(
            &linear,
            &translation,
            camera_position,
            cutoff,
            fx,
            fy,
            px,
            py,
            near_f64,
            far_f64,
            width,
            height,
            filter_variance,
            variance,
            clip_plane.as_ref(),
            encode_cholesky,
        )
        .map_err(SplatErr::into_string)?;

        let out_count = self.cand_depths.len();
        self.indexed.clear();
        self.indexed.extend(0..out_count as u32);
        let use_scratch = stable_descending_depth_order_in_place(
            &self.cand_depths,
            &mut self.indexed,
            &mut self.sort_scratch,
        );
        let sorted_positions = if use_scratch {
            &self.sort_scratch.ids[..out_count]
        } else {
            &self.indexed[..out_count]
        };

        let mut splat_data = vec![0_f32; out_count * STRIDE];
        let mut original_ids = Vec::with_capacity(out_count);
        for (&pos, dst_rec) in sorted_positions
            .iter()
            .zip(splat_data.as_chunks_mut::<STRIDE>().0)
        {
            let pos = pos as usize;
            original_ids.push(self.cand_orig_ids[pos]);
            *dst_rec = self.cand_records[pos];
        }

        let (tile_columns, tile_rows, tiles_packed) = if tile_size != 0. {
            let (columns, rows, packed) = bin_tile_bounds_with_scratch(
                out_count,
                |index| index as u32,
                |index, _| {
                    let rec = index * STRIDE;
                    (
                        [splat_data[rec], splat_data[rec + 1]],
                        [splat_data[rec + 2], splat_data[rec + 3]],
                    )
                },
                width,
                height,
                tile_size,
                &mut self.tile_scratch,
            )?;
            (columns, rows, Some(packed))
        } else {
            (0, 0, None)
        };

        Ok(GaussianPreparedUpload {
            splat_data,
            original_ids,
            tiles_packed,
            tile_columns,
            tile_rows,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_ply_candidates(
        &mut self,
        linear: &[[f64; 3]; 3],
        translation: &[f64; 3],
        camera_position: &[f32; 3],
        cutoff: f32,
        fx: f64,
        fy: f64,
        px: f64,
        py: f64,
        near_f64: f64,
        far_f64: f64,
        width: f64,
        height: f64,
        filter_variance: f32,
        variance: f64,
        clip_plane: Option<&([f64; 3], f64)>,
        encode_cholesky: bool,
    ) -> Result<(), SplatErr> {
        let sh_degree = self.sh_degree;
        let sh_stride = (sh_degree as usize + 1).pow(2) * 3;
        self.cand_depths.clear();
        self.cand_orig_ids.clear();
        self.cand_records.clear();

        let centers = &self.centers;
        let covariances = &self.covariances;
        let opacities = &self.opacities;
        let sh_coefficients = &self.sh_coefficients;

        for (index, ((center, covariance), &opacity)) in
            centers.iter().zip(covariances).zip(opacities).enumerate()
        {
            if opacity < cutoff {
                continue;
            }
            let z_cam = linear[2][0] * f64::from(center[0])
                + linear[2][1] * f64::from(center[1])
                + linear[2][2] * f64::from(center[2])
                + translation[2];
            if !(z_cam > 0. && (z_cam as f32) > 0.) {
                continue;
            }
            let transformed =
                transform_one_splat_camera_space(center, covariance, linear, translation, index)?;
            if transformed[2] <= 0. {
                continue;
            }
            let depth = f64::from(transformed[2]);
            let radius = depth_support_radius(transformed[8], opacity, cutoff);
            let lower = add_outward(depth, -radius, false);
            let upper = add_outward(depth, radius, true);
            if lower > far_f64 || upper < near_f64 {
                continue;
            }
            let center_cam = [transformed[0], transformed[1], transformed[2]];
            let cov_cam = [
                transformed[3],
                transformed[4],
                transformed[5],
                transformed[6],
                transformed[7],
                transformed[8],
            ];
            let projected = project_one_splat(&center_cam, &cov_cam, fx, fy, px, py, index)?;
            let filtered = filter_one_screen_covariance(
                &[projected[3], projected[4], projected[5]],
                opacity,
                filter_variance,
                variance,
                index,
            )?;
            let cov_2d = [filtered[0], filtered[1], filtered[2]];
            let filtered_opacity = filtered[3];
            let bounds = bounds_for_one_splat(&cov_2d, filtered_opacity, cutoff);
            if !viewport_contains_splat(
                projected[0],
                projected[1],
                bounds[0],
                bounds[1],
                width,
                height,
            ) {
                continue;
            }
            let vis_hint = self.cand_orig_ids.len();
            let (conic, inverse_cov_2d) = conic_and_inverse_from_cov_2d(&cov_2d, vis_hint)?;
            let encoded_conic = if encode_cholesky {
                cholesky_from_conic(conic)
            } else {
                conic
            };
            let (clip_x, clip_y, clip_z, clip_enabled) = if let Some((normal, offset)) = clip_plane
            {
                let coeffs = clip_coefficients_from_inverse(
                    &center_cam,
                    &cov_cam,
                    &inverse_cov_2d,
                    fx,
                    fy,
                    normal,
                    *offset,
                    vis_hint,
                )?;
                (coeffs[0], coeffs[1], coeffs[2], 1.0_f32)
            } else {
                (0.0_f32, 0.0_f32, 0.0_f32, 0.0_f32)
            };
            let sh_start = index * sh_stride;
            let rgb = evaluate_sh_rgb(
                center,
                &sh_coefficients[sh_start..sh_start + sh_stride],
                sh_degree,
                camera_position,
                vis_hint,
            )?;
            self.cand_depths.push(projected[2]);
            self.cand_orig_ids.push(index as u32);
            self.cand_records.push([
                projected[0],
                projected[1],
                bounds[0],
                bounds[1],
                encoded_conic[0],
                encoded_conic[1],
                encoded_conic[2],
                filtered_opacity,
                clip_x,
                clip_y,
                clip_z,
                clip_enabled,
                rgb[0],
                rgb[1],
                rgb[2],
            ]);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::IDENTITY;

    #[test]
    fn log_scales_and_quaternions_produce_f32_camera_covariances() {
        let result = gaussian_covariances_from_log_scales_rotations(
            &[
                0.,
                2_f32.ln(),
                3_f32.ln(),
                2_f32.ln(),
                3_f32.ln(),
                4_f32.ln(),
            ],
            &[1., 0., 0., 0., 2_f32.sqrt() / 2., 0., 0., 2_f32.sqrt() / 2.],
        )
        .unwrap();
        let expected = [1., 0., 0., 4., 0., 9., 9., 0., 0., 4., 0., 16.];
        for (actual, expected) in result.iter().zip(expected) {
            assert!((actual - expected).abs() <= 2e-6 * expected.max(1.));
        }
        let normalized =
            gaussian_covariances_from_log_scales_rotations(&[0., 0., 0.], &[1e-30, 0., 0., 0.])
                .unwrap();
        assert_eq!(normalized, [1., 0., 0., 1., 0., 1.]);
    }

    #[test]
    fn log_scale_covariances_reject_invalid_parameterizations() {
        assert!(gaussian_covariances_from_log_scales_rotations(&[0., 0.], &[]).is_err());
        assert!(
            gaussian_covariances_from_log_scales_rotations(&[0., 0., 0.], &[0., 0., 0., 0.])
                .is_err()
        );
        assert!(gaussian_covariances_from_log_scales_rotations(
            &[f32::INFINITY, 0., 0.],
            &[1., 0., 0., 0.]
        )
        .is_err());
        assert!(gaussian_covariances_from_log_scales_rotations(
            &[-1000., 0., 0.],
            &[1., 0., 0., 0.]
        )
        .is_err());
        assert!(
            gaussian_covariances_from_log_scales_rotations(&[100., 0., 0.], &[1., 0., 0., 0.])
                .is_err()
        );
    }

    #[test]
    fn sh_colors_follow_view_direction_through_degree_three() {
        let degree_one = [
            0., 0., 0., -2., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 1., 0.,
            0., 0., 0.,
        ];
        let result =
            gaussian_sh_colors(&[0., 1., 0., 0., 0., 1.], &degree_one, 1, &[0., 0., 0.]).unwrap();
        assert!((result[0] - (0.5 + 2. * SH_C1 as f32)).abs() < 2e-6);
        assert_eq!(&result[1..3], &[0.5, 0.5]);
        assert_eq!(result[3], 0.5);
        assert!((result[4] - (0.5 + SH_C1 as f32)).abs() < 2e-6);
        assert_eq!(result[5], 0.5);

        let mut degree_three = [0.; 48];
        degree_three[15 * 3] = -1.;
        let degree_three =
            gaussian_sh_colors(&[1., 0., 0.], &degree_three, 3, &[0., 0., 0.]).unwrap();
        assert!((degree_three[0] - (0.5 - SH_C3[6] as f32)).abs() < 2e-6);
        assert_eq!(&degree_three[1..], &[0.5, 0.5]);
    }

    #[test]
    fn sh_colors_reject_invalid_batches_and_camera_positions() {
        let centers = [0., 0., 1.];
        let coefficients = [0., 0., 0.];
        assert!(gaussian_sh_colors(&centers, &coefficients, 4, &[0., 0., 0.]).is_err());
        assert!(gaussian_sh_colors(&centers, &[], 0, &[0., 0., 0.]).is_err());
        assert!(gaussian_sh_colors(&centers, &coefficients, 0, &[0., 0.]).is_err());
        for degree in 1..=3_u32 {
            let coefficients = vec![0.; 3 * (degree as usize + 1).pow(2)];
            assert!(
                gaussian_sh_colors(&centers, &coefficients, degree, &centers)
                    .unwrap_err()
                    .contains("coincides")
            );
        }
        assert!(gaussian_sh_colors(&[0., f32::NAN, 1.], &coefficients, 0, &centers).is_err());
        assert!(gaussian_sh_colors(&centers, &coefficients, 0, &[0., 0., f32::INFINITY]).is_err());
        assert!(gaussian_sh_colors(&centers, &[f32::NAN, 0., 0.], 0, &[0., 0., 0.]).is_err());
    }

    #[test]
    fn camera_space_transform_moves_centers_and_rotates_covariances() {
        let matrix = [
            0., 3., 0., 0., -2., 0., 0., 0., 0., 0., 0.5, 0., 10., 20., 30., 1.,
        ];
        let result =
            gaussian_transform_camera_space(&[1., 2., 3.], &[4., 1., 2., 9., 3., 16.], &matrix)
                .unwrap();
        assert_eq!(result, [6., 23., 31.5, 36., -6., -3., 36., 3., 4.]);
        let identity =
            gaussian_transform_camera_space(&[1., 2., 3.], &[4., 1., 2., 9., 3., 16.], &IDENTITY)
                .unwrap();
        assert_eq!(identity, [1., 2., 3., 4., 1., 2., 9., 3., 16.]);
    }

    #[test]
    fn camera_space_transform_rejects_projective_singular_and_invalid_inputs() {
        let center = [0., 0., 1.];
        let covariance = [1., 0., 0., 1., 0., 1.];
        assert!(gaussian_transform_camera_space(&center, &covariance, &[0.; 15]).is_err());
        let mut projective = IDENTITY;
        projective[3] = 1.;
        assert!(gaussian_transform_camera_space(&center, &covariance, &projective).is_err());
        let mut singular = IDENTITY;
        singular[0] = 0.;
        assert!(gaussian_transform_camera_space(&center, &covariance, &singular).is_err());
        assert!(
            gaussian_transform_camera_space(&[f32::NAN, 0., 1.], &covariance, &IDENTITY).is_err()
        );
        assert!(
            gaussian_transform_camera_space(&center, &[1., 1., 0., 1., 0., 1.], &IDENTITY).is_err()
        );
    }

    #[test]
    fn three_camera_composition_converts_negative_z_and_rejects_invalid_matrices() {
        let mut model = IDENTITY;
        model[12] = 2.;
        let mut view = IDENTITY;
        view[14] = -5.;
        assert_eq!(
            gaussian_compose_three_camera(&model, &view).unwrap(),
            [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., -1., 0., 2., 0., 5., 1.]
        );
        let mut projective = IDENTITY;
        projective[3] = 1.;
        assert!(gaussian_compose_three_camera(&projective, &IDENTITY).is_err());
        let mut singular = IDENTITY;
        singular[5] = 0.;
        assert!(gaussian_compose_three_camera(&IDENTITY, &singular).is_err());
        assert!(gaussian_compose_three_camera(&[0.; 15], &IDENTITY).is_err());
    }

    #[test]
    fn model_camera_position_inverts_affine_model_transforms() {
        let matrix = [
            0., 3., 0., 0., -2., 0., 0., 0., 0., 0., 0.5, 0., 10., 20., 30., 1.,
        ];
        assert_eq!(
            gaussian_model_camera_position(&matrix, &[6., 23., 31.5]).unwrap(),
            [1., 2., 3.]
        );
        let mut projective = IDENTITY;
        projective[3] = 1.;
        assert!(gaussian_model_camera_position(&projective, &[0., 0., 0.]).is_err());
        let mut singular = IDENTITY;
        singular[5] = 0.;
        assert!(gaussian_model_camera_position(&singular, &[0., 0., 0.]).is_err());
        assert!(gaussian_model_camera_position(&IDENTITY, &[0., 0.]).is_err());
        assert!(gaussian_model_camera_position(&IDENTITY, &[f32::NAN, 0., 0.]).is_err());
    }

    #[test]
    fn opacity_changes_support_and_keeps_threshold_equality() {
        let cutoff = 1. / 255.;
        let values =
            gaussian_screen_bounds(&[4., 0., 9.].repeat(4), &[1., 0.1, cutoff, 0.], cutoff)
                .unwrap();
        assert!(values[0] > values[2] && values[1] > values[3]);
        assert_eq!(&values[4..], &[0.5, 0.5, 0., 0.]);
        let radius = (2. * (1. / f64::from(cutoff)).ln()).sqrt();
        assert!(f64::from(values[0]) >= radius * 2. + 0.5);
        assert!(f64::from(values[1]) >= radius * 3. + 0.5);
    }

    #[test]
    fn perspective_projection_uses_f64_jacobian_and_keeps_cross_terms() {
        let result = gaussian_project_covariances(
            &[2., 3., 10.],
            &[1., 0.2, 0.1, 4., 0.3, 9.],
            100.,
            200.,
            320.,
            240.,
        )
        .unwrap();
        assert_eq!(&result[..3], &[340., 300., 10.]);
        assert!((result[3] - 132.).abs() < 1e-5);
        assert!((result[4] - 130.).abs() < 1e-5);
        assert!((result[5] - 1852.).abs() < 1e-5);
    }

    #[test]
    fn halfspace_clip_coefficients_follow_the_affine_conditional_gaussian() {
        let centered = gaussian_halfspace_clip_coefficients(
            &[0., 0., 2.],
            &[1., 0., 0., 1., 0., 1.],
            2.,
            2.,
            &[0., 0., -1.],
            -1.,
        )
        .unwrap();
        assert_eq!(centered, [0., 0., 1.]);

        let coefficients = gaussian_halfspace_clip_coefficients(
            &[0., 0., 2.],
            &[0.02, 0., 0., 0.02, 0., 0.04],
            96.,
            96.,
            &[0.8, 0., -0.6],
            -1.2,
        )
        .unwrap();
        assert!((coefficients[0] - 0.138_888_9).abs() < 1e-6);
        assert_eq!(coefficients[1], 0.);
        assert_eq!(coefficients[2], 0.);
        let scaled = gaussian_halfspace_clip_coefficients(
            &[0., 0., 2.],
            &[0.02, 0., 0., 0.02, 0., 0.04],
            96.,
            96.,
            &[2.4, 0., -1.8],
            -3.6,
        )
        .unwrap();
        for (value, scaled) in coefficients.iter().zip(scaled) {
            assert!((value - scaled).abs() < 2e-6);
        }
    }

    #[test]
    fn filtered_halfspace_matches_the_blurred_joint_distribution() {
        let centers = [0., 0., 2.];
        let covariance = [1. / 64., 0., 0., 1. / 64., 0., 1. / 64.];
        let normal = [1., 0., 0.];
        let unfiltered =
            gaussian_halfspace_clip_coefficients(&centers, &covariance, 16., 16., &normal, 0.0625)
                .unwrap();
        assert!(unfiltered[0].is_finite() && unfiltered[0] > 0.);
        assert_eq!(unfiltered[1], 0.);
        assert_eq!(unfiltered[2] / unfiltered[0], 0.5);
        let coefficients = |variance| {
            gaussian_filtered_halfspace_clip_coefficients(
                &centers,
                &covariance,
                16.,
                16.,
                &normal,
                0.0625,
                variance,
            )
        };
        assert_eq!(coefficients(0.).unwrap(), unfiltered);
        let filtered = coefficients(1.).unwrap();
        // Unit screen variance plus unit blur gives conditional variance 1/128.
        assert!((filtered[0] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
        assert_eq!(filtered[1], 0.);
        assert_eq!(filtered[0], filtered[2]);
        for variance in [-1., f32::NAN, f32::INFINITY] {
            assert!(coefficients(variance).is_err());
            assert!(gaussian_filtered_halfspace_clip_coefficients(
                &[],
                &[],
                16.,
                16.,
                &normal,
                0.,
                variance,
            )
            .is_err());
        }
        assert!(gaussian_filtered_halfspace_clip_coefficients(
            &centers,
            &[f32::MAX, 0., 0., f32::MAX, 0., f32::MAX],
            2.,
            2.,
            &normal,
            0.,
            f32::MAX,
        )
        .is_err());
    }

    #[test]
    fn halfspace_clipping_preserves_world_units_for_tiny_and_large_gaussians() {
        for scale in [2_f32.powi(-40), 1., 2_f32.powi(40)] {
            for filter in [0., 0.25, 1.] {
                let variance = scale * scale / 64.;
                let coefficients = gaussian_filtered_halfspace_clip_coefficients(
                    &[0., 0., 2. * scale],
                    &[variance, 0., 0., variance, 0., variance],
                    16.,
                    16.,
                    &[0., 0., -1.],
                    -2.0625 * scale,
                    filter,
                )
                .unwrap();
                // Independent depth marginal: (plane - center) / sigma = -0.5.
                assert_eq!(coefficients, [0., 0., -0.5]);
            }
        }
    }

    #[test]
    fn halfspace_clip_coefficients_reject_invalid_complete_batches() {
        let centers = [0., 0., 2., 0., 0., 2.];
        let covariance = [1., 0., 0., 1., 0., 1.].repeat(2);
        for normal in [[0., 0., 0.], [f32::NAN, 0., 1.]] {
            assert!(gaussian_halfspace_clip_coefficients(
                &centers,
                &covariance,
                1.,
                1.,
                &normal,
                0.
            )
            .is_err());
        }
        assert!(
            gaussian_halfspace_clip_coefficients(&centers, &covariance, 1., 1., &[0., 0.], 0.)
                .is_err()
        );
        assert!(gaussian_halfspace_clip_coefficients(
            &[0., 0., 2., 0., 0., -1.],
            &covariance,
            1.,
            1.,
            &[0., 0., -1.],
            -1.
        )
        .is_err());
    }

    #[test]
    fn screen_filter_expands_covariance_and_preserves_continuous_energy() {
        let covariance = [4., 1., 9.];
        let opacity = [0.5];
        assert_eq!(
            gaussian_filter_screen_covariances(&covariance, &opacity, 0.).unwrap(),
            [4., 1., 9., 0.5]
        );
        let filtered = gaussian_filter_screen_covariances(&covariance, &opacity, 1.).unwrap();
        assert_eq!(&filtered[..3], &[5., 1., 10.]);
        let original_area = (4_f64 * 9. - 1.).sqrt();
        let filtered_area = (5_f64 * 10. - 1.).sqrt();
        assert!(filtered[3] < opacity[0]);
        assert!(
            (f64::from(filtered[3]) * filtered_area - f64::from(opacity[0]) * original_area).abs()
                < 1e-6
        );
    }

    #[test]
    fn screen_filter_validates_complete_batches_and_output_range() {
        let covariance = [1., 0., 1., 1., 0., 1.];
        let opacity = [1., 0.5];
        for variance in [-1., f32::NAN, f32::INFINITY] {
            assert!(gaussian_filter_screen_covariances(&covariance, &opacity, variance).is_err());
        }
        assert!(
            gaussian_filter_screen_covariances(&[1., 0., 1., 1., 2., 1.], &opacity, 1.).is_err()
        );
        assert!(gaussian_filter_screen_covariances(&covariance, &[1., f32::NAN], 1.).is_err());
        assert!(
            gaussian_filter_screen_covariances(&[f32::MAX, 0., f32::MAX], &[1.], f32::MAX).is_err()
        );
        assert_eq!(
            gaussian_filter_screen_covariances(&[], &[], 1.).unwrap(),
            []
        );
    }

    #[test]
    fn projection_rejects_covariances_that_degenerate_when_stored_as_f32() {
        for center in [[0., 0., 1e30], [1e5, 1e5, 1.], [1e5, 100001., 1.]] {
            let centers = [0., 0., 1., center[0], center[1], center[2]];
            let covariance = [1., 0., 0., 1., 0., 1.].repeat(2);
            let error =
                gaussian_project_covariances(&centers, &covariance, 1., 1., 0., 0.).unwrap_err();
            assert!(
                error.contains("positive definite in f32 at splat 1"),
                "{error}"
            );
        }
    }

    #[test]
    fn projection_keeps_representable_positive_covariances_without_an_epsilon_floor() {
        let tiny = gaussian_project_covariances(
            &[0., 0., 2_f32.powi(74)],
            &[0.5, 0., 0., 0.5, 0., 1.],
            1.,
            1.,
            0.,
            0.,
        )
        .unwrap();
        assert_eq!(&tiny[3..], &[f32::from_bits(1), 0., f32::from_bits(1)]);
        assert!(gaussian_screen_bounds(&tiny[3..], &[1.], 1. / 255.).is_ok());
        let huge = gaussian_project_covariances(
            &[0., 0., 1.],
            &[f32::MAX, 0., 0., f32::MAX, 0., f32::MAX],
            1.,
            1.,
            0.,
            0.,
        )
        .unwrap();
        assert_eq!(&huge[3..], &[f32::MAX, 0., f32::MAX]);
        assert!(gaussian_screen_bounds(&huge[3..], &[1.], 1. / 255.).is_ok());
    }

    #[test]
    fn perspective_projection_rejects_invalid_batch_atomically() {
        assert!(gaussian_project_covariances(
            &[0., 0., 2., 0., 0., -1.],
            &[1., 0., 0., 1., 0., 1., 1., 0., 0., 1., 0., 1.],
            1.,
            1.,
            0.,
            0.
        )
        .unwrap_err()
        .contains("splat 1"));
        assert!(gaussian_project_covariances(&[0., 0.], &[], 1., 1., 0., 0.).is_err());
    }

    #[test]
    fn rotated_ellipse_boundary_stays_inside_the_padded_quad() {
        let covariance = [25., 12., 9.];
        let cutoff = 1. / 255.;
        let extents = gaussian_screen_bounds(&covariance, &[0.2], cutoff).unwrap();
        let radius = (2. * (f64::from(0.2_f32) / f64::from(cutoff)).ln()).sqrt();
        for step in 0..360 {
            let angle = f64::from(step).to_radians();
            let x = radius * 5. * angle.cos();
            let y = radius * (2.4 * angle.cos() + (9_f64 - 2.4 * 2.4).sqrt() * angle.sin());
            assert!(x.abs() + 0.5 <= f64::from(extents[0]));
            assert!(y.abs() + 0.5 <= f64::from(extents[1]));
        }
    }

    #[test]
    fn finite_covariance_extremes_do_not_overflow_or_drop_pixel_padding() {
        let tiny = f32::from_bits(1);
        let result =
            gaussian_screen_bounds(&[tiny, 0., tiny, f32::MAX, 0., f32::MAX], &[1., 1.], tiny)
                .unwrap();
        assert!(result.iter().all(|value| value.is_finite() && *value > 0.5));
        assert_eq!(gaussian_screen_bounds(&[], &[], 1.).unwrap(), []);
    }

    #[test]
    fn invalid_batches_are_rejected_even_when_opacity_is_invisible() {
        for covariance in [[0., 0., 1.], [1., 2., 1.], [1., 1., 1.], [f32::NAN, 0., 1.]] {
            assert!(gaussian_screen_bounds(&covariance, &[0.], 0.01).is_err());
        }
        for opacity in [-1., 1.1, f32::NAN, f32::INFINITY] {
            assert!(gaussian_screen_bounds(&[1., 0., 1.], &[opacity], 0.01).is_err());
        }
        for cutoff in [0., -1., 2., f32::NAN, f32::INFINITY] {
            assert!(gaussian_screen_bounds(&[1., 0., 1.], &[1.], cutoff).is_err());
        }
        assert!(gaussian_screen_bounds(&[1., 0.], &[1.], 0.01).is_err());
        assert!(gaussian_screen_bounds(&[], &vec![1.; MAX_SPLATS + 1], 0.01).is_err());
    }

    #[test]
    fn visible_indices_are_stable_and_match_bound_culling() {
        let cutoff = 1. / 255.;
        let opacity = [0., cutoff - f32::EPSILON, cutoff, 0.2, 1.];
        assert_eq!(
            gaussian_visible_indices(&opacity, cutoff).unwrap(),
            [2, 3, 4]
        );
        let bounds =
            gaussian_screen_bounds(&[1., 0., 1.].repeat(opacity.len()), &opacity, cutoff).unwrap();
        for index in 0..opacity.len() {
            assert_eq!(
                bounds[index * 2] > 0. || bounds[index * 2 + 1] > 0.,
                opacity[index] >= cutoff
            );
        }
        assert!(gaussian_visible_indices(&[f32::NAN], cutoff).is_err());
        assert!(gaussian_visible_indices(&[1.], 0.).is_err());
        assert_eq!(gaussian_visible_indices(&[], cutoff).unwrap(), []);
        assert_eq!(gaussian_visible_indices(&[0.; 4], cutoff).unwrap(), []);
        assert_eq!(
            gaussian_visible_indices(&[1.; 4], 1.).unwrap(),
            [0, 1, 2, 3]
        );
        assert!(gaussian_visible_indices(&vec![0.; MAX_SPLATS + 1], cutoff).is_err());
    }

    #[test]
    fn viewport_candidates_keep_all_touching_edges_and_input_order() {
        let centers = [
            -1., 2., 5., 2., 2., -1., 2., 5., -2., 2., 6., 2., 2., -2., 2., 6., 2., 2., 2., 2.,
        ];
        let mut extents = [1.; 20];
        extents[18] = 0.;
        let candidates = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
        assert_eq!(
            gaussian_viewport_indices(&centers, &extents, &candidates, 4., 4.).unwrap(),
            [8, 3, 2, 1, 0]
        );
        assert_eq!(
            gaussian_viewport_indices(&[], &[], &[], 4., 4.).unwrap(),
            []
        );
        assert_eq!(
            gaussian_viewport_indices(&centers, &extents, &[], 4., 4.).unwrap(),
            []
        );
    }

    #[test]
    fn viewport_candidates_handle_extreme_and_subnormal_bounds() {
        let tiny = f32::from_bits(1);
        assert_eq!(
            gaussian_viewport_indices(
                &[-f32::MAX, 0., f32::MAX, 0., tiny, tiny, -tiny, tiny],
                &[f32::MAX, 1., f32::MAX, 1., tiny, tiny, tiny, tiny],
                &[3, 2, 1, 0],
                f64::from(tiny),
                f64::from(tiny),
            )
            .unwrap(),
            [3, 2, 1, 0]
        );
        assert_eq!(
            gaussian_viewport_indices(&[2. + f32::EPSILON * 2., 1.], &[1., 1.], &[0], 1., 1.)
                .unwrap(),
            []
        );
    }

    #[test]
    fn viewport_candidates_validate_entire_batches() {
        for invalid in [0., -1., f64::INFINITY, f64::NAN] {
            assert!(gaussian_viewport_indices(&[], &[], &[], invalid, 1.).is_err());
            assert!(gaussian_viewport_indices(&[], &[], &[], 1., invalid).is_err());
        }
        for invalid in [-1., f32::INFINITY, f32::NAN] {
            assert!(gaussian_viewport_indices(
                &[0., 0., 0., 0.],
                &[1., 1., invalid, 1.],
                &[0],
                1.,
                1.
            )
            .is_err());
        }
        assert!(
            gaussian_viewport_indices(&[0., 0., f32::NAN, 0.], &[1.; 4], &[0], 1., 1.).is_err()
        );
        assert!(gaussian_viewport_indices(&[0.], &[1.], &[], 1., 1.).is_err());
        assert!(gaussian_viewport_indices(&[0., 0.], &[], &[], 1., 1.).is_err());
        assert!(
            gaussian_viewport_indices(&[0.; 4], &[1.; 4], &[0, 0], 1., 1.)
                .unwrap_err()
                .contains("duplicate")
        );
        assert!(
            gaussian_viewport_indices(&[0., 0.], &[1., 1.], &[1], 1., 1.)
                .unwrap_err()
                .contains("out of range")
        );
        assert!(gaussian_viewport_indices(&[0., 0.], &[1., 1.], &[0, 0], 1., 1.).is_err());
        assert!(gaussian_viewport_indices(
            &vec![0.; MAX_SPLATS * 2 + 2],
            &vec![1.; MAX_SPLATS * 2 + 2],
            &[],
            1.,
            1.
        )
        .is_err());
    }

    #[test]
    fn tile_bins_keep_candidate_order_and_conservative_edges() {
        let centers = [
            8., 8., // touches four tiles at (16, 16)
            20., 6., // tile 1
            -1., 8., // reaches the left edge of tile 0
            40., 2., // entirely outside the 35px viewport
        ];
        let extents = [8., 8., 2., 2., 2., 1., 2., 2.];
        let result = gaussian_tile_bins(&centers, &extents, &[2, 0, 3, 1], 35., 18., 16.).unwrap();
        // Six tiles: offsets [0, 2, 4, 4, 5, 6, 6], then row-major IDs.
        assert_eq!(result, [0, 2, 4, 4, 5, 6, 6, 2, 0, 0, 1, 0, 0]);
        assert_eq!(
            gaussian_tile_bins(&[8., 8.], &[0., 1.], &[0], 16., 16., 16.).unwrap(),
            [0, 0]
        );
    }

    #[test]
    fn tile_bins_validate_dimensions_batches_and_reference_budget() {
        for dimensions in [(0., 1., 1.), (1., 0., 1.), (1., 1., 0.), (1001., 1000., 1.)] {
            assert!(
                gaussian_tile_bins(&[], &[], &[], dimensions.0, dimensions.1, dimensions.2)
                    .is_err()
            );
        }
        assert!(gaussian_tile_bins(&[0., 0., f32::NAN, 0.], &[1.; 4], &[0], 1., 1., 1.).is_err());
        assert!(gaussian_tile_bins(&[0., 0.], &[1., -1.], &[0], 1., 1., 1.).is_err());
        assert!(gaussian_tile_bins(&[0., 0.], &[1., 1.], &[0, 0], 1., 1., 1.).is_err());
        assert!(gaussian_tile_bins(&[0., 0.], &[1., 1.], &[1], 1., 1., 1.).is_err());

        let centers = vec![500.; 10];
        let extents = vec![500.; 10];
        assert!(
            gaussian_tile_bins(&centers, &extents, &[0, 1, 2, 3, 4], 1000., 1000., 1.)
                .unwrap_err()
                .contains("4000000")
        );
    }

    #[test]
    fn tile_depth_order_sorts_each_tile_stably_and_reuses_ids_across_tiles() {
        let depths = [2., 5., 5., 9.];
        // Three tiles: [0, 2, 1], [3, 0], then an empty tile.
        let bins = [0, 3, 5, 5, 0, 2, 1, 3, 0];
        assert_eq!(
            gaussian_tile_depth_order(&depths, &bins, 3.).unwrap(),
            [0, 3, 5, 5, 2, 1, 0, 3, 0]
        );
        assert_eq!(
            gaussian_tile_depth_order(&[1., 2.], &[0, 1, 2, 0, 0], 2.).unwrap(),
            [0, 1, 2, 0, 0]
        );
    }

    #[test]
    fn tile_depth_order_rejects_malformed_offsets_and_tile_entries() {
        assert!(gaussian_tile_depth_order(&[1.], &[0], 0.).is_err());
        assert!(gaussian_tile_depth_order(&[1.], &[1, 1], 1.).is_err());
        assert!(gaussian_tile_depth_order(&[1.], &[0, 2], 1.).is_err());
        assert!(gaussian_tile_depth_order(&[1.], &[0, 1, 0], 2.).is_err());
        assert!(gaussian_tile_depth_order(&[1.], &[0, 1, 2], 1.).is_err());
        assert!(gaussian_tile_depth_order(&[1., 2.], &[0, 2, 0, 0], 1.).is_err());
        assert!(gaussian_tile_depth_order(&[f32::NAN], &[0, 0], 1.).is_err());
        assert!(gaussian_tile_depth_order(&[], &[0], 1_000_001.).is_err());
    }

    #[test]
    fn depth_clipping_keeps_boundary_centers_and_candidate_order() {
        let depths = [
            -1.,
            -0.,
            0.,
            0.5,
            1.,
            1_f32.next_up(),
            2.,
            2_f32.next_up(),
            f32::MAX,
        ];
        assert_eq!(
            gaussian_clip_depth_indices(&depths, &[8, 6, 4, 3, 5, 7, 0, 2, 1], 1., 2.).unwrap(),
            [6, 4, 5]
        );
        assert_eq!(
            gaussian_clip_depth_indices(&depths, &[8, 4], 1., f32::INFINITY).unwrap(),
            [8, 4]
        );
        assert_eq!(
            gaussian_clip_depth_indices(&depths, &[4, 5], 1., 1.).unwrap(),
            [4]
        );
        let tiny = f32::from_bits(1);
        assert_eq!(
            gaussian_clip_depth_indices(&[0., tiny], &[0, 1], tiny, tiny).unwrap(),
            [1]
        );
        assert_eq!(gaussian_clip_depth_indices(&[], &[], 1., 2.).unwrap(), []);
        assert_eq!(
            gaussian_clip_depth_indices(&depths, &[0, 1, 2], 1., 2.).unwrap(),
            []
        );
    }

    #[test]
    fn depth_clipping_validates_even_discarded_candidates() {
        for (near, far) in [
            (0., 1.),
            (-0., 1.),
            (-1., 1.),
            (2., 1.),
            (1., f32::NEG_INFINITY),
            (f32::INFINITY, f32::INFINITY),
            (f32::NAN, 1.),
            (1., f32::NAN),
        ] {
            assert!(gaussian_clip_depth_indices(&[], &[], near, far).is_err());
        }
        for depth in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert!(gaussian_clip_depth_indices(&[1., depth], &[0], 1., 2.).is_err());
        }
        assert!(gaussian_clip_depth_indices(&[-1., 1.], &[0, 0], 1., 2.)
            .unwrap_err()
            .contains("duplicate"));
        assert!(gaussian_clip_depth_indices(&[1.], &[1], 1., 2.)
            .unwrap_err()
            .contains("out of range"));
        assert!(gaussian_clip_depth_indices(&[1.], &[0, 0], 1., 2.).is_err());
        assert!(gaussian_clip_depth_indices(&vec![1.; MAX_SPLATS + 1], &[], 1., 2.).is_err());
    }

    #[test]
    fn depth_support_clipping_keeps_crossing_bounds_in_candidate_order() {
        let cutoff = 1. / 255.;
        let centers = [
            0., 0., 0.8, // reaches the near plane through z support
            0., 0., 4.4, // reaches the far plane through z support
            0., 0., 1., // exact near boundary, zero support at cutoff
            0., 0., 0.9, // zero support stays before the near plane
            0., 0., 2., // opacity below cutoff has no retained support
        ];
        let covariances = [
            0.01, 0., 0., 0.01, 0., 0.04, 0.01, 0., 0., 0.01, 0., 0.09, 0.01, 0., 0., 0.01, 0.,
            0.04, 0.01, 0., 0., 0.01, 0., 0.04, 0.01, 0., 0., 0.01, 0., 0.04,
        ];
        let opacities = [1., 1., cutoff, cutoff, cutoff * 0.5];
        let candidates = [4, 1, 3, 0, 2];
        assert_eq!(
            gaussian_clip_depth_support_indices(
                &centers,
                &covariances,
                &opacities,
                &candidates,
                cutoff,
                1.,
                4.,
            )
            .unwrap(),
            [1, 0, 2]
        );
        assert_eq!(
            gaussian_clip_depth_indices(&[0.8, 4.4, 1., 0.9, 2.], &[1, 3, 0, 2], 1., 4.).unwrap(),
            [2]
        );
        assert_eq!(
            gaussian_clip_depth_support_indices(&[], &[], &[], &[], cutoff, 1., 4.).unwrap(),
            []
        );
    }

    #[test]
    fn depth_support_clipping_discards_nonpositive_depths() {
        let depths = [-2., 0., -0., 0.5, 2.];
        let centers: Vec<f32> = depths.iter().flat_map(|&z| [0., 0., z]).collect();
        let mut covariances = [1., 0., 0., 1., 0., 100.].repeat(depths.len());
        let opacities = [1.; 5];
        let selected = gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[4, 2, 0, 3, 1],
            0.01,
            1.,
            4.,
        )
        .unwrap();
        assert_eq!(selected, [4, 3]);
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[0, 1, 2],
            0.01,
            1.,
            4.,
        )
        .unwrap()
        .is_empty());
        // Behind-camera data still participates in complete-batch validation.
        covariances[5] = -1.;
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[4],
            0.01,
            1.,
            4.,
        )
        .is_err());
    }

    #[test]
    fn depth_support_clipping_validates_complete_batches() {
        let centers = [0., 0., 2., 0., 0., 2.];
        let covariances = [1., 0., 0., 1., 0., 1., 1., 0., 0., 1., 0., 1.];
        let opacities = [1., 1.];
        for cutoff in [0., -1., 2., f32::NAN, f32::INFINITY] {
            assert!(gaussian_clip_depth_support_indices(
                &centers,
                &covariances,
                &opacities,
                &[],
                cutoff,
                1.,
                4.
            )
            .is_err());
        }
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &[1., 0., 0., 1., 0., 1., 1., 0., 0., 1., 0., 0.],
            &opacities,
            &[0],
            0.01,
            1.,
            4.
        )
        .is_err());
        assert!(gaussian_clip_depth_support_indices(
            &[0., 0., 2., 0., 0., f32::NAN],
            &covariances,
            &opacities,
            &[0],
            0.01,
            1.,
            4.
        )
        .is_err());
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &[1., f32::NAN],
            &[0],
            0.01,
            1.,
            4.
        )
        .is_err());
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[0, 0],
            0.01,
            1.,
            4.
        )
        .is_err());
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[2],
            0.01,
            1.,
            4.
        )
        .is_err());
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[],
            0.01,
            0.,
            4.
        )
        .is_err());
        assert!(gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &[],
            0.01,
            1.,
            f32::NAN
        )
        .is_err());
    }

    #[test]
    fn depth_order_is_back_to_front_and_stable_for_ties() {
        assert_eq!(
            gaussian_depth_order(&[1., 3., 2., 3., 0.], &[0, 3, 2, 1, 4]).unwrap(),
            [3, 1, 2, 0, 4]
        );
        assert_eq!(
            gaussian_depth_order(&[0., -0., 0.], &[2, 1, 0]).unwrap(),
            [2, 1, 0]
        );
        assert_eq!(
            gaussian_depth_order(&[10., 1., 2., 100.], &[2, 1]).unwrap(),
            [2, 1]
        );
        assert_eq!(gaussian_depth_order(&[], &[]).unwrap(), []);
        assert_eq!(gaussian_depth_order(&[1., 2.], &[1]).unwrap(), [1]);
    }

    #[test]
    fn depth_order_preserves_adjacent_floats_and_signed_extremes() {
        let depths = [
            -f32::MAX,
            -1.,
            -f32::from_bits(1),
            -0.,
            0.,
            f32::from_bits(1),
            1_f32.next_down(),
            1.,
            1_f32.next_up(),
            f32::MAX,
        ];
        let candidates: Vec<u32> = (0..depths.len() as u32).collect();
        assert_eq!(
            gaussian_depth_order(&depths, &candidates).unwrap(),
            [9, 8, 7, 6, 5, 3, 4, 2, 1, 0]
        );
    }

    #[test]
    fn radix_order_matches_stable_comparison_sort() {
        let mut state = 12345_u32;
        let depths: Vec<f32> = (0..4097)
            .map(|i| {
                state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                if i % 5 == 0 {
                    1.
                } else {
                    f32::from_bits((state & 0x807f_ffff) | (((state >> 23) % 255) << 23))
                }
            })
            .collect();
        let indices: Vec<u32> = (0..depths.len() as u32).rev().collect();
        let mut expected = indices.clone();
        expected.sort_by(|&a, &b| depths[b as usize].partial_cmp(&depths[a as usize]).unwrap());
        assert_eq!(gaussian_depth_order(&depths, &indices).unwrap(), expected);
    }

    #[test]
    fn invalid_depth_batches_are_rejected_without_mutation() {
        let depths = [1., 2., 3.];
        let indices = [2, 0, 2];
        assert!(gaussian_depth_order(&depths, &indices)
            .unwrap_err()
            .contains("duplicate"));
        assert_eq!(indices, [2, 0, 2]);
        assert_eq!(depths, [1., 2., 3.]);
        assert!(gaussian_depth_order(&depths, &[3])
            .unwrap_err()
            .contains("out of range"));
        for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert!(gaussian_depth_order(&[1., invalid], &[0]).is_err());
        }
        assert!(gaussian_depth_order(&[1.], &[0, 0]).is_err());
        assert!(gaussian_depth_order(&vec![0.; MAX_SPLATS + 1], &[]).is_err());
    }

    #[test]
    fn half_extent_packing_rounds_pairs_and_keeps_zero_support_compact() {
        let packed = gaussian_pack_half_extents(&[0., 0.5, 1., 2., 65504., 0.]).unwrap();
        assert_eq!(packed.len(), 3);
        assert_eq!(packed[0] >> 16, 0x3800); // 0.5
        assert_eq!(packed[0] & 0xffff, 0); // zero
        assert_eq!(packed[1] & 0xffff, 0x3c00); // 1
        assert_eq!(packed[1] >> 16, 0x4000); // 2
        assert_eq!(packed[2] & 0xffff, 0x7bff); // max finite binary16
        assert_eq!(packed[2] >> 16, 0);
    }

    #[test]
    fn half_extent_packing_never_shrinks_positive_support() {
        let packed = gaussian_pack_half_extents(&[
            2049.,
            2_f32.powi(-25),
            -0.,
            f32::from_bits(1),
            2_f32.powi(-14).next_down(),
            65504_f32.next_down(),
        ])
        .unwrap();
        assert_eq!(packed, [0x0001_6801, 0x0001_0000, 0x7bff_0400]);
    }

    #[test]
    fn half_extent_packing_rejects_invalid_values_and_shapes() {
        for value in [f32::NAN, f32::INFINITY, -1., 65505.] {
            assert!(gaussian_pack_half_extents(&[value, 1.]).is_err());
        }
        assert!(gaussian_pack_half_extents(&[1.]).is_err());
        assert!(gaussian_pack_half_extents(&vec![1.; MAX_SPLATS * 2 + 2]).is_err());
        assert_eq!(gaussian_pack_half_extents(&[]).unwrap(), []);
    }

    #[test]
    fn fused_raster_preparation_matches_stage_pipeline_and_validates_inputs() {
        let centers = [
            0., 0., 0.8, 0.1, 0., 2., 0., 0., 4.5, 10., 0., 2., 0., 0., 2.,
        ];
        let covariances = [
            0.04, 0., 0., 0.04, 0., 0.25, 0.04, 0., 0., 0.04, 0., 0.25, 0.04, 0., 0., 0.04, 0.,
            0.25, 0.04, 0., 0., 0.04, 0., 0.25, 0.04, 0., 0., 0.04, 0., 0.25,
        ];
        let opacities = [0.5, 0.8, 0.7, 0.9, 0.05];
        let colors = [
            0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.9, 0.8, 0.7, 0.2, 0.2, 0.2,
        ];
        let normal = [0.2, 0.1, -1.];
        let cutoff = 0.1;
        let filter_variance = 0.25;
        let (fx, fy, px, py) = (96., 96., 128., 96.);
        let (near, far, width, height, tile_size) = (1., 4., 256., 192., 16.);

        let visible = gaussian_visible_indices(&opacities, cutoff).unwrap();
        let supported = gaussian_clip_depth_support_indices(
            &centers,
            &covariances,
            &opacities,
            &visible,
            cutoff,
            near,
            far,
        )
        .unwrap();
        let cand_centers: Vec<f32> = supported
            .iter()
            .flat_map(|&id| {
                centers[id as usize * 3..id as usize * 3 + 3]
                    .iter()
                    .copied()
            })
            .collect();
        let cand_covs: Vec<f32> = supported
            .iter()
            .flat_map(|&id| {
                covariances[id as usize * 6..id as usize * 6 + 6]
                    .iter()
                    .copied()
            })
            .collect();
        let cand_opacs: Vec<f32> = supported.iter().map(|&id| opacities[id as usize]).collect();
        let projected =
            gaussian_project_covariances(&cand_centers, &cand_covs, fx, fy, px, py).unwrap();
        let screen_centers: Vec<f32> = projected
            .as_chunks::<6>()
            .0
            .iter()
            .flat_map(|item| [item[0], item[1]])
            .collect();
        let depths: Vec<f32> = projected
            .as_chunks::<6>()
            .0
            .iter()
            .map(|item| item[2])
            .collect();
        let screen_covs: Vec<f32> = projected
            .as_chunks::<6>()
            .0
            .iter()
            .flat_map(|item| [item[3], item[4], item[5]])
            .collect();
        let filtered =
            gaussian_filter_screen_covariances(&screen_covs, &cand_opacs, filter_variance).unwrap();
        let filtered_covs: Vec<f32> = filtered
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|item| [item[0], item[1], item[2]])
            .collect();
        let filtered_opacs: Vec<f32> = filtered
            .as_chunks::<4>()
            .0
            .iter()
            .map(|item| item[3])
            .collect();
        let half_extents = gaussian_screen_bounds(&filtered_covs, &filtered_opacs, cutoff).unwrap();
        let local: Vec<u32> = (0..supported.len() as u32).collect();
        let viewport =
            gaussian_viewport_indices(&screen_centers, &half_extents, &local, width, height)
                .unwrap();
        let order = gaussian_depth_order(&depths, &viewport).unwrap();
        let kept_centers: Vec<f32> = order
            .iter()
            .flat_map(|&id| {
                cand_centers[id as usize * 3..id as usize * 3 + 3]
                    .iter()
                    .copied()
            })
            .collect();
        let kept_covs: Vec<f32> = order
            .iter()
            .flat_map(|&id| {
                cand_covs[id as usize * 6..id as usize * 6 + 6]
                    .iter()
                    .copied()
            })
            .collect();
        let expected_clip = gaussian_filtered_halfspace_clip_coefficients(
            &kept_centers,
            &kept_covs,
            fx,
            fy,
            &normal,
            -1.,
            filter_variance,
        )
        .unwrap();
        let expected_ids: Vec<u32> = order.iter().map(|&id| supported[id as usize]).collect();
        let expected_sc: Vec<f32> = order
            .iter()
            .flat_map(|&id| {
                screen_centers[id as usize * 2..id as usize * 2 + 2]
                    .iter()
                    .copied()
            })
            .collect();
        let expected_he: Vec<f32> = order
            .iter()
            .flat_map(|&id| {
                half_extents[id as usize * 2..id as usize * 2 + 2]
                    .iter()
                    .copied()
            })
            .collect();
        let expected_local: Vec<u32> = (0..expected_ids.len() as u32).collect();
        let expected_tiles = gaussian_tile_bins(
            &expected_sc,
            &expected_he,
            &expected_local,
            width,
            height,
            tile_size,
        )
        .unwrap();

        let mut fused = gaussian_prepare_raster(
            &centers,
            &covariances,
            &opacities,
            &colors,
            cutoff,
            fx,
            fy,
            px,
            py,
            near,
            far,
            width,
            height,
            filter_variance,
            true,
            &normal,
            -1.,
            tile_size,
        )
        .unwrap();
        assert_eq!(fused.take_original_ids(), expected_ids);
        assert_eq!(fused.take_screen_centers(), expected_sc);
        assert_eq!(fused.take_half_extents(), expected_he);
        assert_eq!(fused.take_clip_coefficients().unwrap(), expected_clip);
        assert_eq!(fused.take_tiles_packed().unwrap(), expected_tiles);
        assert_eq!(fused.tile_columns(), 16);
        assert_eq!(fused.tile_rows(), 12);

        let mut defaults = gaussian_prepare_raster(
            &centers,
            &covariances,
            &opacities,
            &[],
            cutoff,
            fx,
            fy,
            px,
            py,
            near,
            far,
            width,
            height,
            0.,
            false,
            &[],
            0.,
            0.,
        )
        .unwrap();
        let default_ids = defaults.take_original_ids();
        assert_eq!(defaults.take_colors(), vec![1.; default_ids.len() * 3]);
        assert!(defaults.take_clip_coefficients().is_none());
        assert!(defaults.take_tiles_packed().is_none());

        assert!(gaussian_prepare_raster(
            &centers,
            &covariances,
            &opacities,
            &[],
            0.99,
            fx,
            fy,
            px,
            py,
            near,
            far,
            width,
            height,
            0.,
            true,
            &[0., 0., 0.],
            0.,
            0.,
        )
        .is_err());
        assert!(gaussian_prepare_raster(
            &centers,
            &covariances,
            &[0.5, 0.8, 0.7, 0.9, -0.1],
            &[],
            cutoff,
            fx,
            fy,
            px,
            py,
            near,
            far,
            width,
            height,
            0.,
            false,
            &[],
            0.,
            0.,
        )
        .is_err());
    }

    #[test]
    fn fused_ply_preparation_matches_transform_and_raster_prepare() {
        let centers = [
            0., 0., -0.2, 0.1, 0., 1., 0., 0., 3.5, 10., 0., 1., 0., 0., 1.,
        ];
        let covariances = [
            0.04, 0., 0., 0.04, 0., 0.25, 0.04, 0., 0., 0.04, 0., 0.25, 0.04, 0., 0., 0.04, 0.,
            0.25, 0.04, 0., 0., 0.04, 0., 0.25, 0.04, 0., 0., 0.04, 0., 0.25,
        ];
        let opacities = [0.5, 0.8, 0.7, 0.9, 0.05];
        let world_to_camera = [
            0., 1., 0., 0., -1., 0., 0., 0., 0., 0., 1., 0., 0.25, -0.5, 1., 1.,
        ];
        let normal = [0.2, 0.1, -1.];
        let transformed =
            gaussian_transform_camera_space(&centers, &covariances, &world_to_camera).unwrap();
        let cam_centers: Vec<f32> = transformed
            .as_chunks::<9>()
            .0
            .iter()
            .flat_map(|item| [item[0], item[1], item[2]])
            .collect();
        let cam_covs: Vec<f32> = transformed
            .as_chunks::<9>()
            .0
            .iter()
            .flat_map(|item| &item[3..9])
            .copied()
            .collect();
        let mut expected = gaussian_prepare_raster(
            &cam_centers,
            &cam_covs,
            &opacities,
            &[],
            0.1,
            96.,
            96.,
            128.,
            96.,
            1.,
            5.,
            256.,
            192.,
            0.25,
            true,
            &normal,
            -1.,
            16.,
        )
        .unwrap();
        let mut actual = gaussian_prepare_ply_raster(
            &centers,
            &covariances,
            &opacities,
            &world_to_camera,
            0.1,
            96.,
            96.,
            128.,
            96.,
            1.,
            5.,
            256.,
            192.,
            0.25,
            true,
            &normal,
            -1.,
            16.,
        )
        .unwrap();
        assert_eq!(actual.take_original_ids(), expected.take_original_ids());
        assert_eq!(actual.take_screen_centers(), expected.take_screen_centers());
        assert_eq!(
            actual.take_screen_covariances(),
            expected.take_screen_covariances()
        );
        assert_eq!(actual.take_opacities(), expected.take_opacities());
        assert_eq!(actual.take_depths(), expected.take_depths());
        assert_eq!(actual.take_half_extents(), expected.take_half_extents());
        assert_eq!(
            actual.take_clip_coefficients(),
            expected.take_clip_coefficients()
        );
        assert_eq!(actual.take_tiles_packed(), expected.take_tiles_packed());

        // Invalid culled source covariance must still be rejected.
        let mut bad_covs = covariances;
        bad_covs[24] = 0.;
        assert!(gaussian_prepare_ply_raster(
            &centers,
            &bad_covs,
            &opacities,
            &world_to_camera,
            0.1,
            96.,
            96.,
            128.,
            96.,
            1.,
            5.,
            256.,
            192.,
            0.25,
            false,
            &[],
            0.,
            0.,
        )
        .is_err());
    }

    #[test]
    fn radix_depth_order_handles_every_active_byte_count_and_tile_scratch_reuse() {
        let reference = |depths: &[f32], ids: &[u32]| {
            let mut expected = ids.to_vec();
            expected.sort_by(|&a, &b| {
                let da = depths[a as usize];
                let db = depths[b as usize];
                let fa = if da == 0. { 0. } else { da };
                let fb = if db == 0. { 0. } else { db };
                fb.total_cmp(&fa)
            });
            expected
        };

        // 0 active bytes (ties including +0 / -0) and each individual single active byte (0..4).
        let base_bits: u32 = 0x4020_1008;
        let single_byte_cases: Vec<Vec<f32>> = vec![
            vec![0.0, -0.0, 0.0, -0.0],
            vec![
                f32::from_bits(base_bits | 0x0000_0001),
                f32::from_bits(base_bits | 0x0000_00ff),
                f32::from_bits(base_bits | 0x0000_0001),
                f32::from_bits(base_bits | 0x0000_0040),
            ],
            vec![
                f32::from_bits(base_bits | 0x0000_0100),
                f32::from_bits(base_bits | 0x0000_ff00),
                f32::from_bits(base_bits | 0x0000_0100),
                f32::from_bits(base_bits | 0x0000_4000),
            ],
            vec![
                f32::from_bits(base_bits | 0x0001_0000),
                f32::from_bits(base_bits | 0x007f_0000),
                f32::from_bits(base_bits | 0x0001_0000),
                f32::from_bits(base_bits | 0x0020_0000),
            ],
            vec![-3.0, 3.0, -3.0, 1.0],
        ];
        for depths in &single_byte_cases {
            let ids = [3, 1, 2, 0];
            assert_eq!(
                gaussian_depth_order(depths, &ids).unwrap(),
                reference(depths, &ids)
            );
        }

        // 2, 3, and 4 active bytes in descending tile sizes to exercise scratch shrink/reuse.
        let mut tile_depths = Vec::new();
        // Tile 0 (length 8, 4 active bytes: negative + positive + wide exponents)
        let t0_start = tile_depths.len() as u32;
        tile_depths.extend_from_slice(&[-100.5, 0.001, 42.25, -0.0, 0.0, 42.25, 1e6, -1e-5]);
        let t0_end = tile_depths.len() as u32;
        // Tile 1 (length 6, 3 active bytes: positive camera-range depths sharing top byte)
        let t1_start = tile_depths.len() as u32;
        tile_depths.extend_from_slice(&[2.1, 2.9, 2.5, 2.1, 3.7, 2.5]);
        let t1_end = tile_depths.len() as u32;
        // Tile 2 (length 5, 2 active bytes: bits 0..15 vary only)
        let t2_start = tile_depths.len() as u32;
        tile_depths.extend_from_slice(&[
            f32::from_bits(0x4040_0001),
            f32::from_bits(0x4040_ffff),
            f32::from_bits(0x4040_0201),
            f32::from_bits(0x4040_0001),
            f32::from_bits(0x4040_0105),
        ]);
        let t2_end = tile_depths.len() as u32;
        // Tile 3 (length 4, 1 active byte: single-pass scratch.ids smaller than prior tiles)
        let t3_start = tile_depths.len() as u32;
        tile_depths.extend_from_slice(&[
            f32::from_bits(0x4040_0003),
            f32::from_bits(0x4040_0001),
            f32::from_bits(0x4040_0009),
            f32::from_bits(0x4040_0003),
        ]);
        let t3_end = tile_depths.len() as u32;
        // Tile 4 (length 3, 0 active bytes: ties including signed zeros)
        let t4_start = tile_depths.len() as u32;
        tile_depths.extend_from_slice(&[-0.0, 0.0, -0.0]);
        let t4_end = tile_depths.len() as u32;

        let tiles: Vec<Vec<u32>> = vec![
            (t0_start..t0_end).rev().collect(),
            (t1_start..t1_end).rev().collect(),
            (t2_start..t2_end).rev().collect(),
            (t3_start..t3_end).rev().collect(),
            (t4_start..t4_end).rev().collect(),
        ];
        let mut packed = vec![0_u32];
        for tile in &tiles {
            packed.push(packed.last().unwrap() + tile.len() as u32);
        }
        for tile in &tiles {
            packed.extend_from_slice(tile);
        }
        let sorted = gaussian_tile_depth_order(&tile_depths, &packed, tiles.len() as f64).unwrap();
        let offset_count = tiles.len() + 1;
        for (tile_index, tile) in tiles.iter().enumerate() {
            let start = offset_count + sorted[tile_index] as usize;
            let end = offset_count + sorted[tile_index + 1] as usize;
            assert_eq!(&sorted[start..end], reference(&tile_depths, tile));
        }
    }

    #[test]
    fn sh_colors_reports_nonfinite_coefficients_even_at_zero_basis_and_overflow() {
        // View direction along +Z sets degree-1/2/3 x- and y-dependent basis components to 0;
        // IEEE-754 0.0 * inf = NaN still triggers post-loop diagnosis without branch-per-basis.
        let centers = [0.0, 0.0, 1.0, 0.0, 0.0, 2.0];
        let mut coeffs = vec![0.0_f32; 2 * 48];
        coeffs[48 + 3] = f32::INFINITY;
        let err = gaussian_sh_colors(&centers, &coeffs, 3, &[0.0, 0.0, 0.0]).unwrap_err();
        assert_eq!(err, "Gaussian SH coefficient is non-finite at splat 1");

        coeffs[48 + 3] = f32::NAN;
        let err_nan = gaussian_sh_colors(&centers, &coeffs, 3, &[0.0, 0.0, 0.0]).unwrap_err();
        assert_eq!(err_nan, "Gaussian SH coefficient is non-finite at splat 1");

        coeffs.fill(0.0);
        coeffs[0] = f32::MAX;
        coeffs[6] = -f32::MAX;
        coeffs[18] = f32::MAX;
        let err_overflow = gaussian_sh_colors(&centers, &coeffs, 3, &[0.0, 0.0, 5.0]).unwrap_err();
        assert_eq!(
            err_overflow,
            "Gaussian SH color is outside the finite f32 range"
        );
    }

    #[test]
    fn tile_bins_with_zero_references_returns_zero_offsets_only() {
        let centers = [-10.0, -10.0, 100.0, 100.0];
        let half_extents = [1.0, 1.0, 0.0, 0.0];
        let packed = gaussian_tile_bins(&centers, &half_extents, &[0, 1], 64., 64., 32.).unwrap();
        assert_eq!(packed, vec![0, 0, 0, 0, 0]);
    }

    #[test]
    fn prepared_raster_clip_order_matches_stage_pipeline_with_depth_ties() {
        let centers = [0.2, -0.1, 3.0, -0.3, 0.4, 3.0, 0.0, 0.0, 4.5];
        let covs = [
            0.02, 0.002, 0.0, 0.03, 0.001, 0.025, 0.015, -0.001, 0.002, 0.02, 0.0, 0.03, 0.01, 0.0,
            0.0, 0.01, 0.0, 0.01,
        ];
        let opacities = [0.7, 0.85, 0.6];
        let colors = [0.2, 0.4, 0.6, 0.8, 0.3, 0.1, 0.5, 0.5, 0.9];
        let prepared = gaussian_prepare_raster(
            &centers,
            &covs,
            &opacities,
            &colors,
            0.01,
            200.,
            200.,
            100.,
            100.,
            0.1,
            20.,
            200.,
            200.,
            0.3,
            true,
            &[0.15, -0.25, 1.0],
            -3.2,
            64.,
        )
        .unwrap();
        // Splat 2 (depth 4.5) precedes depth-tied splats 0 then 1 (both depth 3.0).
        assert_eq!(prepared.original_ids, vec![2, 0, 1]);
        let expected_clips = gaussian_filtered_halfspace_clip_coefficients(
            &centers,
            &covs,
            200.,
            200.,
            &[0.15, -0.25, 1.0],
            -3.2,
            0.3,
        )
        .unwrap();
        let reordered_clips: Vec<f32> = [2usize, 0, 1]
            .into_iter()
            .flat_map(|id| expected_clips[id * 3..id * 3 + 3].iter().copied())
            .collect();
        assert_eq!(prepared.clip_coefficients.unwrap(), reordered_clips);
    }

    #[test]
    fn ply_scene_prepare_upload_and_cholesky_match_stage_pipeline_and_reuse_scratch() {
        assert!(GaussianPlyScene::new(
            &[0., 0., 2.],
            &[1., 0., 0., 1., 0., 1.],
            &[0.5],
            &[0.; 3],
            4
        )
        .is_err());
        assert!(GaussianPlyScene::new(
            &[0., f32::NAN, 2.],
            &[1., 0., 0., 1., 0., 1.],
            &[0.5],
            &[0.; 3],
            0
        )
        .is_err());
        assert!(GaussianPlyScene::new(
            &[0., 0., 2.],
            &[-1., 0., 0., 1., 0., 1.],
            &[0.5],
            &[0.; 3],
            0
        )
        .is_err());

        for sh_degree in [0_u32, 3_u32] {
            let splat_count = 6usize;
            let sh_stride = (sh_degree as usize + 1).pow(2) * 3;
            let centers = [
                0.1, -0.1, 3.0, // visible, mid depth
                -0.2, 0.2, 4.5, // visible, deepest
                0.0, 0.0, 2.5, // culled by opacity
                0.0, 0.0, -1.0, // behind camera
                100.0, 0.0, 3.0, // outside viewport
                0.05, 0.15, 3.0, // depth-tied with splat 0
            ];
            let covs = [
                0.02, 0.002, 0.0, 0.03, 0.001, 0.025, 0.015, -0.001, 0.002, 0.02, 0.0, 0.03, 0.01,
                0.0, 0.0, 0.01, 0.0, 0.01, 0.01, 0.0, 0.0, 0.01, 0.0, 0.01, 0.01, 0.0, 0.0, 0.01,
                0.0, 0.01, 0.018, 0.003, -0.001, 0.022, 0.001, 0.019,
            ];
            let opacities = [0.7, 0.85, 0.002, 0.8, 0.9, 0.65];
            let sh: Vec<f32> = (0..splat_count * sh_stride)
                .map(|i| ((i % 13) as f32 - 6.0) * 0.05)
                .collect();

            let mut scene =
                GaussianPlyScene::new(&centers, &covs, &opacities, &sh, sh_degree).unwrap();
            assert_eq!(scene.splat_count(), splat_count);
            assert_eq!(scene.sh_degree(), sh_degree);

            let configs = [
                (
                    IDENTITY,
                    [0.0_f32, 0.0, -1.0],
                    true,
                    &[0.1_f32, -0.2, 1.0][..],
                    -3.2_f32,
                    64.0_f64,
                ),
                (
                    [
                        1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0.1, 0., 0.2, 1.,
                    ],
                    [-0.1, 0.0, -1.2],
                    false,
                    &[][..],
                    0.0,
                    0.0,
                ),
                (
                    IDENTITY,
                    [0.0, 0.0, -1.0],
                    true,
                    &[0.1_f32, -0.2, 1.0][..],
                    -3.2_f32,
                    32.0_f64,
                ),
            ];

            for (world_to_camera, cam_pos, has_clip, clip_normal, clip_offset, tile_size) in configs
            {
                let mut quad = scene
                    .prepare_upload(
                        &world_to_camera,
                        &cam_pos,
                        0.01,
                        200.,
                        200.,
                        100.,
                        100.,
                        0.1,
                        20.,
                        200.,
                        200.,
                        0.3,
                        has_clip,
                        clip_normal,
                        clip_offset,
                        tile_size,
                    )
                    .unwrap();
                let mut chol = scene
                    .prepare_cholesky_upload(
                        &world_to_camera,
                        &cam_pos,
                        0.01,
                        200.,
                        200.,
                        100.,
                        100.,
                        0.1,
                        20.,
                        200.,
                        200.,
                        0.3,
                        has_clip,
                        clip_normal,
                        clip_offset,
                        tile_size,
                    )
                    .unwrap();
                let mut expected = gaussian_prepare_ply_raster(
                    &centers,
                    &covs,
                    &opacities,
                    &world_to_camera,
                    0.01,
                    200.,
                    200.,
                    100.,
                    100.,
                    0.1,
                    20.,
                    200.,
                    200.,
                    0.3,
                    has_clip,
                    clip_normal,
                    clip_offset,
                    tile_size,
                )
                .unwrap();

                let exp_ids = expected.take_original_ids();
                let exp_centers = expected.take_screen_centers();
                let exp_covs = expected.take_screen_covariances();
                let exp_ops = expected.take_opacities();
                let exp_extents = expected.take_half_extents();
                let exp_clips = expected.take_clip_coefficients();
                let exp_tiles = expected.take_tiles_packed();

                let quad_ids = quad.take_original_ids();
                let quad_splat = quad.take_splat_data();
                let quad_tiles = quad.take_tiles_packed();
                let chol_ids = chol.take_original_ids();
                let chol_splat = chol.take_splat_data();
                let chol_tiles = chol.take_tiles_packed();

                assert_eq!(quad_ids, exp_ids);
                assert_eq!(chol_ids, exp_ids);
                assert_eq!(quad.tile_columns(), expected.tile_columns());
                assert_eq!(quad.tile_rows(), expected.tile_rows());
                assert_eq!(quad_tiles, exp_tiles);
                assert_eq!(chol_tiles, exp_tiles);

                let ret_centers: Vec<f32> = exp_ids
                    .iter()
                    .flat_map(|&id| {
                        centers[id as usize * 3..id as usize * 3 + 3]
                            .iter()
                            .copied()
                    })
                    .collect();
                let ret_sh: Vec<f32> = exp_ids
                    .iter()
                    .flat_map(|&id| {
                        sh[id as usize * sh_stride..id as usize * sh_stride + sh_stride]
                            .iter()
                            .copied()
                    })
                    .collect();
                let exp_colors =
                    gaussian_sh_colors(&ret_centers, &ret_sh, sh_degree, &cam_pos).unwrap();

                for (i, qrec) in quad_splat.as_chunks::<15>().0.iter().enumerate() {
                    let conic = conic_from_cov_2d(
                        &[exp_covs[i * 3], exp_covs[i * 3 + 1], exp_covs[i * 3 + 2]],
                        i,
                    )
                    .unwrap();
                    assert_eq!(qrec[0], exp_centers[i * 2]);
                    assert_eq!(qrec[1], exp_centers[i * 2 + 1]);
                    assert_eq!(qrec[2], exp_extents[i * 2]);
                    assert_eq!(qrec[3], exp_extents[i * 2 + 1]);
                    assert_eq!(qrec[4..7], conic);
                    assert_eq!(qrec[7], exp_ops[i]);
                    if let Some(clips) = &exp_clips {
                        assert_eq!(qrec[8..11], clips[i * 3..i * 3 + 3]);
                        assert_eq!(qrec[11], 1.0);
                    } else {
                        assert_eq!(qrec[8..12], [0., 0., 0., 0.]);
                    }
                    assert_eq!(qrec[12..15], exp_colors[i * 3..i * 3 + 3]);

                    let crec = &chol_splat[i * 15..i * 15 + 15];
                    assert_eq!(crec[..4], qrec[..4]);
                    assert_eq!(crec[4..7], cholesky_from_conic(conic));
                    assert_eq!(crec[7..15], qrec[7..15]);
                }
            }

            if sh_degree > 0 {
                let err = scene
                    .prepare_upload(
                        &IDENTITY,
                        &[centers[0], centers[1], centers[2]],
                        0.01,
                        200.,
                        200.,
                        100.,
                        100.,
                        0.1,
                        20.,
                        200.,
                        200.,
                        0.3,
                        false,
                        &[],
                        0.0,
                        0.0,
                    )
                    .err()
                    .unwrap();
                assert!(err.contains("Gaussian SH camera position coincides with splat"));
            }
        }
    }
}
