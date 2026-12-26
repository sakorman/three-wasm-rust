import { test, expect } from '@playwright/test';

test('GPU-indirect tile submission matches CPU raster pixels and survives resize, scissor, and context recovery', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#status')).toHaveText('引擎已就绪');
  await page.getByRole('button', { name: '暂停动画' }).click();
  const result = await page.evaluate(async () => {
    const {
      ContextLifecycle,
      GaussianPlyRenderer,
      GaussianRasterRenderer,
      packGaussianRasterUpload,
      prepareGaussianRaster,
    } = await import('../../web/engine/index.ts');
    const width = 256, height = 192, tileSize = 32, cutoff = 0.01;
    const makeUpload = (count: number, tiled = true) => {
      const centers = new Float32Array(count * 3);
      const covariances = new Float32Array(count * 6);
      const opacities = new Float32Array(count);
      const colors = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        centers[i * 3] = ((i * 73) % 101 - 50) / 45;
        centers[i * 3 + 1] = ((i * 47) % 79 - 39) / 45;
        centers[i * 3 + 2] = 2.0 + ((i * 19) % 83) / 25;
        covariances.set([0.0025, 0.0003, 0, 0.003, 0, 0.002], i * 6);
        opacities[i] = 0.6;
        colors.set([0.2 + (i % 5) * 0.15, 0.45, 0.8 - (i % 4) * 0.15], i * 3);
      }
      return packGaussianRasterUpload(prepareGaussianRaster({
        centers,
        covariances,
        opacities,
        colors,
        cutoff,
        camera: { focalX: 140, focalY: 140, principalX: 128, principalY: 96, near: 0.1, far: 100, width, height },
        filterVariance: 0.3,
        clipPlane: { normal: new Float32Array([0.15, -0.1, -1]), offset: -2.4 },
        ...(tiled && { tileSize }),
      }));
    };

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: true });
    if (!gl) throw new Error('WebGL2 unavailable');
    const loseExt = gl.getExtension('WEBGL_lose_context');
    if (!loseExt) throw new Error('WEBGL_lose_context unavailable');

    let draws = 0;
    const origDraw = gl.drawArraysInstanced.bind(gl);
    gl.drawArraysInstanced = (...args: Parameters<typeof origDraw>) => {
      draws++;
      return origDraw(...args);
    };

    const lifecycle = new ContextLifecycle(gl);
    const cpu = new GaussianRasterRenderer(gl, lifecycle, { tileSubmission: 'cpu' });
    const gpu = new GaussianRasterRenderer(gl, lifecycle, { tileSubmission: 'gpu-indirect' });
    const readPixels = () => {
      const px = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const diffCount = (a: Uint8Array, b: Uint8Array) => {
      let diff = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
      return diff;
    };
    const event = (name: string, action: () => void) => new Promise<void>(resolve => {
      canvas.addEventListener(name, () => setTimeout(resolve, 0), { once: true });
      action();
    });

    try {
      // Sparse non-contiguous upload (> 1024 records to exercise multi-row RGBA32F texture layout)
      const large = makeUpload(1400);
      cpu.update(large);
      gpu.update(large);

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      draws = 0;
      const cpuRefs = cpu.drawTiles({ width, height, cutoff, applyClip: true });
      const cpuDraws = draws;
      const cpuPixels = readPixels();

      gl.clear(gl.COLOR_BUFFER_BIT);
      draws = 0;
      const gpuRefs = gpu.drawTiles({ width, height, cutoff, applyClip: true });
      const gpuDraws = draws;
      const gpuPixels = readPixels();

      gl.clear(gl.COLOR_BUFFER_BIT);
      gpu.draw({ width, height, cutoff, applyClip: true });
      const gpuFullPixels = readPixels();

      // Custom caller texture/unpack state must be preserved around update + drawTiles
      const callerTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, callerTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(32, 16, 128, 96);

      const smaller = makeUpload(400);
      cpu.update(smaller);
      gpu.update(smaller);
      const reusedStats = gpu.resourceStats();

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      cpu.drawTiles({ width, height, cutoff, applyClip: false });
      const cpuScissorPixels = readPixels();

      gl.clear(gl.COLOR_BUFFER_BIT);
      gpu.drawTiles({ width, height, cutoff, applyClip: false });
      const gpuScissorPixels = readPixels();

      const preservedTexUnit = gl.getParameter(gl.ACTIVE_TEXTURE) === gl.TEXTURE2;
      const preservedTexBinding = gl.getParameter(gl.TEXTURE_BINDING_2D) === callerTex;
      const preservedFlipY = Boolean(gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL));
      const preservedScissor = Array.from(gl.getParameter(gl.SCISSOR_BOX) as Int32Array);
      gl.disable(gl.SCISSOR_TEST);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      if (callerTex) gl.deleteTexture(callerTex);

      // Untiled update deletes indirect tile buffer while full draw keeps exact pixels
      const untiled = makeUpload(300, false);
      gpu.update(untiled);
      const untiledStats = gpu.resourceStats();
      gl.clear(gl.COLOR_BUFFER_BIT);
      gpu.draw({ width, height, cutoff, applyClip: true });
      const gpuUntiledPixels = readPixels();
      cpu.update(untiled);
      gl.clear(gl.COLOR_BUFFER_BIT);
      cpu.draw({ width, height, cutoff, applyClip: true });
      const cpuUntiledPixels = readPixels();

      // Context loss and restore on tiled gpu-indirect view
      gpu.update(large);
      await event('webglcontextlost', () => loseExt.loseContext());
      const lostStats = gpu.resourceStats();
      const lostHasView = gpu.hasUploadedView;
      await event('webglcontextrestored', () => loseExt.restoreContext());
      const restoredStats = gpu.resourceStats();
      gl.clear(gl.COLOR_BUFFER_BIT);
      gpu.drawTiles({ width, height, cutoff, applyClip: true });
      const restoredPixels = readPixels();

      // clear() releases GPU storage and does not resurrect after restore
      gpu.clear();
      const clearedStats = gpu.resourceStats();
      await event('webglcontextlost', () => loseExt.loseContext());
      await event('webglcontextrestored', () => loseExt.restoreContext());
      const restoredAfterClear = gpu.resourceStats();

      // GaussianPlyRenderer forwards tileSubmission option cleanly
      const plyGpu = new GaussianPlyRenderer(gl, lifecycle, { tileSubmission: 'gpu-indirect' });
      plyGpu.dispose();

      return {
        cpuRefs,
        gpuRefs,
        cpuDraws,
        gpuDraws,
        tiledDiff: diffCount(cpuPixels, gpuPixels),
        fullDiff: diffCount(cpuPixels, gpuFullPixels),
        scissorDiff: diffCount(cpuScissorPixels, gpuScissorPixels),
        untiledDiff: diffCount(cpuUntiledPixels, gpuUntiledPixels),
        restoredDiff: diffCount(cpuPixels, restoredPixels),
        reusedStats,
        untiledStats,
        lostStats,
        lostHasView,
        restoredStats,
        clearedStats,
        restoredAfterClear,
        preservedTexUnit,
        preservedTexBinding,
        preservedFlipY,
        preservedScissor,
        snapshotIsUndefined: gpu.snapshot() === undefined,
        glError: gl.getError(),
      };
    } finally {
      cpu.dispose();
      gpu.dispose();
      lifecycle.dispose();
    }
  });

  expect(result.glError).toBe(0);
  expect(result.cpuRefs).toBe(result.gpuRefs);
  expect(result.gpuDraws).toBeLessThan(result.cpuDraws);
  expect(result.gpuDraws).toBeLessThanOrEqual(48);
  expect(result.tiledDiff).toBe(0);
  expect(result.fullDiff).toBe(0);
  expect(result.scissorDiff).toBe(0);
  expect(result.untiledDiff).toBe(0);
  expect(result.restoredDiff).toBe(0);
  expect(result.snapshotIsUndefined).toBe(true);
  expect(result.untiledStats.gpuTileCapacityBytes).toBe(0);
  expect(result.lostStats.gpuBytes).toBe(0);
  expect(result.lostHasView).toBe(false);
  expect(result.restoredStats.gpuReady).toBe(true);
  expect(result.restoredStats.gpuBytes).toBeGreaterThan(0);
  expect(result.clearedStats.gpuBytes).toBe(0);
  expect(result.restoredAfterClear.gpuBytes).toBe(0);
  expect(result.preservedTexUnit).toBe(true);
  expect(result.preservedTexBinding).toBe(true);
  expect(result.preservedFlipY).toBe(true);
  expect(result.preservedScissor).toEqual([32, 16, 128, 96]);
});
