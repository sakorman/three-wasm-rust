import { GaussianPlyScene } from '../../pkg/three_wasm_rust.js';
import type { ContextLifecycle } from './ContextLifecycle.ts';
import { GaussianRasterRenderer, type GaussianRasterRendererOptions } from './GaussianRasterRenderer.ts';
import { composeThreeModelToPositiveZCamera, GaussianPlyDecoder, modelCameraPositionFromThreeWorld } from './GaussianPly.ts';
import { checkGaussianTileSize, type PackedGaussianRasterUpload } from './gaussian.ts';
import type { GaussianPlyThreeCameraOptions } from './GaussianPly.ts';
import type { GaussianUploadResourceStats } from './GaussianUploadBuffers.ts';

export interface GaussianPlyRenderOptions extends Omit<GaussianPlyThreeCameraOptions, 'source'> {
  /** Disable the prepared CDF clip without rebuilding the view. Defaults to true. */
  applyClip?: boolean;
}

export interface GaussianPlyFrameStats {
  /** True when this frame prepared and uploaded a new camera view. */
  viewUpdated: boolean;
  recordCount: number;
  /** Submitted splat references; tiled draws can submit one record more than once. */
  submittedReferences: number;
}

export interface GaussianPlyResourceStats {
  sourceCount: number;
  /** Decoded model attributes retained by this owner, excluding the original PLY bytes. */
  sourceBytes: number;
  /** Reusable parser scratch retained between loads; cleared by `clear()` and `dispose()`. */
  decoderScratchBytes: number;
  upload: GaussianUploadResourceStats;
}

const EMPTY_F32 = new Float32Array(0);

function viewKey(options: GaussianPlyRenderOptions): number[] {
  const { camera, modelToWorld, threeWorldToView, threeCameraWorldPosition, clipPlane, tileSize } = options;
  if (modelToWorld.length !== 16 || threeWorldToView.length !== 16 || threeCameraWorldPosition.length !== 3
    || (clipPlane && clipPlane.normal.length !== 3)) throw new Error('Gaussian PLY camera arrays have invalid lengths');
  if (!Number.isSafeInteger(camera.width) || camera.width <= 0 || !Number.isSafeInteger(camera.height) || camera.height <= 0) {
    throw new Error('Gaussian PLY viewport must use positive safe integers');
  }
  if (tileSize !== undefined && (!Number.isSafeInteger(tileSize) || tileSize <= 0)) {
    throw new Error('Gaussian PLY tile size must be a positive safe integer');
  }
  return [
    ...modelToWorld, ...threeWorldToView, ...threeCameraWorldPosition,
    camera.focalX, camera.focalY, camera.principalX, camera.principalY,
    camera.near, camera.far, camera.width, camera.height,
    options.cutoff, options.filterVariance ?? 0, tileSize ?? 0,
    ...(clipPlane ? [1, ...clipPlane.normal, clipPlane.offset] : [0]),
  ];
}

/** Own one decoded PLY and reuse its prepared GPU view while model/camera inputs are unchanged. */
export class GaussianPlyRenderer {
  private readonly raster: GaussianRasterRenderer;
  private readonly decoder = new GaussianPlyDecoder();
  private scene: GaussianPlyScene | undefined;
  private sourceCount = 0;
  private sourceBytes = 0;
  private key: number[] | undefined;
  private disposed = false;

  constructor(readonly gl: WebGL2RenderingContext, readonly context: ContextLifecycle, options?: GaussianRasterRendererOptions) {
    this.raster = new GaussianRasterRenderer(gl, context, options);
  }

  get ready(): boolean {
    return !this.disposed && this.scene !== undefined && this.raster.ready;
  }

  get error(): unknown {
    return this.raster.error;
  }

  /** Decode before replacing the active model. Invalid files leave the current view intact. */
  loadPly(buffer: ArrayBuffer): void {
    this.assertActive();
    const source = this.decoder.decode(buffer);
    const nextScene = new GaussianPlyScene(
      source.centers,
      source.covariances,
      source.opacities,
      source.shCoefficients,
      source.shDegree,
    );
    this.raster.clear();
    this.scene?.free();
    this.scene = nextScene;
    this.sourceCount = source.opacities.length;
    this.sourceBytes = source.centers.byteLength + source.covariances.byteLength + source.opacities.byteLength
      + source.colors.byteLength + source.shCoefficients.byteLength;
    this.key = undefined;
  }

  /** Draw into the caller's target without clearing it or changing the loaded model. */
  render(options: GaussianPlyRenderOptions): GaussianPlyFrameStats {
    this.assertActive();
    this.context.assertReady();
    if (!this.scene) throw new Error('Gaussian PLY model is not loaded');
    const draw = { width: options.camera.width, height: options.camera.height, cutoff: options.cutoff, applyClip: options.applyClip };
    this.raster.validateDrawOptions(draw);
    const key = viewKey(options);
    const previousKey = this.key;
    const viewUpdated = !previousKey || key.length !== previousKey.length
      || key.some((value, index) => value !== previousKey[index]) || !this.raster.hasUploadedView;
    if (viewUpdated) {
      checkGaussianTileSize(options.tileSize, options.camera);
      const modelCameraPos = modelCameraPositionFromThreeWorld(options.modelToWorld, options.threeCameraWorldPosition);
      const worldToCamera = composeThreeModelToPositiveZCamera(options.modelToWorld, options.threeWorldToView);
      const view = this.scene.prepare_cholesky_upload(
        worldToCamera,
        modelCameraPos,
        options.cutoff,
        options.camera.focalX,
        options.camera.focalY,
        options.camera.principalX,
        options.camera.principalY,
        options.camera.near,
        options.camera.far,
        options.camera.width,
        options.camera.height,
        options.filterVariance ?? 0,
        options.clipPlane !== undefined,
        options.clipPlane?.normal ?? EMPTY_F32,
        options.clipPlane?.offset ?? 0,
        options.tileSize ?? 0,
      );
      let upload: PackedGaussianRasterUpload;
      try {
        const packedTiles = options.tileSize !== undefined ? view.take_tiles_packed() : undefined;
        upload = {
          splatData: view.take_splat_data(),
          originalIds: view.take_original_ids(),
          ...(packedTiles && options.tileSize !== undefined && {
            tiles: {
              tileSize: options.tileSize,
              columns: view.tile_columns(),
              rows: view.tile_rows(),
              packed: packedTiles,
            },
          }),
        };
      } finally {
        view.free();
      }
      // A failed upload retains its new recovery copy. Never reuse the old key after it.
      this.key = undefined;
      this.raster.updateOwnedCholesky(upload);
      this.key = key;
    }
    const recordCount = this.raster.recordCount;
    const submittedReferences = options.tileSize !== undefined ? this.raster.drawTiles(draw) : this.raster.draw(draw);
    return { viewUpdated, recordCount, submittedReferences };
  }

  resourceStats(): GaussianPlyResourceStats {
    return {
      sourceCount: this.sourceCount,
      sourceBytes: this.sourceBytes,
      decoderScratchBytes: this.decoder.scratchBytes,
      upload: this.raster.resourceStats(),
    };
  }

  clear(): void {
    this.assertActive();
    this.raster.clear();
    this.scene?.free();
    this.scene = undefined;
    this.sourceCount = 0;
    this.sourceBytes = 0;
    this.key = undefined;
    this.decoder.clear();
  }

  private assertActive(): void {
    if (this.disposed || this.context.state === 'disposed') throw new Error('Gaussian PLY renderer is disposed');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.raster.dispose();
    this.scene?.free();
    this.scene = undefined;
    this.sourceCount = 0;
    this.sourceBytes = 0;
    this.key = undefined;
    this.decoder.clear();
  }
}
