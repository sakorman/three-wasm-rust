import { test, expect } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

for (const tiled of [false, true]) {
  test(`Gaussian compositing isolates and restores RGB/alpha equations (${tiled ? 'tiles' : 'full, indexed blending unavailable'})`, async ({ page }, info) => {
    await page.goto('/');
    await expect(page.locator('#status')).toHaveText('引擎已就绪');
    await page.getByRole('button', { name: '暂停动画' }).click();
    const result = await page.evaluate(async (tiled) => {
      const { ContextLifecycle, GaussianRasterRenderer } = await import('../../web/engine/index.ts');
      const width = 32, height = 32;
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      const gl = canvas.getContext('webgl2', { antialias: false, alpha: true });
      if (!gl) throw new Error('WebGL2 unavailable');
      if (!tiled) {
        const getExtension = gl.getExtension.bind(gl);
        Object.defineProperty(gl, 'getExtension', { value: (name: string) =>
          name === 'OES_draw_buffers_indexed' ? null : getExtension(name) });
      }
      const lifecycle = new ContextLifecycle(gl), renderer = new GaussianRasterRenderer(gl, lifecycle);
      const record = (color: number[]) => [16.5, 16.5, 12, 12, .04, 0, .04, .5, 0, 0, 0, 0, ...color];
      const readBlendState = () => ({
        enabled: gl.isEnabled(gl.BLEND),
        rasterizerDiscard: gl.isEnabled(gl.RASTERIZER_DISCARD),
        equations: [gl.getParameter(gl.BLEND_EQUATION_RGB), gl.getParameter(gl.BLEND_EQUATION_ALPHA)] as number[],
        factors: [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map((name) => gl.getParameter(name) as number),
      });
      const draw = () => tiled
        ? renderer.drawTiles({ width, height, cutoff: .01, applyClip: false })
        : renderer.draw({ width, height, cutoff: .01, applyClip: false });
      const render = () => {
        // Keep the target clear independent from the caller's rasterizer state so
        // the comparison isolates the renderer pass itself.
        const discard = gl.isEnabled(gl.RASTERIZER_DISCARD);
        if (discard) gl.disable(gl.RASTERIZER_DISCARD);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        if (discard) gl.enable(gl.RASTERIZER_DISCARD);
        draw();
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels;
      };
      const difference = (a: Uint8Array, b: Uint8Array) => a.reduce((count, value, index) => count + Number(value !== b[index]), 0);
      const nativeDraw = gl.drawArraysInstanced.bind(gl);
      let failNextDraw = false;
      Object.defineProperty(gl, 'drawArraysInstanced', { value: (...args: Parameters<WebGL2RenderingContext['drawArraysInstanced']>) => {
        if (failNextDraw) { failNextDraw = false; throw new Error('Injected draw failure'); }
        nativeDraw(...args);
      } });
      try {
        renderer.update({
          splatData: new Float32Array([...record([1, 0, 0]), ...record([0, 1, 0])]),
          originalIds: new Uint32Array([7, 3]),
          tiles: { tileSize: 16, columns: 2, rows: 2, packed: new Uint32Array([0, 2, 4, 6, 8, 0, 1, 0, 1, 0, 1, 0, 1]) },
        });
        const baseline = render();
        const center = Array.from(baseline.slice((16 * width + 16) * 4, (16 * width + 16) * 4 + 4));
        const cases = [
          [gl.FUNC_SUBTRACT, gl.FUNC_REVERSE_SUBTRACT],
          [gl.FUNC_REVERSE_SUBTRACT, gl.FUNC_ADD],
          [gl.FUNC_ADD, gl.FUNC_SUBTRACT],
          [gl.MIN, gl.MAX],
          [gl.MAX, gl.MIN],
        ].map(([rgb, alpha], index) => {
          if (index % 2) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
          gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_DST_ALPHA, gl.ZERO, gl.ONE);
          gl.blendEquationSeparate(rgb, alpha);
          const before = readBlendState();
          const pixels = render();
          return { before, after: readBlendState(), differingChannels: difference(baseline, pixels) };
        });
        gl.enable(gl.RASTERIZER_DISCARD);
        const beforeDiscard = readBlendState();
        const discardPixels = render();
        const afterDiscard = readBlendState();
        const beforeFailure = readBlendState();
        failNextDraw = true;
        let failure = '';
        try { draw(); } catch (error) { failure = String(error); }
        const afterFailure = readBlendState();
        const retryDifference = difference(baseline, render());
        return { center, cases, beforeDiscard, afterDiscard,
          discardDifference: difference(baseline, discardPixels), beforeFailure, afterFailure, failure, retryDifference, error: gl.getError() };
      } finally { renderer.dispose(); lifecycle.dispose(); }
    }, tiled);
    const path = info.outputPath('gaussian-blending.json');
    await writeFile(path, JSON.stringify(result, null, 2));
    await info.attach('gaussian-blending.json', { path, contentType: 'application/json' });
    // Red at alpha 0.5, then green at alpha 0.5: premultiplied RGBA = [0.25, 0.5, 0, 0.75].
    for (const [index, expected] of [64, 128, 0, 191].entries()) {
      expect(Math.abs(result.center[index] - expected)).toBeLessThanOrEqual(1);
    }
    expect(result.cases.map((entry) => entry.differingChannels)).toEqual([0, 0, 0, 0, 0]);
    for (const entry of result.cases) expect(entry.after).toEqual(entry.before);
    expect(result.afterDiscard).toEqual(result.beforeDiscard);
    expect(result.beforeDiscard.rasterizerDiscard).toBe(true);
    expect(result.discardDifference).toBe(0);
    expect(result.failure).toContain('Injected draw failure');
    expect(result.afterFailure).toEqual(result.beforeFailure);
    expect(result.retryDifference).toBe(0);
    expect(result.error).toBe(0);
  });
}

test('Gaussian draws preserve blending on the next pass at color attachment 1', async ({ page }, info) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { ContextLifecycle, GaussianRasterRenderer } = await import('../../web/engine/index.ts');
    const gl = document.createElement('canvas').getContext('webgl2', { antialias: false });
    if (!gl) throw new Error('WebGL2 unavailable');
    const indexed = gl.getExtension('OES_draw_buffers_indexed');
    if (!indexed) return null;
    const lifecycle = new ContextLifecycle(gl), renderer = new GaussianRasterRenderer(gl, lifecycle);
    const fbo = gl.createFramebuffer(), color = gl.createRenderbuffer(), probe = gl.createProgram();
    if (!fbo || !color || !probe) throw new Error('Probe resources unavailable');
    try {
      for (const [type, source] of [
        [gl.VERTEX_SHADER, '#version 300 es\nvoid main() { gl_Position = vec4(0, 0, 0, 1); gl_PointSize = 1.0; }'],
        [gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float; layout(location=1) out vec4 color; void main() { color = vec4(.25, 0, .25, .25); }'],
      ] as const) {
        const shader = gl.createShader(type);
        if (!shader) throw new Error('Probe shader unavailable');
        gl.shaderSource(shader, source); gl.compileShader(shader);
        gl.attachShader(probe, shader); gl.deleteShader(shader);
      }
      gl.linkProgram(probe);
      if (!gl.getProgramParameter(probe, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(probe) ?? 'Probe link failed');
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.bindRenderbuffer(gl.RENDERBUFFER, color);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.RENDERBUFFER, color);
      gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1]); gl.readBuffer(gl.COLOR_ATTACHMENT1);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete probe framebuffer');
      const probePixel = () => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.viewport(0, 0, 1, 1);
        gl.clearColor(.25, .25, .25, .75); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(probe); gl.drawArrays(gl.POINTS, 0, 1);
        const pixel = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return Array.from(pixel);
      };
      renderer.update({
        splatData: new Float32Array([8, 8, 5, 5, .1, 0, .1, .5, 0, 0, 0, 0, 1, 1, 1]),
        originalIds: new Uint32Array([0]),
        tiles: { tileSize: 16, columns: 1, rows: 1, packed: new Uint32Array([0, 1, 0]) },
      });
      const nativeDraw = gl.drawArraysInstanced.bind(gl);
      let fail = false;
      Object.defineProperty(gl, 'drawArraysInstanced', { value: (...args: Parameters<typeof nativeDraw>) => {
        nativeDraw(...args);
        if (fail) throw new Error('Injected draw failure');
      } });
      const cases = [];
      const options = { width: 16, height: 16, cutoff: .01 };
      const readSecondary = () => ({
        parameters: [gl.BLEND_EQUATION_RGB, gl.BLEND_EQUATION_ALPHA, gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB,
          gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map(parameter => gl.getIndexedParameter(parameter, 1) as number),
        pixel: probePixel(),
      });
      for (const tiled of [false, true]) for (const injectFailure of [false, true]) {
        indexed.enableiOES(gl.BLEND, 1);
        indexed.blendFuncSeparateiOES(1, gl.ONE, gl.ONE, gl.ONE, gl.ONE);
        indexed.blendEquationSeparateiOES(1, gl.FUNC_ADD, gl.FUNC_REVERSE_SUBTRACT);
        const before = readSecondary();
        fail = injectFailure;
        let failure = '';
        try { if (tiled) renderer.drawTiles(options); else renderer.draw(options); }
        catch (error) { failure = String(error); }
        cases.push({ tiled, injectFailure, before, after: readSecondary(), failure });
      }
      return { cases, error: gl.getError() };
    } finally {
      gl.useProgram(null); gl.deleteProgram(probe); gl.deleteFramebuffer(fbo); gl.deleteRenderbuffer(color);
      renderer.dispose(); lifecycle.dispose();
    }
  });
  test.skip(result === null, 'OES_draw_buffers_indexed unavailable');
  if (!result) return;
  await info.attach('gaussian-indexed-blending.json', { body: JSON.stringify(result), contentType: 'application/json' });
  expect(result.error).toBe(0);
  for (const entry of result.cases) {
    expect(entry.failure).toBe(entry.injectFailure ? 'Error: Injected draw failure' : '');
    for (const [i, channel] of [128, 64, 128, 128].entries()) expect(Math.abs(entry.before.pixel[i] - channel)).toBeLessThanOrEqual(1);
    expect(entry.after).toEqual(entry.before);
  }
});
