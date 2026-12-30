import { GAUSSIAN_RASTER_UPLOAD_STRIDE } from './gaussian.ts';
import { GaussianUploadBuffers } from './GaussianUploadBuffers.ts';
import type { PackedGaussianRasterUpload } from './gaussian.ts';
import type { GaussianUploadBufferSnapshot, GaussianUploadResourceStats } from './GaussianUploadBuffers.ts';
import type { ContextLifecycle } from './ContextLifecycle.ts';

export type GaussianTileSubmission = 'cpu' | 'gpu-indirect';

export interface GaussianRasterRendererOptions {
  /** Select CPU contiguous-run splitting or GPU-indirect tile ID lookup (`RGBA32F` + `u32` IDs). Defaults to `'cpu'`. */
  tileSubmission?: GaussianTileSubmission;
}

export interface GaussianRasterDrawOptions {
  width: number;
  height: number;
  cutoff: number;
  /** Applies the optional per-record half-space CDF coefficients. Defaults to true. */
  applyClip?: boolean;
}

const vertexSource = `#version 300 es
precision highp float;
layout(location=0) in vec2 center;
layout(location=1) in vec2 extent;
layout(location=2) in vec3 factor;
layout(location=3) in float opacity;
layout(location=4) in vec3 clip;
layout(location=5) in float clipEnabled;
layout(location=6) in vec3 color;
uniform vec2 viewport;
flat out vec2 vCenter;
flat out vec3 vFactor;
flat out float vOpacity;
flat out vec3 vClip;
flat out float vClipEnabled;
flat out vec3 vColor;
const vec2 corners[6] = vec2[6](
  vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
);
void main() {
  // Clip the proxy before hardware clipping. Half-scaled endpoints avoid f32 addition overflow.
  vec2 halfPixel = center * 0.5 + extent * (corners[gl_VertexID] * 0.5);
  vec2 normalized = clamp(halfPixel / viewport, vec2(0.0), vec2(0.5));
  gl_Position = vec4(normalized * 4.0 - 1.0, 0.0, 1.0);
  vCenter = center;
  vFactor = factor;
  vOpacity = opacity;
  vClip = clip;
  vClipEnabled = clipEnabled;
  vColor = color;
}`;

const fragmentSource = `#version 300 es
precision highp float;
flat in vec2 vCenter;
flat in vec3 vFactor;
flat in float vOpacity;
flat in vec3 vClip;
flat in float vClipEnabled;
flat in vec3 vColor;
uniform float cutoff;
uniform bool applyClip;
layout(location=0) out vec4 outputColor;
float normalCdf(float value) {
  float t = 1.0 / (1.0 + 0.2316419 * abs(value));
  float tail = 0.39894228 * exp(-0.5 * value * value) * t *
    (((((1.33027443 * t - 1.82125598) * t) + 1.78147794) * t - 0.35656378) * t + 0.31938153);
  return value >= 0.0 ? 1.0 - tail : tail;
}
void main() {
  vec2 delta = gl_FragCoord.xy - vCenter;
  vec2 transformed = vec2(vFactor.x * delta.x + vFactor.y * delta.y, vFactor.z * delta.y);
  float quadratic = dot(transformed, transformed);
  float clipFactor = applyClip && vClipEnabled > 0.5 ? normalCdf(dot(vClip.xy, -delta) + vClip.z) : 1.0;
  float alpha = vOpacity * exp(-0.5 * quadratic) * clipFactor;
  if (alpha < cutoff) discard;
  outputColor = vec4(vColor * alpha, alpha);
}`;

const indirectVertexSource = `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in uint aLocalId;
uniform vec2 viewport;
uniform highp sampler2D splatTex;
uniform int splatsPerRow;
uniform bool useTileId;
flat out vec2 vCenter;
flat out vec3 vFactor;
flat out float vOpacity;
flat out vec3 vClip;
flat out float vClipEnabled;
flat out vec3 vColor;
const vec2 corners[6] = vec2[6](
  vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
  vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
);
void main() {
  int id = useTileId ? int(aLocalId) : gl_InstanceID;
  int row = id / splatsPerRow;
  int col = (id - row * splatsPerRow) * 4;
  vec4 r0 = texelFetch(splatTex, ivec2(col, row), 0);
  vec4 r1 = texelFetch(splatTex, ivec2(col + 1, row), 0);
  vec4 r2 = texelFetch(splatTex, ivec2(col + 2, row), 0);
  vec4 r3 = texelFetch(splatTex, ivec2(col + 3, row), 0);
  vec2 center = r0.xy;
  vec2 extent = r0.zw;
  vec2 halfPixel = center * 0.5 + extent * (corners[gl_VertexID] * 0.5);
  vec2 normalized = clamp(halfPixel / viewport, vec2(0.0), vec2(0.5));
  gl_Position = vec4(normalized * 4.0 - 1.0, 0.0, 1.0);
  vCenter = center;
  vFactor = r1.xyz;
  vOpacity = r1.w;
  vClip = r2.xyz;
  vClipEnabled = r2.w;
  vColor = r3.xyz;
}`;

interface ProgramState {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  viewport: WebGLUniformLocation;
  cutoff: WebGLUniformLocation;
  applyClip: WebGLUniformLocation;
  maxViewport: Int32Array;
  maxTextureSize: number;
  indexedBlend: OES_draw_buffers_indexed | null;
  splatTex?: WebGLUniformLocation;
  splatsPerRow?: WebGLUniformLocation;
  useTileId?: WebGLUniformLocation;
}

function assertDrawOptions({ width, height, cutoff }: GaussianRasterDrawOptions): void {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new Error('Gaussian raster viewport must use positive safe integers');
  }
  if (!Number.isFinite(cutoff) || cutoff < 0 || cutoff > 1) throw new Error('Gaussian raster cutoff must be within [0, 1]');
}

/**
 * Draws packed Gaussian records through an independent WebGL2 point-splat pass.
 *
 * This renderer uses the same compact order as `prepareGaussianRaster()`: callers retain
 * responsibility for camera preparation, tile dispatch, SH evaluation and targets.
 * Screen-space splats ignore depth tests, face culling, sample coverage masks and
 * rasterizer discard.
 * Target depth and caller raster state are preserved.
 */
export class GaussianRasterRenderer {
  readonly uploads: GaussianUploadBuffers;
  readonly tileSubmission: GaussianTileSubmission;
  private state: ProgramState | undefined;
  private attributesInitialized = false;
  private currentError: unknown;
  private disposed = false;
  private readonly unsubscribe: () => void;
  private splatTexture: WebGLTexture | undefined;
  private texWidth = 0;
  private texHeight = 0;
  private texSplatsPerRow = 0;
  private texCapacitySplats = 0;
  private texelStaging = new Float32Array(0);
  private tileIdBuffer: WebGLBuffer | undefined;
  private tileIdCapacityBytes = 0;
  private tileOffsets: Uint32Array | undefined;
  private tileReferencesStaging = new Uint32Array(0);
  private indirectUploaded = false;

  constructor(
    readonly gl: WebGL2RenderingContext,
    readonly context: ContextLifecycle,
    options: GaussianRasterRendererOptions = {},
  ) {
    if (context.gl !== gl) throw new Error('Gaussian raster renderer requires the lifecycle WebGL context');
    const tileSubmission = options.tileSubmission ?? 'cpu';
    if (tileSubmission !== 'cpu' && tileSubmission !== 'gpu-indirect') {
      throw new Error('Unknown Gaussian tile submission mode');
    }
    this.tileSubmission = tileSubmission;
    this.uploads = new GaussianUploadBuffers(gl, context, 'cholesky', 'cpu', tileSubmission === 'cpu');
    this.unsubscribe = context.subscribe(() => this.onContextStateChange());
    try {
      this.createState();
    } catch (error) {
      this.unsubscribe();
      this.uploads.dispose();
      throw error;
    }
  }

  get error(): unknown {
    return this.currentError ?? this.uploads.error;
  }

  get ready(): boolean {
    return this.context.ready && !this.error && this.state !== undefined;
  }

  get recordCount(): number {
    return this.uploads.recordCount;
  }

  get hasUploadedView(): boolean {
    return this.tileSubmission === 'gpu-indirect'
      ? this.context.ready && !this.error && this.indirectUploaded
      : this.uploads.activeSplatBuffer !== undefined;
  }

  /** Preflight a draw before preparing or replacing a view. Limits refresh on context restoration. */
  validateDrawOptions(options: GaussianRasterDrawOptions): void {
    if (this.disposed) throw new Error('Gaussian raster renderer is disposed');
    assertDrawOptions(options);
    this.context.assertReady();
    if (this.currentError) throw this.currentError;
    if (!this.state) throw new Error('Gaussian raster GPU resources are unavailable');
    const [width, height] = this.state.maxViewport;
    if (options.width > width || options.height > height) {
      throw new Error(`Gaussian raster viewport exceeds device limit ${width} x ${height}`);
    }
  }

  update(upload: PackedGaussianRasterUpload): void {
    this.updateWith(() => this.uploads.update(upload));
  }

  /** Adopt uniquely-owned Cholesky records validated in WASM without cloning or re-checking in JS. */
  updateOwnedCholesky(upload: PackedGaussianRasterUpload): void {
    this.updateWith(() => this.uploads.adoptOwnedCholesky(upload));
  }

  private updateWith(apply: () => void): void {
    if (this.disposed) throw new Error('Gaussian raster renderer is disposed');
    if (this.tileSubmission === 'gpu-indirect') {
      apply();
      if (this.context.ready) this.syncIndirectResources();
      return;
    }
    this.withUploadVao(apply);
  }

  /** Release the active Gaussian view while retaining the renderer program and VAO for reuse. */
  clear(): void {
    if (this.disposed) throw new Error('Gaussian raster renderer is disposed');
    if (this.tileSubmission === 'gpu-indirect') {
      this.uploads.clear();
      this.releaseIndirectGpuHandles();
      this.tileOffsets = undefined;
      this.indirectUploaded = false;
      this.currentError = undefined;
      return;
    }
    this.withUploadVao(() => this.uploads.clear());
  }

  private withUploadVao(action: () => void): void {
    const state = this.state;
    if (!state || !this.context.ready) return action();
    const previousVao = this.gl.getParameter(this.gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
    try {
      // Deleting a buffer detaches attributes only from the currently bound VAO.
      this.gl.bindVertexArray(state.vao);
      action();
    } finally {
      this.gl.bindVertexArray(previousVao);
    }
  }

  snapshot(): GaussianUploadBufferSnapshot | undefined {
    return this.uploads.snapshot();
  }

  /** Resource snapshot for the copied upload data and reusable GPU storage behind this renderer. */
  resourceStats(): GaussianUploadResourceStats {
    const base = this.uploads.resourceStats();
    if (this.tileSubmission !== 'gpu-indirect') return base;
    const gpuReady = this.hasUploadedView;
    const gpuSplatCapacityBytes = gpuReady && this.splatTexture ? this.texWidth * this.texHeight * 16 : 0;
    const gpuTileCapacityBytes = gpuReady && this.tileIdBuffer ? this.tileIdCapacityBytes : 0;
    return {
      ...base,
      gpuReady,
      gpuSplatCapacityBytes,
      gpuTileCapacityBytes,
      gpuBytes: gpuSplatCapacityBytes + gpuTileCapacityBytes,
    };
  }

  /** Returns the number of records submitted to WebGL. */
  draw(options: GaussianRasterDrawOptions): number {
    const count = this.uploads.recordCount;
    return this.withDraw(options, count, () => {
      if (this.tileSubmission === 'gpu-indirect') {
        const state = this.state!;
        this.gl.uniform1i(state.useTileId!, 0);
        this.gl.disableVertexAttribArray(0);
        this.gl.vertexAttribI4ui(0, 0, 0, 0, 0);
        this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, 6, count);
        return count;
      }
      this.bindAttributes(0);
      this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, 6, count);
      return count;
    });
  }

  /** Intersect tile rectangles with the caller scissor. Returns submitted references, not draw-call count. */
  drawTiles(options: GaussianRasterDrawOptions): number {
    this.validateDrawOptions(options);
    const tiles = this.uploads.tileLayout();
    if (!tiles) throw new Error('Gaussian raster tile data is unavailable');
    if (tiles.columns !== Math.ceil(options.width / tiles.tileSize) || tiles.rows !== Math.ceil(options.height / tiles.tileSize)) {
      throw new Error('Gaussian raster tile grid does not match the draw viewport');
    }
    return this.withDraw(options, tiles.referenceCount, bounds => {
      const { left, bottom, right, top } = bounds;
      this.gl.enable(this.gl.SCISSOR_TEST);
      if (this.tileSubmission === 'gpu-indirect') {
        const state = this.state!;
        const offsets = this.tileOffsets;
        const tileIdBuffer = this.tileIdBuffer;
        if (!offsets || !tileIdBuffer) throw new Error('Gaussian raster GPU tile storage is unavailable');
        this.gl.uniform1i(state.useTileId!, 1);
        this.gl.bindBuffer(this.gl.ARRAY_BUFFER, tileIdBuffer);
        if (!this.attributesInitialized) {
          this.gl.enableVertexAttribArray(0);
          this.gl.vertexAttribDivisor(0, 1);
          this.attributesInitialized = true;
        } else {
          this.gl.enableVertexAttribArray(0);
        }
        const { columns, rows, tileSize } = tiles;
        const firstColumn = Math.max(0, Math.floor(left / tileSize));
        const endColumn = Math.min(columns, Math.ceil(right / tileSize));
        const firstRow = Math.max(0, Math.floor(bottom / tileSize));
        const endRow = Math.min(rows, Math.ceil(top / tileSize));
        let references = 0;
        for (let row = firstRow; row < endRow; row++) {
          const y = row * tileSize;
          const tileBottom = Math.max(y, bottom);
          const tileHeight = Math.min(y + tileSize, top) - tileBottom;
          for (let column = firstColumn; column < endColumn; column++) {
            const tile = row * columns + column;
            const begin = offsets[tile], end = offsets[tile + 1];
            if (begin === end) continue;
            const x = column * tileSize;
            const tileLeft = Math.max(x, left);
            this.gl.scissor(tileLeft, tileBottom, Math.min(x + tileSize, right) - tileLeft, tileHeight);
            this.gl.vertexAttribIPointer(0, 1, this.gl.UNSIGNED_INT, 4, begin * 4);
            const count = end - begin;
            this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, 6, count);
            references += count;
          }
        }
        return references;
      }
      let references = 0;
      // The VAO and record buffer stay bound for this pass. Only the first record sets the offsets.
      let boundFirstId: number | undefined;
      let scissorTile = -1;
      this.uploads.forEachTileBatch((column, row, tileSize, firstLocalId, count) => {
        const tile = row * tiles.columns + column;
        if (tile !== scissorTile) {
          const x = column * tileSize, y = row * tileSize;
          const tileLeft = Math.max(x, left), tileBottom = Math.max(y, bottom);
          this.gl.scissor(tileLeft, tileBottom,
            Math.min(x + tileSize, right) - tileLeft, Math.min(y + tileSize, top) - tileBottom);
          scissorTile = tile;
        }
        if (firstLocalId !== boundFirstId) {
          this.bindAttributes(firstLocalId);
          boundFirstId = firstLocalId;
        }
        this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, 6, count);
        references += count;
      }, bounds);
      return references;
    });
  }

  private withDraw(options: GaussianRasterDrawOptions, referenceCount: number,
    draw: (bounds: { left: number; bottom: number; right: number; top: number }) => number): number {
    this.validateDrawOptions(options);
    if (this.error) throw this.error;
    const state = this.state;
    const splatBuffer = this.tileSubmission === 'cpu' ? this.uploads.activeSplatBuffer : undefined;
    if (!state || !this.hasUploadedView || (this.tileSubmission === 'cpu' && !splatBuffer)) {
      throw new Error('Gaussian raster GPU resources are unavailable');
    }
    if (referenceCount === 0) return 0;
    const scissor = this.gl.isEnabled(this.gl.SCISSOR_TEST);
    const previousScissor = this.gl.getParameter(this.gl.SCISSOR_BOX) as Int32Array;
    const [x, y, width, height] = previousScissor;
    const left = scissor ? Math.max(0, x) : 0;
    const bottom = scissor ? Math.max(0, y) : 0;
    const right = scissor ? Math.min(options.width, x + width) : options.width;
    const top = scissor ? Math.min(options.height, y + height) : options.height;
    if (right <= left || top <= bottom) return 0;
    const previousProgram = this.gl.getParameter(this.gl.CURRENT_PROGRAM) as WebGLProgram | null;
    const previousVao = this.gl.getParameter(this.gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
    const previousArrayBuffer = this.gl.getParameter(this.gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
    const previousActiveTexture = this.tileSubmission === 'gpu-indirect'
      ? (this.gl.getParameter(this.gl.ACTIVE_TEXTURE) as number) : 0;
    let previousTexture2d: WebGLTexture | null = null;
    if (this.tileSubmission === 'gpu-indirect') {
      this.gl.activeTexture(this.gl.TEXTURE0);
      previousTexture2d = this.gl.getParameter(this.gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
    }
    const previousViewport = this.gl.getParameter(this.gl.VIEWPORT) as Int32Array;
    const depthTest = this.gl.isEnabled(this.gl.DEPTH_TEST);
    const depthWrite = this.gl.getParameter(this.gl.DEPTH_WRITEMASK) as boolean;
    const cullFace = this.gl.isEnabled(this.gl.CULL_FACE);
    const rasterizerDiscard = this.gl.isEnabled(this.gl.RASTERIZER_DISCARD);
    const alphaToCoverage = this.gl.isEnabled(this.gl.SAMPLE_ALPHA_TO_COVERAGE);
    const sampleCoverage = this.gl.isEnabled(this.gl.SAMPLE_COVERAGE);
    const blend = this.gl.isEnabled(this.gl.BLEND);
    const equationRgb = this.gl.getParameter(this.gl.BLEND_EQUATION_RGB) as number;
    const equationAlpha = this.gl.getParameter(this.gl.BLEND_EQUATION_ALPHA) as number;
    const sourceRgb = this.gl.getParameter(this.gl.BLEND_SRC_RGB) as number;
    const destinationRgb = this.gl.getParameter(this.gl.BLEND_DST_RGB) as number;
    const sourceAlpha = this.gl.getParameter(this.gl.BLEND_SRC_ALPHA) as number;
    const destinationAlpha = this.gl.getParameter(this.gl.BLEND_DST_ALPHA) as number;
    try {
      this.gl.useProgram(state.program);
      this.gl.bindVertexArray(state.vao);
      if (this.tileSubmission === 'gpu-indirect') {
        if (!this.splatTexture) throw new Error('Gaussian raster GPU texture is unavailable');
        this.gl.bindTexture(this.gl.TEXTURE_2D, this.splatTexture);
        this.gl.uniform1i(state.splatsPerRow!, this.texSplatsPerRow);
      } else {
        this.gl.bindBuffer(this.gl.ARRAY_BUFFER, splatBuffer!);
      }
      // Records contain screen positions, not target depth. Compose in prepared order.
      this.gl.disable(this.gl.DEPTH_TEST);
      this.gl.depthMask(false);
      this.gl.disable(this.gl.CULL_FACE);
      this.gl.disable(this.gl.RASTERIZER_DISCARD);
      // Opacity is already applied by blending; coverage masks would attenuate it again.
      this.gl.disable(this.gl.SAMPLE_ALPHA_TO_COVERAGE);
      this.gl.disable(this.gl.SAMPLE_COVERAGE);
      if (state.indexedBlend) {
        state.indexedBlend.enableiOES(this.gl.BLEND, 0);
        state.indexedBlend.blendEquationiOES(0, this.gl.FUNC_ADD);
        state.indexedBlend.blendFunciOES(0, this.gl.ONE, this.gl.ONE_MINUS_SRC_ALPHA);
      } else {
        this.gl.enable(this.gl.BLEND);
        this.gl.blendEquation(this.gl.FUNC_ADD);
        this.gl.blendFunc(this.gl.ONE, this.gl.ONE_MINUS_SRC_ALPHA);
      }
      this.gl.viewport(0, 0, options.width, options.height);
      this.gl.uniform2f(state.viewport, options.width, options.height);
      this.gl.uniform1f(state.cutoff, options.cutoff);
      this.gl.uniform1i(state.applyClip, options.applyClip === false ? 0 : 1);
      return draw({ left, bottom, right, top });
    } finally {
      this.gl.useProgram(previousProgram);
      this.gl.bindVertexArray(previousVao);
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, previousArrayBuffer);
      if (this.tileSubmission === 'gpu-indirect') {
        this.gl.activeTexture(this.gl.TEXTURE0);
        this.gl.bindTexture(this.gl.TEXTURE_2D, previousTexture2d);
        this.gl.activeTexture(previousActiveTexture);
      }
      this.gl.viewport(previousViewport[0], previousViewport[1], previousViewport[2], previousViewport[3]);
      if (depthTest) this.gl.enable(this.gl.DEPTH_TEST);
      else this.gl.disable(this.gl.DEPTH_TEST);
      this.gl.depthMask(depthWrite);
      if (cullFace) this.gl.enable(this.gl.CULL_FACE);
      else this.gl.disable(this.gl.CULL_FACE);
      if (rasterizerDiscard) this.gl.enable(this.gl.RASTERIZER_DISCARD);
      else this.gl.disable(this.gl.RASTERIZER_DISCARD);
      if (alphaToCoverage) this.gl.enable(this.gl.SAMPLE_ALPHA_TO_COVERAGE);
      else this.gl.disable(this.gl.SAMPLE_ALPHA_TO_COVERAGE);
      if (sampleCoverage) this.gl.enable(this.gl.SAMPLE_COVERAGE);
      else this.gl.disable(this.gl.SAMPLE_COVERAGE);
      if (state.indexedBlend) {
        if (blend) state.indexedBlend.enableiOES(this.gl.BLEND, 0);
        else state.indexedBlend.disableiOES(this.gl.BLEND, 0);
        state.indexedBlend.blendEquationSeparateiOES(0, equationRgb, equationAlpha);
        state.indexedBlend.blendFuncSeparateiOES(0, sourceRgb, destinationRgb, sourceAlpha, destinationAlpha);
      } else {
        if (blend) this.gl.enable(this.gl.BLEND);
        else this.gl.disable(this.gl.BLEND);
        this.gl.blendEquationSeparate(equationRgb, equationAlpha);
        this.gl.blendFuncSeparate(sourceRgb, destinationRgb, sourceAlpha, destinationAlpha);
      }
      if (scissor) this.gl.enable(this.gl.SCISSOR_TEST);
      else this.gl.disable(this.gl.SCISSOR_TEST);
      this.gl.scissor(previousScissor[0], previousScissor[1], previousScissor[2], previousScissor[3]);
    }
  }

  private bindAttributes(record: number): void {
    const stride = GAUSSIAN_RASTER_UPLOAD_STRIDE * Float32Array.BYTES_PER_ELEMENT;
    const attribute = (location: number, size: number, offset: number) => {
      // Enables and divisors belong to the VAO and survive record and buffer changes.
      if (!this.attributesInitialized) {
        this.gl.enableVertexAttribArray(location);
        this.gl.vertexAttribDivisor(location, 1);
      }
      this.gl.vertexAttribPointer(location, size, this.gl.FLOAT, false, stride,
        (record * GAUSSIAN_RASTER_UPLOAD_STRIDE + offset) * Float32Array.BYTES_PER_ELEMENT);
    };
    attribute(0, 2, 0);
    attribute(1, 2, 2);
    attribute(2, 3, 4);
    attribute(3, 1, 7);
    attribute(4, 3, 8);
    attribute(5, 1, 11);
    attribute(6, 3, 12);
    this.attributesInitialized = true;
  }

  private readonly onContextStateChange = (): void => {
    if (this.disposed || !this.context.ready) {
      this.releaseState();
      this.clearIndirectGpuHandles();
      return;
    }
    try {
      this.createState();
      if (this.tileSubmission === 'gpu-indirect' && (this.uploads.recordCount > 0 || this.uploads.tileLayout() !== undefined)) {
        this.syncIndirectResources();
      } else {
        this.currentError = undefined;
      }
    } catch (error) {
      this.currentError = error;
      this.releaseState();
      this.releaseIndirectGpuHandles();
    }
  };

  private createState(): void {
    if (this.state) return;
    this.context.assertReady();
    // GL silently clamps oversized viewports; shader coordinates must use the same dimensions.
    const maxViewport = this.gl.getParameter(this.gl.MAX_VIEWPORT_DIMS) as Int32Array;
    const maxTextureSize = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
    const indexedBlend = this.gl.getExtension('OES_draw_buffers_indexed');
    const program = this.createProgram();
    const vao = this.gl.createVertexArray();
    if (!vao) {
      this.gl.deleteProgram(program);
      throw new Error('Gaussian raster VAO allocation failed');
    }
    const viewport = this.gl.getUniformLocation(program, 'viewport');
    const cutoff = this.gl.getUniformLocation(program, 'cutoff');
    const applyClip = this.gl.getUniformLocation(program, 'applyClip');
    if (!viewport || !cutoff || !applyClip) {
      this.gl.deleteVertexArray(vao);
      this.gl.deleteProgram(program);
      throw new Error('Gaussian raster shader uniform is unavailable');
    }
    if (this.tileSubmission === 'gpu-indirect') {
      const splatTex = this.gl.getUniformLocation(program, 'splatTex');
      const splatsPerRow = this.gl.getUniformLocation(program, 'splatsPerRow');
      const useTileId = this.gl.getUniformLocation(program, 'useTileId');
      if (!splatTex || !splatsPerRow || !useTileId) {
        this.gl.deleteVertexArray(vao);
        this.gl.deleteProgram(program);
        throw new Error('Gaussian raster indirect shader uniform is unavailable');
      }
      const previousProgram = this.gl.getParameter(this.gl.CURRENT_PROGRAM) as WebGLProgram | null;
      try {
        this.gl.useProgram(program);
        this.gl.uniform1i(splatTex, 0);
      } finally {
        this.gl.useProgram(previousProgram);
      }
      this.state = {
        program, vao, viewport, cutoff, applyClip, maxViewport, maxTextureSize, indexedBlend,
        splatTex, splatsPerRow, useTileId,
      };
      return;
    }
    this.state = { program, vao, viewport, cutoff, applyClip, maxViewport, maxTextureSize, indexedBlend };
  }

  private createProgram(): WebGLProgram {
    const source = this.tileSubmission === 'gpu-indirect' ? indirectVertexSource : vertexSource;
    const vertex = this.compile(this.gl.VERTEX_SHADER, source);
    let fragment: WebGLShader | undefined;
    let program: WebGLProgram | null = null;
    try {
      fragment = this.compile(this.gl.FRAGMENT_SHADER, fragmentSource);
      program = this.gl.createProgram();
      if (!program) throw new Error('Gaussian raster program allocation failed');
      this.gl.attachShader(program, vertex);
      this.gl.attachShader(program, fragment);
      this.gl.linkProgram(program);
      if (!this.gl.getProgramParameter(program, this.gl.LINK_STATUS)) {
        throw new Error(this.gl.getProgramInfoLog(program) ?? 'Gaussian raster program link failed');
      }
      return program;
    } catch (error) {
      if (program) this.gl.deleteProgram(program);
      throw error;
    } finally {
      this.gl.deleteShader(vertex);
      if (fragment) this.gl.deleteShader(fragment);
    }
  }

  private compile(type: number, source: string): WebGLShader {
    const shader = this.gl.createShader(type);
    if (!shader) throw new Error('Gaussian raster shader allocation failed');
    this.gl.shaderSource(shader, source);
    this.gl.compileShader(shader);
    if (!this.gl.getShaderParameter(shader, this.gl.COMPILE_STATUS)) {
      const log = this.gl.getShaderInfoLog(shader) ?? 'Gaussian raster shader compile failed';
      this.gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  }

  private syncIndirectResources(): void {
    this.context.assertReady();
    const state = this.state;
    if (!state) throw new Error('Gaussian raster GPU resources are unavailable');
    const count = this.uploads.recordCount;
    const tileLayout = this.uploads.tileLayout();
    try {
      if (count > 0) this.uploadSplatTexture(count, state.maxTextureSize);
      this.uploadTileIds(tileLayout);
      this.indirectUploaded = true;
      this.currentError = undefined;
    } catch (error) {
      this.releaseIndirectGpuHandles();
      this.indirectUploaded = false;
      this.currentError = error;
      throw error;
    }
  }

  private uploadSplatTexture(count: number, maxTextureSize: number): void {
    const maxSplatsPerRow = Math.min(1024, Math.floor(maxTextureSize / 4));
    if (maxSplatsPerRow < 1) throw new Error('Gaussian indirect texture width exceeds device limit');
    const requiredFloats = count * 16;
    if (this.texelStaging.length < requiredFloats) this.texelStaging = new Float32Array(requiredFloats);
    this.uploads.copySplatTexels(this.texelStaging);
    const reuseTexture = this.splatTexture !== undefined && count <= this.texCapacitySplats;
    const splatsPerRow = reuseTexture ? this.texSplatsPerRow : Math.min(count, maxSplatsPerRow);
    const texWidth = splatsPerRow * 4;
    const texHeight = reuseTexture ? this.texHeight : Math.ceil(count / splatsPerRow);
    if (texWidth > maxTextureSize || texHeight > maxTextureSize) {
      throw new Error('Gaussian indirect splat texture exceeds device MAX_TEXTURE_SIZE');
    }
    const previousActiveTexture = this.gl.getParameter(this.gl.ACTIVE_TEXTURE) as number;
    this.gl.activeTexture(this.gl.TEXTURE0);
    const previousTexture2d = this.gl.getParameter(this.gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
    const previousAlignment = this.gl.getParameter(this.gl.UNPACK_ALIGNMENT) as number;
    const previousFlipY = this.gl.getParameter(this.gl.UNPACK_FLIP_Y_WEBGL) as boolean;
    const previousPremul = this.gl.getParameter(this.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL) as boolean;
    const previousRowLength = this.gl.getParameter(this.gl.UNPACK_ROW_LENGTH) as number;
    const previousSkipPixels = this.gl.getParameter(this.gl.UNPACK_SKIP_PIXELS) as number;
    const previousSkipRows = this.gl.getParameter(this.gl.UNPACK_SKIP_ROWS) as number;
    try {
      if (!this.splatTexture) {
        const texture = this.gl.createTexture();
        if (!texture) throw new Error('Gaussian indirect splat texture allocation failed');
        this.splatTexture = texture;
      }
      this.gl.bindTexture(this.gl.TEXTURE_2D, this.splatTexture);
      if (!reuseTexture) {
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.NEAREST);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.NEAREST);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
        this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA32F, texWidth, texHeight, 0, this.gl.RGBA, this.gl.FLOAT, null);
        if (this.gl.isContextLost()) throw new Error('Gaussian indirect splat texture allocation failed');
        this.texWidth = texWidth;
        this.texHeight = texHeight;
        this.texSplatsPerRow = splatsPerRow;
        this.texCapacitySplats = splatsPerRow * texHeight;
      }
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 4);
      this.gl.pixelStorei(this.gl.UNPACK_FLIP_Y_WEBGL, 0);
      this.gl.pixelStorei(this.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, 0);
      this.gl.pixelStorei(this.gl.UNPACK_SKIP_PIXELS, 0);
      this.gl.pixelStorei(this.gl.UNPACK_SKIP_ROWS, 0);
      const fullRows = Math.floor(count / splatsPerRow);
      if (fullRows > 0) {
        const fullFloats = fullRows * splatsPerRow * 16;
        this.gl.texSubImage2D(
          this.gl.TEXTURE_2D, 0, 0, 0, texWidth, fullRows,
          this.gl.RGBA, this.gl.FLOAT, this.texelStaging.subarray(0, fullFloats),
        );
      }
      const remainder = count - fullRows * splatsPerRow;
      if (remainder > 0) {
        this.gl.texSubImage2D(
          this.gl.TEXTURE_2D, 0, 0, fullRows, remainder * 4, 1,
          this.gl.RGBA, this.gl.FLOAT, this.texelStaging.subarray(fullRows * splatsPerRow * 16, requiredFloats),
        );
      }
    } finally {
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, previousAlignment);
      this.gl.pixelStorei(this.gl.UNPACK_FLIP_Y_WEBGL, previousFlipY ? 1 : 0);
      this.gl.pixelStorei(this.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, previousPremul ? 1 : 0);
      this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, previousRowLength);
      this.gl.pixelStorei(this.gl.UNPACK_SKIP_PIXELS, previousSkipPixels);
      this.gl.pixelStorei(this.gl.UNPACK_SKIP_ROWS, previousSkipRows);
      this.gl.bindTexture(this.gl.TEXTURE_2D, previousTexture2d);
      this.gl.activeTexture(previousActiveTexture);
    }
  }

  private uploadTileIds(tileLayout: ReturnType<GaussianUploadBuffers['tileLayout']>): void {
    if (!tileLayout) {
      if (!this.gl.isContextLost() && this.tileIdBuffer) this.gl.deleteBuffer(this.tileIdBuffer);
      this.tileIdBuffer = undefined;
      this.tileIdCapacityBytes = 0;
      this.tileOffsets = undefined;
      return;
    }
    const offsetLen = tileLayout.columns * tileLayout.rows + 1;
    if (!this.tileOffsets || this.tileOffsets.length !== offsetLen) {
      this.tileOffsets = new Uint32Array(offsetLen);
    }
    const refCount = tileLayout.referenceCount;
    if (refCount === 0) {
      this.uploads.copyTiles(this.tileOffsets, this.tileReferencesStaging.subarray(0, 0));
      return;
    }
    if (this.tileReferencesStaging.length < refCount) this.tileReferencesStaging = new Uint32Array(refCount);
    const refs = this.tileReferencesStaging.subarray(0, refCount);
    this.uploads.copyTiles(this.tileOffsets, refs);
    const previousArrayBuffer = this.gl.getParameter(this.gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
    try {
      if (!this.tileIdBuffer) {
        const buffer = this.gl.createBuffer();
        if (!buffer) throw new Error('Gaussian indirect tile buffer allocation failed');
        this.tileIdBuffer = buffer;
      }
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.tileIdBuffer);
      let expectedCapacity = this.tileIdCapacityBytes;
      if (refs.byteLength > this.tileIdCapacityBytes) {
        this.gl.bufferData(this.gl.ARRAY_BUFFER, refs, this.gl.DYNAMIC_DRAW);
        expectedCapacity = refs.byteLength;
      } else {
        this.gl.bufferSubData(this.gl.ARRAY_BUFFER, 0, refs);
      }
      const actualCapacity = this.gl.getBufferParameter(this.gl.ARRAY_BUFFER, this.gl.BUFFER_SIZE);
      if (!Number.isSafeInteger(actualCapacity) || actualCapacity !== expectedCapacity) {
        throw new Error('Gaussian indirect tile buffer storage allocation failed');
      }
      this.tileIdCapacityBytes = expectedCapacity;
    } finally {
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, previousArrayBuffer);
    }
  }

  private clearIndirectGpuHandles(): void {
    this.splatTexture = undefined;
    this.tileIdBuffer = undefined;
    this.texWidth = 0;
    this.texHeight = 0;
    this.texSplatsPerRow = 0;
    this.texCapacitySplats = 0;
    this.tileIdCapacityBytes = 0;
    this.indirectUploaded = false;
  }

  private releaseIndirectGpuHandles(): void {
    if (!this.gl.isContextLost()) {
      if (this.splatTexture) this.gl.deleteTexture(this.splatTexture);
      if (this.tileIdBuffer) this.gl.deleteBuffer(this.tileIdBuffer);
    }
    this.clearIndirectGpuHandles();
  }

  private releaseState(): void {
    if (!this.state) return;
    if (!this.gl.isContextLost()) {
      this.gl.deleteVertexArray(this.state.vao);
      this.gl.deleteProgram(this.state.program);
    }
    this.state = undefined;
    this.attributesInitialized = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.releaseState();
    this.releaseIndirectGpuHandles();
    this.texelStaging = new Float32Array(0);
    this.tileReferencesStaging = new Uint32Array(0);
    this.tileOffsets = undefined;
    this.uploads.dispose();
    this.currentError = undefined;
  }
}
