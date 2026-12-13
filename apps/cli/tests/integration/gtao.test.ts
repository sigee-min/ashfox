import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { buildSync } from 'esbuild';
import { ChromeRenderer } from '../../src/observe/chrome';

type Three = typeof import('three');
type Fixture = {
  width: number;
  height: number;
  scale: number;
  reversed: boolean;
  shape: 'flat' | 'row' | 'column' | 'contact' | 'silhouette' | 'sky';
};

// A plane has affine device depth. The sloping fixtures use the Thornhold
// projection and cross the sampling boundary at bottom-origin AO row 39.
function planeDistance({ shape, width, height }: Fixture, x: number, y: number) {
  if (shape === 'row' || shape === 'column') {
    const position = shape === 'row' ? y / height : x / width;
    return 1.3 / Math.max(0.015, (1 - 2 * position) * 0.624869 + 0.0205);
  }
  if (x < width / 2 && shape === 'contact') return 2.88;
  if (x < width / 2 && shape === 'silhouette') return 1;
  return 3;
}

// Only the expected center texels are sky. Sampling the other side of a tie
// or assuming an exact scale on an odd target will produce a nonzero normal.
function markCenters(data: Float32Array, { width, height, scale, reversed }: Fixture) {
  const w = Math.floor(width / scale);
  const h = Math.floor(height / scale);
  for (let y = 0; y < h; y++) {
    const row = Math.floor(((y + 0.5) * height) / h);
    for (let x = 0; x < w; x++) {
      const col = Math.floor(((x + 0.5) * width) / w);
      data[row * width + col] = reversed ? 0 : 1;
    }
  }
}

function depths(fixture: Fixture) {
  const { width, height, reversed, shape } = fixture;
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) {
    const x = (i % width) + 0.5;
    const y = Math.floor(i / width) + 0.5;
    const distance = planeDistance(fixture, x, y);
    const z = (1 / distance - 1 / 7200) / (2 - 1 / 7200);
    data[i] = reversed ? z : 1 - z;
  }
  if (shape === 'sky') markCenters(data, fixture);
  return data;
}

function measure(values: Float32Array, width: number, height: number) {
  let min = 1;
  let minNormal = 1;
  let maxNormal = 0;
  let max = 0;
  let trough = 0;
  let contact = 1;
  for (let i = 0; i < width * height; i++) {
    const k = i * 4 + 3;
    const v = values[k];
    const length = Math.hypot(values[k - 3], values[k - 2], values[k - 1]);
    if (!Number.isFinite(length)) throw Error('Non-finite GTAO normal');
    maxNormal = Math.max(length, maxNormal);
    minNormal = Math.min(length, minNormal);
    if (!Number.isFinite(v)) throw Error('Non-finite GTAO visibility');
    min = Math.min(min, v);
    max = Math.max(max, v);
    const x = i % width;
    const y = Math.floor(i / width);
    if (x >= width / 2 && x < width / 2 + 3 && y === Math.floor(height / 2))
      contact = Math.min(contact, v);
    if (x < 10 || y < 10 || x >= width - 10 || y >= height - 10) continue;
    for (const step of [4, 4 * width]) {
      trough = Math.max(trough, Math.min(values[k - step], values[k + step]) - v);
    }
  }
  return { min, max, trough, contact, minNormal, maxNormal };
}

function render(
  T: Three,
  renderer: import('three').WebGLRenderer,
  shaders: string[],
  fixture: Fixture,
) {
  const { width, height, scale, reversed } = fixture;
  const w = Math.max(1, Math.floor(width / scale));
  const h = Math.max(1, Math.floor(height / scale));
  const texture = new T.DataTexture(depths(fixture), width, height, T.RedFormat, T.FloatType);
  texture.needsUpdate = true;
  const target = new T.WebGLRenderTarget(w, h, {
    type: T.FloatType,
    depthBuffer: false,
  });
  const camera = new T.PerspectiveCamera(64, width / height, 0.5, 7200);
  const inverse = camera.projectionMatrixInverse;
  if (reversed) {
    // Convert [1,0] reversed depth to the standard [-1,1] clip range.
    inverse.multiply(new T.Matrix4().makeScale(1, 1, -2).setPosition(0, 0, 1));
  }
  const material = new T.ShaderMaterial({
    vertexShader: shaders[0],
    fragmentShader: shaders[1],
    defines: { ASHFOX_GTAO_STEPS: scale === 4 ? 2 : 4 },
    uniforms: {
      tSceneDepth: { value: texture },
      uPostProjectionInverse: { value: inverse },
      uReversedPostDepth: { value: reversed },
      uDepthTexel: { value: new T.Vector2(1 / width, 1 / height) },
      uGtaoTexel: { value: new T.Vector2(1 / w, 1 / h) },
    },
  });
  const triangle = new T.BufferGeometry();
  triangle.setAttribute(
    'position',
    new T.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
  );
  triangle.setAttribute('uv', new T.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  const mesh = new T.Mesh(triangle, material);
  try {
    renderer.setRenderTarget(target);
    renderer.render(mesh, new T.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    const values = new Float32Array(w * h * 4);
    renderer.readRenderTargetPixels(target, 0, 0, w, h, values);
    return measure(values, w, h);
  } finally {
    renderer.setRenderTarget(null);
    triangle.dispose();
    material.dispose();
    target.dispose();
    texture.dispose();
  }
}

async function verify(browser: ChromeRenderer, fixture: Fixture) {
  const result = (await browser.evaluate('run(' + JSON.stringify(fixture) + ')')) as ReturnType<
    typeof render
  >;
  const message = JSON.stringify({ fixture, result });
  assert.ok(result.min >= 0 && result.max <= 1, message);
  if (fixture.shape !== 'sky' && fixture.width > 1) assert.ok(result.minNormal > 0.99, message);
  if (fixture.shape === 'sky') assert.equal(result.maxNormal, 0, message);
  if (fixture.shape === 'silhouette') assert.ok(result.contact > 0.99, message);
  if (fixture.shape === 'contact') assert.ok(result.contact < 0.95, message);
  else {
    assert.ok(result.min > 0.85, message);
    assert.ok(result.trough < 0.01, message);
    if (fixture.shape === 'sky' || fixture.width === 1) assert.equal(result.min, 1, message);
  }
}

async function verifyFixtures(browser: ChromeRenderer) {
  for (const reversed of [false, true]) {
    for (const [width, height, scale] of [
      [960, 600, 2],
      [601, 961, 4],
      [127, 95, 1],
      [1, 7, 2],
    ]) {
      for (const shape of ['flat', 'row', 'column'] as const)
        await verify(browser, { width, height, scale, shape, reversed });
    }
    for (const [width, height, scale] of [
      [960, 600, 2],
      [601, 961, 4],
    ])
      await verify(browser, { width, height, scale, shape: 'sky', reversed });
    for (const shape of ['contact', 'silhouette'] as const)
      await verify(browser, {
        width: 321,
        height: 241,
        scale: 2,
        shape,
        reversed,
      });
  }
}

it('keeps GTAO planes smooth across depth texels and occludes only nearby contacts', async () => {
  const dir = path.resolve(
    __dirname,
    '../../../../packages/library/sdk/three/adapters/v185/shaders',
  );
  const shaders = ['worldGrade.vert.glsl', 'worldGtao.frag.glsl'].map((file) =>
    fs.readFileSync(path.join(dir, file), 'utf8'),
  );
  // Read the reconstructed normal in the unused RGB channels without touching visibility.
  shaders[1] = shaders[1].replace(/}\s*$/, 'gl_FragColor.rgb = n; }');
  const bundle = buildSync({
    stdin: {
      contents: `import * as T from 'three';
        ${planeDistance}
        ${markCenters}
        ${depths}
        ${measure}
        ${render}
        const renderer = new T.WebGLRenderer();
        renderer.debug.onShaderError = (gl, program, vert, frag) => { throw Error(gl.getShaderInfoLog(frag)); };
        globalThis.dispose = () => { renderer.dispose(); renderer.forceContextLoss(); };
        globalThis.run = fixture => render(T, renderer, ${JSON.stringify(shaders)}, fixture);`,
      resolveDir: __dirname,
    },
    bundle: true,
    write: false,
    platform: 'browser',
  });
  const globals = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const previous = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  try {
    globals.ASHFOX_OBSERVER_BUNDLE = bundle.outputFiles[0].text;
    await browser.start();
    try {
      await verifyFixtures(browser);
    } finally {
      await browser.evaluate('dispose()');
    }
  } finally {
    if (previous === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previous;
    await browser.close();
  }
});
