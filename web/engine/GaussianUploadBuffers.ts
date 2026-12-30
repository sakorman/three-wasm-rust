import { GAUSSIAN_RASTER_UPLOAD_STRIDE } from './gaussian.ts';
import { copyGaussianRasterTiles, createUniqueIdChecker } from './gaussianTiles.ts';
import type { PackedGaussianRasterUpload } from './gaussian.ts';
import type { ContextLifecycle } from './ContextLifecycle.ts';

export type GaussianConicEncoding = 'quadratic' | 'cholesky';
export type GaussianTileStorage = 'cpu' | 'gpu';

export interface GaussianUploadBufferSnapshot {
  /** Encoding of the three GPU values at record offsets 4–6. */
  conicEncoding: GaussianConicEncoding;
  recordCount: number;
  splatBuffer: WebGLBuffer;
  splatBytes: number;
  splatCapacityBytes: number;
  tileBuffer?: WebGLBuffer;
  /** Logical tile data size, including when only the CPU copy is retained. */
  tileBytes: number;
  tileCapacityBytes: number;
}

export interface GaussianUploadTileLayout {
  tileSize: number;
  columns: number;
  rows: number;
  referenceCount: number;
}

/** CPU copies and live VBO capacities owned by one prepared Gaussian upload. */
export interface GaussianUploadResourceStats {
  disposed: boolean;
  recordCount: number;
  cpuSplatBytes: number;
  cpuOriginalIdBytes: number;
  cpuTileBytes: number;
  cpuBytes: number;
  gpuReady: boolean;
  gpuSplatCapacityBytes: number;
  gpuTileCapacityBytes: number;
  gpuBytes: number;
}

function cloneUpload(upload: PackedGaussianRasterUpload, encoding: GaussianConicEncoding): PackedGaussianRasterUpload {
  const recordCount = upload.originalIds.length;
  const source = upload.splatData;
  if (source.length !== recordCount * GAUSSIAN_RASTER_UPLOAD_STRIDE) {
    throw new Error('Gaussian upload records have inconsistent lengths');
  }
  const checkOriginalId = createUniqueIdChecker(upload.originalIds, 'Gaussian upload original IDs must be unique');
  const splatData = new Float32Array(source.length);
  const encodeCholesky = encoding === 'cholesky';
  for (let index = 0; index < recordCount; index++) {
    const record = index * GAUSSIAN_RASTER_UPLOAD_STRIDE;
    checkOriginalId(index);
    const c0 = source[record], c1 = source[record + 1];
    const halfWidth = source[record + 2], halfHeight = source[record + 3];
    const conicXX = source[record + 4], conicXY = source[record + 5], conicYY = source[record + 6];
    const opacity = source[record + 7], c8 = source[record + 8], c9 = source[record + 9], c10 = source[record + 10];
    const clipEnabled = source[record + 11];
    const red = source[record + 12], green = source[record + 13], blue = source[record + 14];
    if (
      !Number.isFinite(c0) || !Number.isFinite(c1) || !Number.isFinite(halfWidth) || !Number.isFinite(halfHeight) ||
      !Number.isFinite(conicXX) || !Number.isFinite(conicXY) || !Number.isFinite(conicYY) || !Number.isFinite(opacity) ||
      !Number.isFinite(c8) || !Number.isFinite(c9) || !Number.isFinite(c10) || !Number.isFinite(clipEnabled) ||
      !Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)
    ) {
      throw new Error(`Gaussian upload data must be finite at record ${index}`);
    }
    if (halfWidth < 0 || halfHeight < 0 || opacity < 0 || opacity > 1) {
      throw new Error(`Gaussian upload extent or opacity is invalid at record ${index}`);
    }
    if (conicXX <= 0 || conicYY <= 0 || conicXX * conicYY - conicXY * conicXY <= 0) {
      throw new Error(`Gaussian upload conic is not positive definite at record ${index}`);
    }
    if (clipEnabled !== 0 && clipEnabled !== 1) throw new Error(`Gaussian upload clip flag is invalid at record ${index}`);
    if (red < 0 || green < 0 || blue < 0) throw new Error(`Gaussian upload color is invalid at record ${index}`);
    splatData[record] = c0;
    splatData[record + 1] = c1;
    splatData[record + 2] = halfWidth;
    splatData[record + 3] = halfHeight;
    if (encodeCholesky) {
      const root = Math.sqrt(conicXX);
      // f32 products fit exactly in Number. Subtract before division to retain the residual.
      splatData[record + 4] = root;
      splatData[record + 5] = conicXY / root;
      splatData[record + 6] = Math.sqrt((conicXX * conicYY - conicXY * conicXY) / conicXX);
    } else {
      splatData[record + 4] = conicXX;
      splatData[record + 5] = conicXY;
      splatData[record + 6] = conicYY;
    }
    splatData[record + 7] = opacity;
    splatData[record + 8] = c8;
    splatData[record + 9] = c9;
    splatData[record + 10] = c10;
    splatData[record + 11] = clipEnabled;
    splatData[record + 12] = red;
    splatData[record + 13] = green;
    splatData[record + 14] = blue;
  }
  return {
    splatData,
    originalIds: upload.originalIds.slice(),
    ...(upload.tiles && { tiles: copyGaussianRasterTiles(upload.tiles, recordCount) }),
  };
}

/**
 * Owns reusable WebGL buffers for one prepared Gaussian view.
 *
 * CPU data is copied so a WebGL context restore can recreate handles without relying on
 * caller-owned arrays. This class only uploads buffers; shaders, VAOs and draw calls stay
 * with the renderer that consumes the snapshot.
 */
export class GaussianUploadBuffers {
  private source: PackedGaussianRasterUpload | undefined;
  private splatBuffer: WebGLBuffer | undefined;
  private tileBuffer: WebGLBuffer | undefined;
  private splatCapacityBytes = 0;
  private tileCapacityBytes = 0;
  private currentError: unknown;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(
    readonly gl: WebGL2RenderingContext,
    readonly context: ContextLifecycle,
    readonly conicEncoding: GaussianConicEncoding = 'quadratic',
    /** Keep only CPU tile data when draw submission does not read a GPU index buffer. */
    readonly tileStorage: GaussianTileStorage = 'gpu',
    /** Set false when the consumer uploads packed records into its own GPU storage (e.g. texture indirection). */
    readonly gpuStorage = true,
  ) {
    if (context.gl !== gl) throw new Error('Gaussian upload buffers require the lifecycle WebGL context');
    if (conicEncoding !== 'quadratic' && conicEncoding !== 'cholesky') throw new Error('Unknown Gaussian conic encoding');
    if (tileStorage !== 'cpu' && tileStorage !== 'gpu') throw new Error('Unknown Gaussian tile storage');
    this.unsubscribe = context.subscribe(() => this.onContextStateChange());
  }

  get error(): unknown {
    return this.currentError;
  }

  get recordCount(): number {
    return this.source?.originalIds.length ?? 0;
  }

  /** Borrow the current record buffer for a draw. Restoration creates a new handle. */
  get activeSplatBuffer(): WebGLBuffer | undefined {
    return this.context.ready && !this.currentError ? this.splatBuffer : undefined;
  }

  /** Accept quadratic coefficients, then copy and encode for upload and context restoration. */
  update(upload: PackedGaussianRasterUpload): void {
    if (this.disposed || this.context.state === 'disposed') throw new Error('Gaussian upload buffers are disposed');
    this.applySource(cloneUpload(upload, this.conicEncoding));
  }

  /** Adopt uniquely-owned, pre-validated Cholesky records for zero-copy retention and GPU upload. */
  adoptOwnedCholesky(upload: PackedGaussianRasterUpload): void {
    if (this.disposed || this.context.state === 'disposed') throw new Error('Gaussian upload buffers are disposed');
    if (this.conicEncoding !== 'cholesky') throw new Error('Gaussian upload buffers require Cholesky conic encoding');
    if (upload.splatData.length !== upload.originalIds.length * GAUSSIAN_RASTER_UPLOAD_STRIDE) {
      throw new Error('Gaussian upload records have inconsistent lengths');
    }
    this.applySource(upload);
  }

  private applySource(source: PackedGaussianRasterUpload): void {
    this.source = source;
    this.currentError = undefined;
    if (this.gpuStorage && this.context.ready) {
      try {
        this.createOrUpdate();
      } catch (error) {
        this.currentError = error;
        this.deleteHandles();
        throw error;
      }
    }
  }

  /** Release the current CPU copy and GPU buffers while keeping this instance reusable. */
  clear(): void {
    if (this.disposed || this.context.state === 'disposed') throw new Error('Gaussian upload buffers are disposed');
    this.deleteHandles();
    this.source = undefined;
    this.currentError = undefined;
  }

  /** Current GPU handles. Returns undefined while lost, failed, empty or disposed. */
  snapshot(): GaussianUploadBufferSnapshot | undefined {
    const splatBuffer = this.activeSplatBuffer;
    if (!splatBuffer || !this.source) return undefined;
    return {
      conicEncoding: this.conicEncoding,
      recordCount: this.source.originalIds.length,
      splatBuffer,
      splatBytes: this.source.splatData.byteLength,
      splatCapacityBytes: this.splatCapacityBytes,
      ...(this.tileBuffer && { tileBuffer: this.tileBuffer }),
      tileBytes: this.source.tiles?.packed.byteLength ?? 0,
      tileCapacityBytes: this.tileCapacityBytes,
    };
  }

  /**
   * Exact bytes of this upload's copied TypedArrays and currently usable VBO capacities.
   *
   * CPU copies remain available across context loss for restoration. GPU capacities report
   * zero while unavailable, after clear, after a failed upload, or after dispose.
   */
  resourceStats(): GaussianUploadResourceStats {
    const source = this.source;
    const cpuSplatBytes = source?.splatData.byteLength ?? 0;
    const cpuOriginalIdBytes = source?.originalIds.byteLength ?? 0;
    const cpuTileBytes = source?.tiles?.packed.byteLength ?? 0;
    const gpuReady = this.activeSplatBuffer !== undefined;
    const gpuSplatCapacityBytes = gpuReady ? this.splatCapacityBytes : 0;
    const gpuTileCapacityBytes = gpuReady && this.tileBuffer ? this.tileCapacityBytes : 0;
    return {
      disposed: this.disposed,
      recordCount: source?.originalIds.length ?? 0,
      cpuSplatBytes,
      cpuOriginalIdBytes,
      cpuTileBytes,
      cpuBytes: cpuSplatBytes + cpuOriginalIdBytes + cpuTileBytes,
      gpuReady,
      gpuSplatCapacityBytes,
      gpuTileCapacityBytes,
      gpuBytes: gpuSplatCapacityBytes + gpuTileCapacityBytes,
    };
  }

  /** Tile metadata without exposing the internal offset/reference array. */
  tileLayout(): GaussianUploadTileLayout | undefined {
    const tiles = this.source?.tiles;
    if (!tiles) return undefined;
    const tileCount = tiles.columns * tiles.rows;
    return {
      tileSize: tiles.tileSize,
      columns: tiles.columns,
      rows: tiles.rows,
      referenceCount: tiles.packed.length - tileCount - 1,
    };
  }

  /** Iterates local IDs in their stored row-major tile order without sharing CPU storage. */
  forEachTileReference(callback: (column: number, row: number, tileSize: number, localId: number) => void): void {
    const tiles = this.source?.tiles;
    if (!tiles) throw new Error('Gaussian upload has no tile data');
    const tileCount = tiles.columns * tiles.rows;
    const referenceStart = tileCount + 1;
    for (let tile = 0; tile < tileCount; tile++) {
      const column = tile % tiles.columns, row = Math.floor(tile / tiles.columns);
      for (let reference = tiles.packed[tile]; reference < tiles.packed[tile + 1]; reference++) {
        callback(column, row, tiles.tileSize, tiles.packed[referenceStart + reference]);
      }
    }
  }

  /**
   * Iterates maximal contiguous local-ID runs in row-major tile order.
   * Optional pixel bounds are half-open and measured from the bottom left.
   *
   * A run is safe for one instanced draw because adjacent GPU records retain their
   * stored blending order. Non-contiguous IDs deliberately remain separate runs.
   */
  forEachTileBatch(
    callback: (column: number, row: number, tileSize: number, firstLocalId: number, count: number) => void,
    bounds?: { left: number; bottom: number; right: number; top: number },
  ): void {
    const tiles = this.source?.tiles;
    if (!tiles) throw new Error('Gaussian upload has no tile data');
    if (bounds && (bounds.right <= bounds.left || bounds.top <= bounds.bottom)) return;
    const { columns, rows, tileSize, packed } = tiles;
    const firstColumn = bounds ? Math.max(0, Math.floor(bounds.left / tileSize)) : 0;
    const endColumn = bounds ? Math.min(columns, Math.ceil(bounds.right / tileSize)) : columns;
    const firstRow = bounds ? Math.max(0, Math.floor(bounds.bottom / tileSize)) : 0;
    const endRow = bounds ? Math.min(rows, Math.ceil(bounds.top / tileSize)) : rows;
    const referenceStart = columns * rows + 1;
    for (let row = firstRow; row < endRow; row++) {
      for (let column = firstColumn; column < endColumn; column++) {
        const tile = row * columns + column;
        const begin = packed[tile], end = packed[tile + 1];
        if (begin === end) continue;
        let firstLocalId = packed[referenceStart + begin], count = 1;
        for (let reference = begin + 1; reference < end; reference++) {
          const localId = packed[referenceStart + reference];
          if (localId === firstLocalId + count) {
            count++;
            continue;
          }
          callback(column, row, tileSize, firstLocalId, count);
          firstLocalId = localId;
          count = 1;
        }
        callback(column, row, tileSize, firstLocalId, count);
      }
    }
  }

  /** Copy encoded 15-float records into 16-float RGBA32F texels without sharing CPU storage. */
  copySplatTexels(target: Float32Array): number {
    const count = this.recordCount;
    if (target.length < count * 16) throw new Error('Gaussian texel target buffer is too small');
    const splatData = this.source?.splatData;
    if (!splatData || count === 0) return 0;
    for (let index = 0, src = 0, dst = 0; index < count; index++, src += GAUSSIAN_RASTER_UPLOAD_STRIDE, dst += 16) {
      target[dst] = splatData[src];
      target[dst + 1] = splatData[src + 1];
      target[dst + 2] = splatData[src + 2];
      target[dst + 3] = splatData[src + 3];
      target[dst + 4] = splatData[src + 4];
      target[dst + 5] = splatData[src + 5];
      target[dst + 6] = splatData[src + 6];
      target[dst + 7] = splatData[src + 7];
      target[dst + 8] = splatData[src + 8];
      target[dst + 9] = splatData[src + 9];
      target[dst + 10] = splatData[src + 10];
      target[dst + 11] = splatData[src + 11];
      target[dst + 12] = splatData[src + 12];
      target[dst + 13] = splatData[src + 13];
      target[dst + 14] = splatData[src + 14];
      target[dst + 15] = 0;
    }
    return count;
  }

  /** Copy tile offsets and packed local IDs without sharing CPU storage. */
  copyTiles(offsets: Uint32Array, references: Uint32Array): void {
    const tiles = this.source?.tiles;
    if (!tiles) throw new Error('Gaussian upload has no tile data');
    const tileCount = tiles.columns * tiles.rows;
    const referenceStart = tileCount + 1;
    if (offsets.length < referenceStart || references.length < tiles.packed.length - referenceStart) {
      throw new Error('Gaussian tile target buffers are too small');
    }
    offsets.set(tiles.packed.subarray(0, referenceStart));
    references.set(tiles.packed.subarray(referenceStart));
  }

  private readonly onContextStateChange = (): void => {
    if (this.disposed || !this.context.ready) {
      this.clearHandles();
      return;
    }
    if (!this.gpuStorage || !this.source) return;
    try {
      this.createOrUpdate();
      this.currentError = undefined;
    } catch (error) {
      this.currentError = error;
      this.deleteHandles();
    }
  };

  private createOrUpdate(): void {
    this.context.assertReady();
    const source = this.source;
    if (!source) return;
    this.splatBuffer ??= this.allocateBuffer();
    this.splatCapacityBytes = this.upload(this.gl.ARRAY_BUFFER, this.splatBuffer, source.splatData, this.splatCapacityBytes);
    if (source.tiles && this.tileStorage === 'gpu') {
      this.tileBuffer ??= this.allocateBuffer();
      this.tileCapacityBytes = this.upload(this.gl.ELEMENT_ARRAY_BUFFER, this.tileBuffer, source.tiles.packed, this.tileCapacityBytes);
    } else if (this.tileBuffer) {
      this.gl.deleteBuffer(this.tileBuffer);
      this.tileBuffer = undefined;
      this.tileCapacityBytes = 0;
    }
  }

  private allocateBuffer(): WebGLBuffer {
    const buffer = this.gl.createBuffer();
    if (!buffer) throw new Error('Gaussian upload buffer allocation failed');
    return buffer;
  }

  private upload(target: number, buffer: WebGLBuffer, data: Float32Array | Uint32Array, capacityBytes: number): number {
    const binding = target === this.gl.ARRAY_BUFFER ? this.gl.ARRAY_BUFFER_BINDING : this.gl.ELEMENT_ARRAY_BUFFER_BINDING;
    const previous = this.gl.getParameter(binding) as WebGLBuffer | null;
    try {
      this.gl.bindBuffer(target, buffer);
      let expectedCapacity = capacityBytes;
      if (data.byteLength > capacityBytes) {
        this.gl.bufferData(target, data, this.gl.DYNAMIC_DRAW);
        expectedCapacity = data.byteLength;
      } else if (capacityBytes === 0) {
        this.gl.bufferData(target, data.byteLength, this.gl.DYNAMIC_DRAW);
        expectedCapacity = 0;
      } else if (data.byteLength) {
        this.gl.bufferSubData(target, 0, data);
      }
      const actualCapacity = this.gl.getBufferParameter(target, this.gl.BUFFER_SIZE);
      if (!Number.isSafeInteger(actualCapacity) || actualCapacity !== expectedCapacity) {
        throw new Error('Gaussian upload buffer storage allocation failed');
      }
      return expectedCapacity;
    } finally {
      this.gl.bindBuffer(target, previous);
    }
  }

  private clearHandles(): void {
    this.splatBuffer = undefined;
    this.tileBuffer = undefined;
    this.splatCapacityBytes = 0;
    this.tileCapacityBytes = 0;
  }

  private deleteHandles(): void {
    if (!this.gl.isContextLost()) {
      if (this.splatBuffer) this.gl.deleteBuffer(this.splatBuffer);
      if (this.tileBuffer) this.gl.deleteBuffer(this.tileBuffer);
    }
    this.clearHandles();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.deleteHandles();
    this.source = undefined;
    this.currentError = undefined;
  }
}
