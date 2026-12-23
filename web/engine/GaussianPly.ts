import {
  gaussian_compose_three_camera,
  gaussian_covariances_from_log_scales_rotations,
  gaussian_model_camera_position,
  gaussian_prepare_ply_raster,
  gaussian_sh_colors,
  gaussian_transform_camera_space,
} from '../../pkg/three_wasm_rust.js';
import {
  checkGaussianTileSize,
  takePreparedGaussianRaster,
  type GaussianClipPlane,
  type GaussianRasterCamera,
  type PreparedGaussianRaster,
} from './gaussian.ts';

const MAX_HEADER_BYTES = 1 << 20;
const MAX_SPLATS = 1_000_000;
const EMPTY_F32 = new Float32Array(0);
// Keep the WASM covariance working set bounded while retaining one synchronous decode API.
// The chunk is large enough to avoid per-row calls, but caps log-scale/rotation temporaries
// at 65,536 splats instead of scaling with the input model.
export const GAUSSIAN_PLY_COVARIANCE_CHUNK_SIZE = 1 << 16;
const GAUSSIAN_PLY_SH_CHUNK_SIZE = 8192;
const SH_C0 = 0.28209479177387814;

type PlyScalarType = 'char' | 'int8' | 'uchar' | 'uint8' | 'short' | 'int16' | 'ushort' | 'uint16' | 'int' | 'int32' | 'uint' | 'uint32' | 'float' | 'float32' | 'double' | 'float64';

interface PlyProperty {
  name: string;
  type: PlyScalarType;
  offset: number;
}

interface GaussianPlyHeader {
  bodyOffset: number;
  count: number;
  stride: number;
  properties: Map<string, PlyProperty>;
}

export type GaussianShDegree = 0 | 1 | 2 | 3;

/** Camera-independent source attributes decoded from one trained 3D Gaussian PLY file. */
export interface GaussianPlySource {
  /** Model-space centers; transform them to camera space before raster preparation. */
  centers: Float32Array;
  /** Model-space covariance layout `[xx, xy, xz, yy, yz, zz]`; transform it to camera space before raster preparation. */
  covariances: Float32Array;
  /** Activated alpha values in `[0, 1]`. */
  opacities: Float32Array;
  /** Non-negative, view-independent linear RGB reconstructed from degree-zero SH. */
  colors: Float32Array;
  /** Decoded SH degree. Full trained PLY exports use degrees zero through three. */
  shDegree: GaussianShDegree;
  /** Coefficient-major RGB triples per splat: `[r0, g0, b0, r1, g1, b1, ...]`. */
  shCoefficients: Float32Array;
}

/** Gaussian attributes expressed in the positive-z camera convention used by raster preparation. */
export interface GaussianCameraSource {
  centers: Float32Array;
  covariances: Float32Array;
  opacities: Float32Array;
  colors: Float32Array;
}

/** Inputs needed to prepare one trained PLY view from copied Three.js camera state. */
export interface GaussianPlyThreeCameraOptions {
  source: GaussianPlySource;
  /** Model-to-world matrix in Three.js column-major layout. */
  modelToWorld: Float32Array;
  /** Three.js `camera.matrixWorldInverse` in its native negative-z convention. */
  threeWorldToView: Float32Array;
  /** Three.js world-space camera position. */
  threeCameraWorldPosition: Float32Array;
  cutoff: number;
  camera: GaussianRasterCamera;
  filterVariance?: number;
  clipPlane?: GaussianClipPlane;
  tileSize?: number;
}

const scalarSizes: Readonly<Record<PlyScalarType, number>> = {
  char: 1, int8: 1, uchar: 1, uint8: 1,
  short: 2, int16: 2, ushort: 2, uint16: 2,
  int: 4, int32: 4, uint: 4, uint32: 4,
  float: 4, float32: 4, double: 8, float64: 8,
};

function asciiLine(bytes: Uint8Array, start: number, end: number): string {
  if (end > start && bytes[end - 1] === 13) end--;
  let line = '';
  for (let index = start; index < end; index++) {
    const value = bytes[index];
    if (value < 32 || value > 126) throw new Error('Gaussian PLY header must be ASCII');
    line += String.fromCharCode(value);
  }
  return line;
}

function parseCount(value: string, label: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`Gaussian PLY ${label} must be a non-negative integer`);
  const count = Number(value);
  if (!Number.isSafeInteger(count)) throw new Error(`Gaussian PLY ${label} exceeds the safe integer range`);
  return count;
}

function propertyType(value: string): PlyScalarType {
  if (!(value in scalarSizes)) throw new Error(`Gaussian PLY scalar type is unsupported: ${value}`);
  return value as PlyScalarType;
}

function parseHeader(buffer: ArrayBuffer): GaussianPlyHeader {
  const bytes = new Uint8Array(buffer);
  const properties = new Map<string, PlyProperty>();
  let stride = 0, vertexCount = -1, vertexActive = false, vertexSeen = false, formatSeen = false, elementSeen = false, lineStart = 0, lineNumber = 0;
  const limit = Math.min(bytes.length, MAX_HEADER_BYTES);
  for (let index = 0; index < limit; index++) {
    if (bytes[index] !== 10) continue;
    const line = asciiLine(bytes, lineStart, index);
    lineStart = index + 1;
    if (lineNumber++ === 0) {
      if (line !== 'ply') throw new Error('Gaussian PLY header must start with ply');
      continue;
    }
    if (line === 'end_header') {
      if (!formatSeen || !vertexSeen) throw new Error('Gaussian PLY header must declare binary format and a vertex element');
      return { bodyOffset: lineStart, count: vertexCount, stride, properties };
    }
    if (line === '' || line === 'comment' || line === 'obj_info' || line.startsWith('comment ') || line.startsWith('obj_info ')) continue;
    const tokens = line.split(/ +/);
    if (tokens[0] === 'format') {
      if (formatSeen || tokens.length !== 3 || tokens[1] !== 'binary_little_endian' || tokens[2] !== '1.0') {
        throw new Error('Gaussian PLY must use binary_little_endian 1.0 format');
      }
      formatSeen = true;
      continue;
    }
    if (tokens[0] === 'element') {
      if (tokens.length !== 3) throw new Error('Gaussian PLY element declaration is malformed');
      const count = parseCount(tokens[2], `element count for ${tokens[1]}`);
      elementSeen = true;
      if (tokens[1] === 'vertex') {
        if (vertexSeen || vertexCount !== -1) throw new Error('Gaussian PLY must declare exactly one first vertex element');
        if (count > MAX_SPLATS) throw new Error('Gaussian PLY contains more than 1000000 vertices');
        vertexCount = count;
        vertexSeen = true;
        vertexActive = true;
      } else {
        if (!vertexSeen) throw new Error('Gaussian PLY vertex element must come before other elements');
        vertexActive = false;
      }
      continue;
    }
    if (tokens[0] === 'property') {
      if (!elementSeen) throw new Error('Gaussian PLY property must follow an element declaration');
      if (!vertexActive) continue;
      if (tokens[1] === 'list') throw new Error('Gaussian PLY vertex list properties are unsupported');
      if (tokens.length !== 3) throw new Error('Gaussian PLY vertex property declaration is malformed');
      const type = propertyType(tokens[1]), name = tokens[2];
      if (properties.has(name)) throw new Error(`Gaussian PLY vertex property is duplicated: ${name}`);
      properties.set(name, { name, type, offset: stride });
      stride += scalarSizes[type];
      continue;
    }
    throw new Error(`Gaussian PLY header directive is unsupported: ${tokens[0]}`);
  }
  throw new Error(bytes.length > MAX_HEADER_BYTES ? 'Gaussian PLY header exceeds 1 MiB' : 'Gaussian PLY header is missing end_header');
}

function requiredFloat(header: GaussianPlyHeader, name: string): PlyProperty {
  const property = header.properties.get(name);
  if (!property) throw new Error(`Gaussian PLY is missing vertex property: ${name}`);
  if (property.type !== 'float' && property.type !== 'float32') {
    throw new Error(`Gaussian PLY vertex property ${name} must use f32`);
  }
  return property;
}

function finiteF32(value: number, label: string, index: number): number {
  if (!Number.isFinite(value)) throw new Error(`Gaussian PLY ${label} must be finite at vertex ${index}`);
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) throw new Error(`Gaussian PLY ${label} exceeds f32 range at vertex ${index}`);
  return rounded;
}

function rethrowWithSplatOffset(error: unknown, offset: number): never {
  // The WASM helper reports the local chunk index. Preserve the previous public
  // error location after splitting the input into bounded working sets.
  const message = error instanceof Error ? error.message : String(error);
  const adjusted = message.replace(/splat (\d+)/g, (_, local: string) => `splat ${offset + Number(local)}`);
  if (error instanceof Error) throw new Error(adjusted, { cause: error });
  throw new Error(adjusted);
}

function sigmoid(value: number): number {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exponent = Math.exp(value);
  return exponent / (1 + exponent);
}

function validateSource({ centers, covariances, opacities, colors, shDegree, shCoefficients }: GaussianPlySource): void {
  if (centers.length % 3 !== 0 || covariances.length !== centers.length * 2
    || opacities.length !== centers.length / 3 || colors.length !== centers.length) {
    throw new Error('Gaussian source attributes have inconsistent lengths');
  }
  if (!Number.isInteger(shDegree) || shDegree < 0 || shDegree > 3
    || shCoefficients.length !== centers.length * (shDegree + 1) ** 2) {
    throw new Error('Gaussian source SH coefficients have inconsistent degree or length');
  }
  let index = 0;
  for (const limit = opacities.length - 3; index < limit; index += 4) {
    const o0 = opacities[index], o1 = opacities[index + 1], o2 = opacities[index + 2], o3 = opacities[index + 3];
    if (!(o0 >= 0 && o0 <= 1) || !(o1 >= 0 && o1 <= 1) || !(o2 >= 0 && o2 <= 1) || !(o3 >= 0 && o3 <= 1)) break;
  }
  for (; index < opacities.length; index++) {
    if (!Number.isFinite(opacities[index]) || opacities[index] < 0 || opacities[index] > 1) {
      throw new Error(`Gaussian source opacity is invalid at index ${index}`);
    }
  }
  index = 0;
  for (const limit = colors.length - 3; index < limit; index += 4) {
    const c0 = colors[index], c1 = colors[index + 1], c2 = colors[index + 2], c3 = colors[index + 3];
    if (!(c0 >= 0 && c0 < Infinity) || !(c1 >= 0 && c1 < Infinity) || !(c2 >= 0 && c2 < Infinity) || !(c3 >= 0 && c3 < Infinity)) break;
  }
  for (; index < colors.length; index++) {
    if (!Number.isFinite(colors[index]) || colors[index] < 0) {
      throw new Error(`Gaussian source color is invalid at component ${index}`);
    }
  }
  index = 0;
  for (const limit = shCoefficients.length - 3; index < limit; index += 4) {
    if (!Number.isFinite(shCoefficients[index]) || !Number.isFinite(shCoefficients[index + 1])
      || !Number.isFinite(shCoefficients[index + 2]) || !Number.isFinite(shCoefficients[index + 3])) break;
  }
  for (; index < shCoefficients.length; index++) {
    if (!Number.isFinite(shCoefficients[index])) {
      throw new Error(`Gaussian source SH coefficient is invalid at component ${index}`);
    }
  }
}

function shProperties(header: GaussianPlyHeader): { degree: GaussianShDegree; rest: PlyProperty[] } {
  const storedCount = Array.from(header.properties.keys()).filter(name => name.startsWith('f_rest_')).length;
  for (let degree = 3; degree >= 1; degree--) {
    const count = 3 * ((degree + 1) ** 2 - 1);
    // A lower-degree prefix of a larger group has the wrong per-channel stride.
    if (storedCount !== count) continue;
    const names = Array.from({ length: count }, (_, index) => `f_rest_${index}`);
    if (names.every(name => header.properties.has(name))) {
      return { degree: degree as GaussianShDegree, rest: names.map(name => requiredFloat(header, name)) };
    }
  }
  return { degree: 0, rest: [] };
}

function throwNonFiniteRequired(view: DataView, record: number, required: readonly PlyProperty[], index: number): never {
  for (let field = 0; field < required.length; field++) {
    const property = required[field];
    finiteF32(view.getFloat32(record + property.offset, true), property.name, index);
  }
  throw new Error(`Gaussian PLY vertex ${index} has non-finite data`);
}

function throwNonFiniteRest(
  view: DataView,
  record: number,
  rest: readonly PlyProperty[],
  coefficientsPerChannel: number,
  basis: number,
  index: number,
): never {
  for (let channel = 0; channel < 3; channel++) {
    const property = rest[channel * coefficientsPerChannel + basis];
    finiteF32(view.getFloat32(record + property.offset, true), property.name, index);
  }
  throw new Error(`Gaussian PLY SH coefficient at vertex ${index} is non-finite`);
}

/**
 * Decode the binary little-endian PLY layout emitted by the original 3D Gaussian Splatting
 * training code. It activates log scales, opacity and quaternion rotation through the WASM
 * covariance helper. Complete `f_rest_0…N` groups for degrees one through three are
 * converted from channel-major file fields to coefficient-major RGB triples;
 * incomplete or unknown groups remain ignored without using a lower-degree prefix.
 * `evaluateGaussianPlyShColors()` evaluates the retained coefficients for a camera position.
 *
 * Call `init()` before this function. The result is model-space source data, not a prepared
 * camera view; callers must transform centers and covariances into camera space first.
 */
export class GaussianPlyDecoder {
  private values = new Float32Array(14);
  private logScales = new Float32Array(0);
  private rotations = new Float32Array(0);

  /** Bytes retained for the next decode; decoded model arrays are not included. */
  get scratchBytes(): number {
    return this.values.byteLength + this.logScales.byteLength + this.rotations.byteLength;
  }

  private ensureScratch(count: number): void {
    if (this.values.length < 14) this.values = new Float32Array(14);
    if (this.logScales.length < count * 3) this.logScales = new Float32Array(count * 3);
    if (this.rotations.length < count * 4) this.rotations = new Float32Array(count * 4);
  }

  decode(buffer: ArrayBuffer): GaussianPlySource {
    const header = parseHeader(buffer);
    const required = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
      .map(name => requiredFloat(header, name));
    const sh = shProperties(header);
    const coefficientsPerChannel = sh.rest.length / 3;
    const requiredBytes = header.bodyOffset + header.count * header.stride;
    if (!Number.isSafeInteger(requiredBytes) || requiredBytes > buffer.byteLength) throw new Error('Gaussian PLY vertex data is truncated');
    const view = new DataView(buffer);
    const centers = new Float32Array(header.count * 3);
    const covariances = new Float32Array(header.count * 6);
    const opacities = new Float32Array(header.count);
    const colors = new Float32Array(header.count * 3);
    const coefficientStride = (sh.degree + 1) ** 2 * 3;
    const shCoefficients = new Float32Array(header.count * coefficientStride);
    const covarianceChunkSize = Math.min(header.count, GAUSSIAN_PLY_COVARIANCE_CHUNK_SIZE);
    this.ensureScratch(covarianceChunkSize);
    const { logScales, rotations } = this;
    const restCount = sh.rest.length;
    const restOffsets = new Int32Array(restCount);
    for (let basis = 0; basis < coefficientsPerChannel; basis++) {
      for (let channel = 0; channel < 3; channel++) {
        restOffsets[basis * 3 + channel] = sh.rest[channel * coefficientsPerChannel + basis].offset;
      }
    }
    const offsetX = required[0].offset, offsetY = required[1].offset, offsetZ = required[2].offset;
    const offsetDc0 = required[3].offset, offsetDc1 = required[4].offset, offsetDc2 = required[5].offset;
    const offsetOpacity = required[6].offset;
    const offsetScale0 = required[7].offset, offsetScale1 = required[8].offset, offsetScale2 = required[9].offset;
    const offsetRot0 = required[10].offset, offsetRot1 = required[11].offset, offsetRot2 = required[12].offset, offsetRot3 = required[13].offset;
    let covarianceChunkStart = 0, covarianceChunkCount = 0;
    for (let index = 0; index < header.count; index++) {
      const record = header.bodyOffset + index * header.stride;
      const x = view.getFloat32(record + offsetX, true);
      const y = view.getFloat32(record + offsetY, true);
      const z = view.getFloat32(record + offsetZ, true);
      const dc0 = view.getFloat32(record + offsetDc0, true);
      const dc1 = view.getFloat32(record + offsetDc1, true);
      const dc2 = view.getFloat32(record + offsetDc2, true);
      const rawOpacity = view.getFloat32(record + offsetOpacity, true);
      const scale0 = view.getFloat32(record + offsetScale0, true);
      const scale1 = view.getFloat32(record + offsetScale1, true);
      const scale2 = view.getFloat32(record + offsetScale2, true);
      const rot0 = view.getFloat32(record + offsetRot0, true);
      const rot1 = view.getFloat32(record + offsetRot1, true);
      const rot2 = view.getFloat32(record + offsetRot2, true);
      const rot3 = view.getFloat32(record + offsetRot3, true);
      if (
        !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
        || !Number.isFinite(dc0) || !Number.isFinite(dc1) || !Number.isFinite(dc2)
        || !Number.isFinite(rawOpacity)
        || !Number.isFinite(scale0) || !Number.isFinite(scale1) || !Number.isFinite(scale2)
        || !Number.isFinite(rot0) || !Number.isFinite(rot1) || !Number.isFinite(rot2) || !Number.isFinite(rot3)
      ) {
        throwNonFiniteRequired(view, record, required, index);
      }
      const vectorOffset = index * 3, coefficientOffset = index * coefficientStride;
      const chunkOffset = covarianceChunkCount * 3, rotationOffset = covarianceChunkCount * 4;
      centers[vectorOffset] = x;
      centers[vectorOffset + 1] = y;
      centers[vectorOffset + 2] = z;
      logScales[chunkOffset] = scale0;
      logScales[chunkOffset + 1] = scale1;
      logScales[chunkOffset + 2] = scale2;
      rotations[rotationOffset] = rot0;
      rotations[rotationOffset + 1] = rot1;
      rotations[rotationOffset + 2] = rot2;
      rotations[rotationOffset + 3] = rot3;
      const activatedOpacity = sigmoid(rawOpacity);
      opacities[index] = activatedOpacity;
      if (!Number.isFinite(opacities[index])) {
        throw new Error(`Gaussian PLY activated opacity exceeds f32 range at vertex ${index}`);
      }
      shCoefficients[coefficientOffset] = dc0;
      shCoefficients[coefficientOffset + 1] = dc1;
      shCoefficients[coefficientOffset + 2] = dc2;
      const red = dc0 * SH_C0 + 0.5;
      const green = dc1 * SH_C0 + 0.5;
      const blue = dc2 * SH_C0 + 0.5;
      colors[vectorOffset] = red > 0 ? red : 0;
      colors[vectorOffset + 1] = green > 0 ? green : 0;
      colors[vectorOffset + 2] = blue > 0 ? blue : 0;
      if (!Number.isFinite(colors[vectorOffset])) {
        throw new Error(`Gaussian PLY degree-zero red exceeds f32 range at vertex ${index}`);
      }
      if (!Number.isFinite(colors[vectorOffset + 1])) {
        throw new Error(`Gaussian PLY degree-zero green exceeds f32 range at vertex ${index}`);
      }
      if (!Number.isFinite(colors[vectorOffset + 2])) {
        throw new Error(`Gaussian PLY degree-zero blue exceeds f32 range at vertex ${index}`);
      }
      if (restCount > 0) {
        let dst = coefficientOffset + 3;
        for (let offset = 0; offset < restCount; offset += 3, dst += 3) {
          const r = view.getFloat32(record + restOffsets[offset], true);
          const g = view.getFloat32(record + restOffsets[offset + 1], true);
          const b = view.getFloat32(record + restOffsets[offset + 2], true);
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
            throwNonFiniteRest(view, record, sh.rest, coefficientsPerChannel, offset / 3, index);
          }
          shCoefficients[dst] = r;
          shCoefficients[dst + 1] = g;
          shCoefficients[dst + 2] = b;
        }
      }
      covarianceChunkCount++;
      if (covarianceChunkCount === covarianceChunkSize || index + 1 === header.count) {
        try {
          const chunk = gaussian_covariances_from_log_scales_rotations(
            logScales.subarray(0, covarianceChunkCount * 3),
            rotations.subarray(0, covarianceChunkCount * 4),
          );
          if (chunk.length !== covarianceChunkCount * 6) throw new Error('Gaussian covariance helper returned an invalid length');
          covariances.set(chunk, covarianceChunkStart * 6);
        } catch (error) {
          rethrowWithSplatOffset(error, covarianceChunkStart);
        }
        covarianceChunkStart += covarianceChunkCount;
        covarianceChunkCount = 0;
      }
    }
    return { centers, covariances, opacities, colors, shDegree: sh.degree, shCoefficients };
  }

  /** Release reusable decode scratch while leaving the decoder usable for later loads. */
  clear(): void {
    this.values = new Float32Array(0);
    this.logScales = new Float32Array(0);
    this.rotations = new Float32Array(0);
  }
}

/** Decode one PLY without retaining a reusable workspace. */
export function parseGaussianSplatPly(buffer: ArrayBuffer): GaussianPlySource {
  return new GaussianPlyDecoder().decode(buffer);
}

/**
 * Evaluate the decoded 0–3 degree SH coefficients for a camera position in model space.
 *
 * The returned non-negative linear RGB may be passed to `prepareGaussianRaster()`. It is
 * independent from the model-to-camera transform, so the position must use `source.centers`'
 * original coordinate system rather than the positive-z camera space.
 */
export function evaluateGaussianPlyShColors(source: GaussianPlySource, modelCameraPosition: Float32Array): Float32Array {
  validateSource(source);
  return gaussian_sh_colors(source.centers, source.shCoefficients, source.shDegree, modelCameraPosition);
}

/**
 * Compose a model matrix and a Three.js `camera.matrixWorldInverse` into the positive-z
 * camera convention used by Gaussian raster preparation. All inputs and the result are
 * column-major. This helper has no Three.js dependency so it can be used with copied matrix
 * elements from any compatible caller.
 */
export function composeThreeModelToPositiveZCamera(modelToWorld: Float32Array, threeWorldToView: Float32Array): Float32Array {
  return gaussian_compose_three_camera(modelToWorld, threeWorldToView);
}

/**
 * Convert a Three.js-compatible world-space camera position into PLY model space.
 *
 * Pass the returned position to `evaluateGaussianPlyShColors()` before transforming the
 * source to camera space. Inputs are copied matrix elements and position values, so this
 * helper does not import or retain Three.js objects.
 */
export function modelCameraPositionFromThreeWorld(modelToWorld: Float32Array, threeCameraWorldPosition: Float32Array): Float32Array {
  return gaussian_model_camera_position(modelToWorld, threeCameraWorldPosition);
}

/**
 * Transform a decoded model-space PLY source into the positive-z camera convention used by
 * `prepareGaussianRaster()`. `worldToCamera` is column-major and must be affine; its linear
 * part transforms covariance as `R × Σ × Rᵀ`. Use `composeThreeModelToPositiveZCamera()` for
 * a standard Three.js negative-z view matrix.
 */
export function transformGaussianPlyToCameraSpace(source: GaussianPlySource, worldToCamera: Float32Array): GaussianCameraSource {
  return { ...transformGaussianPlyGeometry(source, worldToCamera),
    opacities: source.opacities.slice(), colors: source.colors.slice() };
}

function transformGaussianPlyGeometry(source: GaussianPlySource, worldToCamera: Float32Array): Pick<GaussianCameraSource, 'centers' | 'covariances'> {
  validateSource(source);
  const packed = gaussian_transform_camera_space(source.centers, source.covariances, worldToCamera);
  const count = source.centers.length / 3;
  if (packed.length !== count * 9) throw new Error('Gaussian camera-space transform returned an invalid record count');
  const centers = new Float32Array(count * 3), covariances = new Float32Array(count * 6);
  for (let index = 0; index < count; index++) {
    const sourceOffset = index * 9;
    for (let component = 0; component < 3; component++) centers[index * 3 + component] = packed[sourceOffset + component];
    for (let component = 0; component < 6; component++) covariances[index * 6 + component] = packed[sourceOffset + 3 + component];
  }
  return { centers, covariances };
}

function gatherRetainedShChunk(
  source: GaussianPlySource,
  ids: Uint32Array,
  start: number,
  chunkLength: number,
  stride: number,
  centers: Float32Array,
  coefficients: Float32Array,
  source64: Float64Array | null,
): void {
  const sourceCenters = source.centers, sourceSh = source.shCoefficients;
  if (source64 && stride === 48) {
    const dst64 = new Float64Array(coefficients.buffer, coefficients.byteOffset, coefficients.length >>> 1);
    for (let index = 0; index < chunkLength; index++) {
      const id = ids[start + index];
      const dstCenter = index * 3, srcCenter = id * 3;
      centers[dstCenter] = sourceCenters[srcCenter];
      centers[dstCenter + 1] = sourceCenters[srcCenter + 1];
      centers[dstCenter + 2] = sourceCenters[srcCenter + 2];
      const dst = index * 24, src = id * 24;
      dst64[dst] = source64[src]; dst64[dst + 1] = source64[src + 1]; dst64[dst + 2] = source64[src + 2]; dst64[dst + 3] = source64[src + 3];
      dst64[dst + 4] = source64[src + 4]; dst64[dst + 5] = source64[src + 5]; dst64[dst + 6] = source64[src + 6]; dst64[dst + 7] = source64[src + 7];
      dst64[dst + 8] = source64[src + 8]; dst64[dst + 9] = source64[src + 9]; dst64[dst + 10] = source64[src + 10]; dst64[dst + 11] = source64[src + 11];
      dst64[dst + 12] = source64[src + 12]; dst64[dst + 13] = source64[src + 13]; dst64[dst + 14] = source64[src + 14]; dst64[dst + 15] = source64[src + 15];
      dst64[dst + 16] = source64[src + 16]; dst64[dst + 17] = source64[src + 17]; dst64[dst + 18] = source64[src + 18]; dst64[dst + 19] = source64[src + 19];
      dst64[dst + 20] = source64[src + 20]; dst64[dst + 21] = source64[src + 21]; dst64[dst + 22] = source64[src + 22]; dst64[dst + 23] = source64[src + 23];
    }
    return;
  }
  if (source64 && stride === 12) {
    const dst64 = new Float64Array(coefficients.buffer, coefficients.byteOffset, coefficients.length >>> 1);
    for (let index = 0; index < chunkLength; index++) {
      const id = ids[start + index];
      const dstCenter = index * 3, srcCenter = id * 3;
      centers[dstCenter] = sourceCenters[srcCenter];
      centers[dstCenter + 1] = sourceCenters[srcCenter + 1];
      centers[dstCenter + 2] = sourceCenters[srcCenter + 2];
      const dst = index * 6, src = id * 6;
      dst64[dst] = source64[src]; dst64[dst + 1] = source64[src + 1]; dst64[dst + 2] = source64[src + 2];
      dst64[dst + 3] = source64[src + 3]; dst64[dst + 4] = source64[src + 4]; dst64[dst + 5] = source64[src + 5];
    }
    return;
  }
  for (let index = 0; index < chunkLength; index++) {
    const id = ids[start + index];
    const dstCenter = index * 3, srcCenter = id * 3;
    centers[dstCenter] = sourceCenters[srcCenter];
    centers[dstCenter + 1] = sourceCenters[srcCenter + 1];
    centers[dstCenter + 2] = sourceCenters[srcCenter + 2];
    let dst = index * stride, src = id * stride;
    const end = dst + stride;
    for (; dst < end; dst += 3, src += 3) {
      coefficients[dst] = sourceSh[src];
      coefficients[dst + 1] = sourceSh[src + 1];
      coefficients[dst + 2] = sourceSh[src + 2];
    }
  }
}

/**
 * Prepare one trained PLY view from copied Three.js model and camera state.
 *
 * Only retained splats have SH evaluated, using the camera position in model space.
 * Centers and covariances use the matching positive-z camera transform. The returned compact
 * raster view is independent from the source and all input matrix/position arrays.
 */
export function prepareGaussianPlyForThreeCamera({
  source,
  modelToWorld,
  threeWorldToView,
  threeCameraWorldPosition,
  cutoff,
  camera,
  filterVariance,
  clipPlane,
  tileSize,
}: GaussianPlyThreeCameraOptions): PreparedGaussianRaster {
  const modelCameraPosition = modelCameraPositionFromThreeWorld(modelToWorld, threeCameraWorldPosition);
  const worldToCamera = composeThreeModelToPositiveZCamera(modelToWorld, threeWorldToView);
  validateSource(source);
  checkGaussianTileSize(tileSize, camera);
  const view = gaussian_prepare_ply_raster(
    source.centers,
    source.covariances,
    source.opacities,
    worldToCamera,
    cutoff,
    camera.focalX,
    camera.focalY,
    camera.principalX,
    camera.principalY,
    camera.near,
    camera.far,
    camera.width,
    camera.height,
    filterVariance ?? 0,
    clipPlane !== undefined,
    clipPlane?.normal ?? EMPTY_F32,
    clipPlane?.offset ?? 0,
    tileSize ?? 0,
  );
  const prepared = takePreparedGaussianRaster(view, clipPlane !== undefined, tileSize);
  // Geometry culling precedes direction normalization: a culled center may coincide with the camera.
  const count = prepared.originalIds.length;
  const ids = prepared.originalIds;
  if (source.shDegree === 0) {
    const colors = new Float32Array(count * 3);
    const shCoefficients = source.shCoefficients;
    for (let index = 0; index < count; index++) {
      const src = ids[index] * 3, dst = index * 3;
      const red = shCoefficients[src] * SH_C0 + 0.5;
      const green = shCoefficients[src + 1] * SH_C0 + 0.5;
      const blue = shCoefficients[src + 2] * SH_C0 + 0.5;
      colors[dst] = red > 0 ? red : 0;
      colors[dst + 1] = green > 0 ? green : 0;
      colors[dst + 2] = blue > 0 ? blue : 0;
      if (!Number.isFinite(colors[dst]) || !Number.isFinite(colors[dst + 1]) || !Number.isFinite(colors[dst + 2])) {
        throw new Error('Gaussian SH color is outside the finite f32 range');
      }
    }
    prepared.colors = colors;
    return prepared;
  }
  const stride = 3 * (source.shDegree + 1) ** 2;
  const chunkLimit = Math.min(count, GAUSSIAN_PLY_SH_CHUNK_SIZE);
  const chunkCenters = new Float32Array(chunkLimit * 3);
  const chunkCoefficients = new Float32Array(chunkLimit * stride);
  const source64 = (stride & 1) === 0 && (source.shCoefficients.byteOffset & 7) === 0
    ? new Float64Array(source.shCoefficients.buffer, source.shCoefficients.byteOffset, source.shCoefficients.length >>> 1)
    : null;
  if (count <= chunkLimit) {
    gatherRetainedShChunk(source, ids, 0, count, stride, chunkCenters, chunkCoefficients, source64);
    prepared.colors = gaussian_sh_colors(chunkCenters, chunkCoefficients, source.shDegree, modelCameraPosition);
    return prepared;
  }
  const colors = new Float32Array(count * 3);
  for (let start = 0; start < count; start += chunkLimit) {
    const chunkLength = Math.min(chunkLimit, count - start);
    const centers = chunkLength === chunkLimit ? chunkCenters : new Float32Array(chunkLength * 3);
    const coefficients = chunkLength === chunkLimit ? chunkCoefficients : new Float32Array(chunkLength * stride);
    gatherRetainedShChunk(source, ids, start, chunkLength, stride, centers, coefficients, source64);
    try {
      colors.set(gaussian_sh_colors(centers, coefficients, source.shDegree, modelCameraPosition), start * 3);
    } catch (error) {
      rethrowWithSplatOffset(error, start);
    }
  }
  prepared.colors = colors;
  return prepared;
}
