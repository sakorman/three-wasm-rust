import { expect, test } from '@playwright/test';

test('empty Gaussian draws skip WebGL state and tile traversal', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#status')).toHaveText('引擎已就绪');
  const result = await page.evaluate(async () => {
    const { ContextLifecycle, GaussianRasterRenderer, packGaussianRasterUpload, prepareGaussianRaster } =
      await import('../../web/engine/index.ts');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const gl = canvas.getContext('webgl2', { antialias: false });
    if (!gl) throw new Error('WebGL2 unavailable');
    const lifecycle = new ContextLifecycle(gl), renderer = new GaussianRasterRenderer(gl, lifecycle);
    const options = { width: 32, height: 32, cutoff: .01 };
    const upload = packGaussianRasterUpload(prepareGaussianRaster({
      centers: Float32Array.of(0, 0, 2), covariances: Float32Array.of(.04, 0, 0, .04, 0, .04),
      opacities: Float32Array.of(.9), camera: { ...options, focalX: 24, focalY: 24,
        principalX: 16, principalY: 16, near: .1, far: 8 }, cutoff: options.cutoff, tileSize: 16,
    }));
    const calls = { getParameter: 0, isEnabled: 0, useProgram: 0, drawArraysInstanced: 0, batches: 0 };
    for (const name of ['getParameter', 'isEnabled', 'useProgram', 'drawArraysInstanced'] as const) {
      const method = gl[name].bind(gl) as (...args: unknown[]) => unknown;
      Object.defineProperty(gl, name, { value: (...args: unknown[]) => { calls[name]++; return method(...args); } });
    }
    const batches = renderer.uploads.forEachTileBatch.bind(renderer.uploads);
    renderer.uploads.forEachTileBatch = (...args) => { calls.batches++; batches(...args); };
    const measure = (draw: () => unknown) => {
      for (const key of Object.keys(calls) as (keyof typeof calls)[]) calls[key] = 0;
      draw();
      return { ...calls };
    };
    const pixels = () => {
      const rgba = new Uint8Array(32 * 32 * 4);
      gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      return rgba;
    };
    try {
      renderer.update({ splatData: new Float32Array(), originalIds: new Uint32Array() });
      gl.clearColor(.25, .5, .75, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const baseline = pixels();
      const full = measure(() => renderer.draw(options));
      const emptyTiles = { tileSize: 16, columns: 2, rows: 2, packed: new Uint32Array(5) };
      renderer.update({ ...upload, tiles: emptyTiles });
      let references: number | undefined;
      const tiled = measure(() => { references = renderer.drawTiles(options); });
      const unchanged = pixels().every((v, i) => v === baseline[i]);
      let badGrid = '';
      try { renderer.drawTiles({ ...options, width: 16 }); } catch (error) { badGrid = String(error); }
      renderer.update(upload);
      const visible = renderer.drawTiles(options);
      const changed = pixels().some((v, i) => v !== baseline[i]);
      renderer.clear();
      let cleared = '';
      try { renderer.draw(options); } catch (error) { cleared = String(error); }
      return { full, tiled, unchanged, references, visible, changed, badGrid, cleared, error: gl.getError() };
    } finally { renderer.dispose(); lifecycle.dispose(); }
  });
  const idle = { getParameter: 0, isEnabled: 0, useProgram: 0, drawArraysInstanced: 0, batches: 0 };
  expect({ full: result.full, tiled: result.tiled }).toEqual({ full: idle, tiled: idle });
  expect(result.references).toBe(0);
  expect(result.unchanged).toBe(true);
  expect(result.visible).toBeGreaterThan(0);
  expect(result.changed).toBe(true);
  expect(result.badGrid).toMatch(/grid/);
  expect(result.cleared).toMatch(/unavailable/);
  expect(result.error).toBe(0);
});
