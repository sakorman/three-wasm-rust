import { GAUSSIAN_RASTER_UPLOAD_STRIDE } from './gaussian.ts';
import { GaussianUploadBuffers } from './GaussianUploadBuffers.ts';
import type { PackedGaussianRasterUpload } from './gaussian.ts';
import type { GaussianUploadBufferSnapshot, GaussianUploadResourceStats } from './GaussianUploadBuffers.ts';
import type { ContextLifecycle } from './ContextLifecycle.ts';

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

interface ProgramState {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  viewport: WebGLUniformLocation;
  cutoff: WebGLUniformLocation;
  applyClip: WebGLUniformLocation;
  maxViewport: Int32Array;
  indexedBlend: OES_draw_buffers_indexed | null;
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
  private state: ProgramState | undefined;
  private attributesInitialized = false;
  private currentError: unknown;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(
    readonly gl: WebGL2RenderingContext,
    readonly context: ContextLifecycle,
  ) {
    if (context.gl !== gl) throw new Error('Gaussian raster renderer requires the lifecycle WebGL context');
    this.uploads = new GaussianUploadBuffers(gl, context, 'cholesky', 'cpu');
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
    if (this.disposed) throw new Error('Gaussian raster renderer is disposed');
    this.withUploadVao(() => this.uploads.update(upload));
  }

  /** Release the active Gaussian view while retaining the renderer program and VAO for reuse. */
  clear(): void {
    if (this.disposed) throw new Error('Gaussian raster renderer is disposed');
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

  /** Resource snapshot for the copied upload data and reusable VBOs behind this renderer. */
  resourceStats(): GaussianUploadResourceStats {
    return this.uploads.resourceStats();
  }

  /** Returns the number of records submitted to WebGL. */
  draw(options: GaussianRasterDrawOptions): number {
    const count = this.uploads.recordCount;
    return this.withDraw(options, count, () => {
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
    const state = this.state, splatBuffer = this.uploads.activeSplatBuffer;
    if (!state || !splatBuffer) throw new Error('Gaussian raster GPU resources are unavailable');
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
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, splatBuffer);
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
      return;
    }
    try {
      this.createState();
      this.currentError = undefined;
    } catch (error) {
      this.currentError = error;
      this.releaseState();
    }
  };

  private createState(): void {
    if (this.state) return;
    this.context.assertReady();
    // GL silently clamps oversized viewports; shader coordinates must use the same dimensions.
    const maxViewport = this.gl.getParameter(this.gl.MAX_VIEWPORT_DIMS) as Int32Array;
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
    this.state = { program, vao, viewport, cutoff, applyClip, maxViewport, indexedBlend };
  }

  private createProgram(): WebGLProgram {
    const vertex = this.compile(this.gl.VERTEX_SHADER, vertexSource);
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
    this.uploads.dispose();
    this.currentError = undefined;
  }
}
