import { gaussian_prepare_raster, type GaussianPreparedRaster } from '../../pkg/three_wasm_rust.js';
import { copyGaussianRasterTiles } from './gaussianTiles.ts';

export interface GaussianRasterCamera {
  focalX: number;
  focalY: number;
  principalX: number;
  principalY: number;
  near: number;
  far: number;
  width: number;
  height: number;
}

export interface GaussianClipPlane {
  normal: Float32Array;
  offset: number;
}

export interface GaussianRasterPreparationOptions {
  centers: Float32Array;
  covariances: Float32Array;
  opacities: Float32Array;
  /** Optional non-negative linear RGB triples aligned with `centers`. Defaults to white. */
  colors?: Float32Array;
  cutoff: number;
  camera: GaussianRasterCamera;
  filterVariance?: number;
  clipPlane?: GaussianClipPlane;
  tileSize?: number;
}

export interface GaussianRasterTiles {
  tileSize: number;
  columns: number;
  rows: number;
  /** Offset table followed by local IDs, unique within each tile but reusable across tiles. */
  packed: Uint32Array;
}

export interface PreparedGaussianRaster {
  /** Original source IDs, ordered from far to near. */
  originalIds: Uint32Array;
  screenCenters: Float32Array;
  screenCovariances: Float32Array;
  opacities: Float32Array;
  /** Non-negative linear RGB triples aligned with `originalIds`. */
  colors: Float32Array;
  depths: Float32Array;
  halfExtents: Float32Array;
  /** Optional `[kx, ky, h]` clip coefficients aligned with `originalIds`. */
  clipCoefficients?: Float32Array;
  tiles?: GaussianRasterTiles;
}

/** Number of f32 values in one GPU-ready Gaussian vertex record. */
export const GAUSSIAN_RASTER_UPLOAD_STRIDE = 15;

export interface PackedGaussianRasterUpload {
  /**
   * Per-Gaussian f32 records:
   * `[centerX, centerY, halfWidth, halfHeight, conicXX, conicXY, conicYY,
   *   opacity, clipX, clipY, clipH, clipEnabled, red, green, blue]`.
   */
  splatData: Float32Array;
  /** Source IDs aligned with `splatData` records. */
  originalIds: Uint32Array;
  /** Independent tile data whose references index `splatData` records. */
  tiles?: GaussianRasterTiles;
}

const EMPTY_F32 = new Float32Array(0);

function checkInputShape({ centers, covariances, opacities, colors }: GaussianRasterPreparationOptions): void {
  if (centers.length % 3 !== 0 || covariances.length !== centers.length * 2 || opacities.length !== centers.length / 3) {
    throw new Error('Gaussian centers, covariances and opacities must have matching xyz, six-value and scalar lengths');
  }
  if (colors && colors.length !== centers.length) throw new Error('Gaussian colors must use one RGB triple per center');
}

export function checkGaussianTileSize(tileSize: number | undefined, camera: GaussianRasterCamera): void {
  if (tileSize === undefined) return;
  if (!Number.isSafeInteger(tileSize) || tileSize <= 0) throw new Error('Gaussian tile size must be a positive safe integer');
  if (!Number.isSafeInteger(camera.width) || !Number.isSafeInteger(camera.height) || camera.width <= 0 || camera.height <= 0) {
    throw new Error('Gaussian tiled preparation requires positive integer viewport dimensions');
  }
}

export function takePreparedGaussianRaster(
  view: GaussianPreparedRaster,
  hasClipPlane: boolean,
  tileSize: number | undefined,
): PreparedGaussianRaster {
  try {
    const clipCoefficients = hasClipPlane ? view.take_clip_coefficients() : undefined;
    const packed = tileSize !== undefined ? view.take_tiles_packed() : undefined;
    return {
      originalIds: view.take_original_ids(),
      screenCenters: view.take_screen_centers(),
      screenCovariances: view.take_screen_covariances(),
      opacities: view.take_opacities(),
      colors: view.take_colors(),
      depths: view.take_depths(),
      halfExtents: view.take_half_extents(),
      ...(clipCoefficients && { clipCoefficients }),
      ...(packed && tileSize !== undefined && {
        tiles: {
          tileSize,
          columns: view.tile_columns(),
          rows: view.tile_rows(),
          packed,
        },
      }),
    };
  } finally {
    view.free();
  }
}

/**
 * Prepare one camera view for a Gaussian raster pass without allocating GPU resources.
 *
 * The returned arrays use one compact local order. `originalIds` maps that order back
 * to source attributes, and tile references index the compact arrays rather than the
 * source arrays. Call `init()` before this function so the WASM exports are ready.
 */
export function prepareGaussianRaster(options: GaussianRasterPreparationOptions): PreparedGaussianRaster {
  checkInputShape(options);
  checkGaussianTileSize(options.tileSize, options.camera);
  const { centers, covariances, opacities, cutoff, camera, clipPlane } = options;
  const view = gaussian_prepare_raster(
    centers,
    covariances,
    opacities,
    options.colors ?? EMPTY_F32,
    cutoff,
    camera.focalX,
    camera.focalY,
    camera.principalX,
    camera.principalY,
    camera.near,
    camera.far,
    camera.width,
    camera.height,
    options.filterVariance ?? 0,
    clipPlane !== undefined,
    clipPlane?.normal ?? EMPTY_F32,
    clipPlane?.offset ?? 0,
    options.tileSize ?? 0,
  );
  return takePreparedGaussianRaster(view, clipPlane !== undefined, options.tileSize);
}

/**
 * Convert compact prepared arrays into one interleaved buffer for a Gaussian draw pass.
 *
 * The inverse screen covariance is computed from the f32 covariance returned by
 * preparation and must remain positive definite after f32 rounding. Every output is copied
 * so later source edits cannot change an upload already queued for WebGL.
 */
export function packGaussianRasterUpload(prepared: PreparedGaussianRaster): PackedGaussianRasterUpload {
  const {
    originalIds,
    screenCenters,
    screenCovariances,
    opacities,
    colors,
    depths,
    halfExtents,
    clipCoefficients,
    tiles,
  } = prepared;
  const count = originalIds.length;
  if (screenCenters.length !== count * 2 || screenCovariances.length !== count * 3
    || opacities.length !== count || colors.length !== count * 3
    || depths.length !== count || halfExtents.length !== count * 2) {
    throw new Error('Prepared Gaussian arrays have inconsistent lengths');
  }
  if (clipCoefficients && clipCoefficients.length !== count * 3) throw new Error('Prepared Gaussian clip coefficients have inconsistent length');
  const result = new Float32Array(count * GAUSSIAN_RASTER_UPLOAD_STRIDE);
  let maxId = 0;
  let useBitset = count > 0 && originalIds instanceof Uint32Array;
  if (useBitset) {
    for (let index = 0; index < count; index++) {
      const id = originalIds[index];
      if (id > maxId) {
        maxId = id;
        if (maxId > 1_048_576) {
          useBitset = false;
          break;
        }
      }
    }
  }
  const seenBits = useBitset ? new Uint32Array((maxId >>> 5) + 1) : null;
  const seenSet = !useBitset && count > 0 ? new Set<number>() : null;
  const hasClip = clipCoefficients !== undefined;
  for (let index = 0; index < count; index++) {
    const id = originalIds[index];
    if (seenBits) {
      const word = id >>> 5;
      const mask = 1 << (id & 31);
      if ((seenBits[word] & mask) !== 0) throw new Error('Prepared Gaussian original IDs must be unique');
      seenBits[word] |= mask;
    } else if (seenSet) {
      if (seenSet.has(id)) throw new Error('Prepared Gaussian original IDs must be unique');
      seenSet.add(id);
    }
    const centerOffset = index * 2, covarianceOffset = index * 3, record = index * GAUSSIAN_RASTER_UPLOAD_STRIDE;
    const centerX = screenCenters[centerOffset], centerY = screenCenters[centerOffset + 1];
    const halfWidth = halfExtents[centerOffset], halfHeight = halfExtents[centerOffset + 1];
    const xx = screenCovariances[covarianceOffset], xy = screenCovariances[covarianceOffset + 1], yy = screenCovariances[covarianceOffset + 2];
    const opacity = opacities[index], depth = depths[index];
    if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) throw new Error(`Gaussian screen center must be finite at index ${index}`);
    if (!Number.isFinite(halfWidth) || !Number.isFinite(halfHeight)) throw new Error(`Gaussian half extent must be finite at index ${index}`);
    if (!Number.isFinite(opacity)) throw new Error(`Gaussian opacity must be finite at index ${index}`);
    if (!Number.isFinite(depth)) throw new Error(`Gaussian depth must be finite at index ${index}`);
    if (halfWidth < 0 || halfHeight < 0 || opacity < 0 || opacity > 1) throw new Error(`Invalid prepared Gaussian extent or opacity at index ${index}`);
    const determinant = xx * yy - xy * xy;
    if (!Number.isFinite(determinant) || xx <= 0 || yy <= 0 || determinant <= 0) {
      throw new Error(`Prepared Gaussian covariance is not positive definite at index ${index}`);
    }
    const rawConicXX = yy / determinant;
    const rawConicXY = -xy / determinant;
    const rawConicYY = xx / determinant;
    if (!Number.isFinite(rawConicXX) || !Number.isFinite(rawConicXY) || !Number.isFinite(rawConicYY)) {
      throw new Error(`Gaussian conic must be finite at index ${index}`);
    }
    result[record] = centerX;
    result[record + 1] = centerY;
    result[record + 2] = halfWidth;
    result[record + 3] = halfHeight;
    result[record + 4] = rawConicXX;
    result[record + 5] = rawConicXY;
    result[record + 6] = rawConicYY;
    const conicXX = result[record + 4], conicXY = result[record + 5], conicYY = result[record + 6];
    if (!Number.isFinite(conicXX) || !Number.isFinite(conicXY) || !Number.isFinite(conicYY)) {
      throw new Error(`Gaussian conic exceeds f32 range at index ${index}`);
    }
    if (conicXX <= 0 || conicYY <= 0 || conicXX * conicYY - conicXY * conicXY <= 0) {
      throw new Error(`Gaussian conic is not positive definite after f32 rounding at index ${index}`);
    }
    result[record + 7] = opacity;
    if (hasClip) {
      const clipX = clipCoefficients[covarianceOffset], clipY = clipCoefficients[covarianceOffset + 1], clipH = clipCoefficients[covarianceOffset + 2];
      if (!Number.isFinite(clipX) || !Number.isFinite(clipY) || !Number.isFinite(clipH)) {
        throw new Error(`Gaussian clip coefficient must be finite at index ${index}`);
      }
      result[record + 8] = clipX;
      result[record + 9] = clipY;
      result[record + 10] = clipH;
      result[record + 11] = 1;
    }
    const rawRed = colors[covarianceOffset], rawGreen = colors[covarianceOffset + 1], rawBlue = colors[covarianceOffset + 2];
    if (!Number.isFinite(rawRed) || !Number.isFinite(rawGreen) || !Number.isFinite(rawBlue)) {
      throw new Error(`Gaussian color must be finite at index ${index}`);
    }
    result[record + 12] = rawRed;
    result[record + 13] = rawGreen;
    result[record + 14] = rawBlue;
    const red = result[record + 12], green = result[record + 13], blue = result[record + 14];
    if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)) {
      throw new Error(`Gaussian color exceeds f32 range at index ${index}`);
    }
    if (red < 0 || green < 0 || blue < 0) throw new Error(`Gaussian color must be non-negative at index ${index}`);
  }
  return {
    splatData: result,
    originalIds: originalIds.slice(),
    ...(tiles && { tiles: copyGaussianRasterTiles(tiles, count) }),
  };
}
