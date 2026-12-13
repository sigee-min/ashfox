import { presetLook } from '../../src/observe/studioLook';
const studio = { look: presetLook('sunlit_voxel'), quality: 'high', backdrop: 'sky' } as const;
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { compileModelGlbBytes } from '@ashfox/engine-core';
import { Group, PerspectiveCamera, Scene, Vector3 } from 'three';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { VALID_ASSET_SOURCE } from '../../../../packages/engine-core/tests/program/asset/fixture';
import { GifFrameRecorder } from '../../../../packages/render-core/src/capture/gifRecorder';
import {
  compileModelGlbScene,
  type GlbModelHandle,
} from '../../../../packages/render-core/src/glbModel';
import {
  isThreeMesh,
  isThreeStandardMaterial,
} from '../../../../packages/render-core/src/threeGuards';

type BuildGifModule = typeof import('../../../../packages/render-core/src/capture/renderBuildGif');
const renderPath = require.resolve('../../../../packages/render-core/src/capture/renderBuildGif');
const modelPath = require.resolve('../../../../packages/render-core/src/glbModel');
const surfacePath =
  require.resolve('../../../../packages/render-core/src/capture/gifCaptureSurface');
const abortPath = require.resolve('../../../../packages/render-core/src/captureAbort');
const environmentPath = require.resolve('../../../../packages/render-core/src/viewportEnvironment');

const loadRenderer = (
  compile: typeof compileModelGlbScene,
  surface: { scene: Scene; dispose(): void },
  encodeFrame: () => void = () => assert.fail('partial load reached frame recording'),
) => {
  const bytes = new Uint8Array([1]);
  const stubs = [
    [modelPath, { compileModelGlbScene: compile }],
    [
      surfacePath,
      {
        createGifCaptureSurface: () => Object.assign(surface, { environment: { prepare() {} } }),
        disposeGifCaptureSurface: (disposed: typeof surface) => {
          assert.equal(disposed, surface);
          surface.dispose();
        },
        encodeGifSurfaceFrame: encodeFrame,
        finishGifCaptureSurface: () => bytes,
      },
    ],
    [abortPath, { yieldCaptureFrame: async () => {} }],
    [
      environmentPath,
      {
        createGroundContactShadow: () => ({ object: new Group(), dispose() {} }),
        fitDirectionalShadowBounds() {},
      },
    ],
  ] as const;
  const restore = stubs.map(([path, exports]) => {
    require(path);
    const entry = require.cache[path]!;
    const original = entry.exports;
    entry.exports = exports;
    return () => {
      entry.exports = original;
    };
  });
  const originalRenderer = require.cache[renderPath];
  // Load the real renderer with stubs, then restore the shared test worker's cache.
  delete require.cache[renderPath];
  try {
    const { renderBuildGif }: BuildGifModule = require(renderPath);
    return renderBuildGif;
  } finally {
    for (const reset of restore) reset();
    if (originalRenderer) require.cache[renderPath] = originalRenderer;
    else delete require.cache[renderPath];
  }
};

const deferredModel = () => {
  let resolve!: (handle: GlbModelHandle) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<GlbModelHandle>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
};

const verifyPartialLoad = async (texturedFails: boolean, failureFirst: boolean) => {
  const neutral = deferredModel();
  const textured = deferredModel();
  const [failed, acquired] = texturedFails ? [textured, neutral] : [neutral, textured];
  const error = new Error('model load failed');
  const root = new Group();
  let modelDisposals = 0;
  let surfaceDisposals = 0;
  const handle: GlbModelHandle = {
    root,
    look: studio.look,
    gltfRoot: root,
    selectable: [],
    objectsByAshfoxId: new Map(),
    clips: [],
    poseAt: () => assert.fail('partial load reached frame recording'),
    dispose: () => modelDisposals++,
  };
  const renderBuildGif = loadRenderer(
    async () => (options) => (options.showTextures ? textured.promise : neutral.promise),
    { scene: new Scene(), dispose: () => surfaceDisposals++ },
  );
  const rejected = assert.rejects(
    renderBuildGif({
      document: exportProject().document,
      cameraMode: 'front',
      studio,
    }),
    (reason: unknown) => reason === error,
  );
  if (failureFirst) {
    failed.reject(error);
    await setImmediate();
    acquired.resolve(handle);
  } else {
    acquired.resolve(handle);
    await setImmediate();
    failed.reject(error);
  }
  await rejected;
  assert.equal(modelDisposals, 1, 'surviving model disposal');
  assert.equal(surfaceDisposals, 1, 'capture surface disposal');
};

for (const texturedFails of [false, true]) {
  for (const failureFirst of [false, true]) {
    const model = texturedFails ? 'textured' : 'neutral';
    const order = failureFirst ? 'before' : 'after';
    test(`disposes build GIF resources when ${model} rejects ${order} its sibling fulfills`, () =>
      verifyPartialLoad(texturedFails, failureFirst));
  }
}

const firstStandardMaterial = (handle: GlbModelHandle) => {
  const mesh = handle.selectable.find(isThreeMesh);
  assert.ok(mesh);
  const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  assert.ok(material && isThreeStandardMaterial(material));
  return material;
};

test('headless model loads retain embedded GLB texture bindings', async () => {
  const load = await compileModelGlbScene(exportProject().document);
  const handle = await load({ showTextures: true });
  try {
    assert.ok(firstStandardMaterial(handle).map?.isTexture);
  } finally {
    handle.dispose();
  }
});

test('build GIF compiles once and reveals independent clay and textured parts', async (t) => {
  const source = VALID_ASSET_SOURCE.replace(
    'cube torso {',
    'cube head { origin = (-2u, 4u, -2u); size = (4u, 4u, 4u); surface = skin.body; } cube torso {',
  );
  const { document } = exportProject(source);
  const parts = Object.values(document.scene.nodes).filter((node) => node.kind === 'cube');
  assert.equal(parts.length, 2);

  const engine: {
    compileModelGlbBytes: typeof compileModelGlbBytes;
  } = require('@ashfox/engine-core');
  const compileModel = engine.compileModelGlbBytes;
  let compileCount = 0;
  engine.compileModelGlbBytes = (...args) => {
    compileCount++;
    return compileModel(...args);
  };
  const originalBitmapLoader = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  globalThis.createImageBitmap = async () => ({ width: 16, height: 8, close() {} });
  t.after(() => {
    engine.compileModelGlbBytes = compileModel;
    if (originalBitmapLoader) {
      Object.defineProperty(globalThis, 'createImageBitmap', originalBitmapLoader);
    } else {
      Reflect.deleteProperty(globalThis, 'createImageBitmap');
    }
  });

  const scene = new Scene();
  const surface = {
    scene,
    camera: new PerspectiveCamera(),
    focusTarget: new Vector3(),
    forward: document.settings.forward,
    width: 640,
    height: 360,
    dispose: () => assert.equal(scene.children.length, 0),
  };
  const variants = new Map<boolean, GlbModelHandle>();
  const visibility = (handle: GlbModelHandle): string =>
    parts
      .map(({ id }) => {
        const part = handle.objectsByAshfoxId.get(id);
        assert.ok(part);
        return part.visible ? '1' : '0';
      })
      .join('');
  const states: string[] = [];
  const render = loadRenderer(
    async (...args) => {
      const load = await compileModelGlbScene(...args);
      return async (options) => {
        const handle = await load(options);
        variants.set(options.showTextures === true, handle);
        return handle;
      };
    },
    surface,
    () => {
      const clay = variants.get(false)!;
      const textured = variants.get(true)!;
      const state = `${visibility(clay)}|${visibility(textured)}`;
      if (states.at(-1) !== state) states.push(state);
    },
  );
  const result = await render({ document, cameraMode: 'front', studio });
  assert.equal(result.frameCount, 24);
  assert.equal(compileCount, 1);
  assert.deepEqual(states, ['00|00', '10|00', '11|00', '01|10', '00|11']);
  const clay = firstStandardMaterial(variants.get(false)!);
  const textured = firstStandardMaterial(variants.get(true)!);
  assert.notEqual(clay, textured);
  assert.equal(clay.color.getHexString(), 'b59a74');
  assert.equal(clay.map, null);
  assert.ok(textured.map);
});

test('GIF byte budget covers frame writes and includes the final trailer', () => {
  const context = {
    getImageData: (): ImageData => ({
      width: 1,
      height: 1,
      data: new Uint8ClampedArray([128, 64, 32, 255]),
      colorSpace: 'srgb',
    }),
  };
  const record = (maxBytes?: number): GifFrameRecorder =>
    new GifFrameRecorder({ width: 1, height: 1, maxBytes });

  const reference = record();
  reference.addFrame(context, 100);
  const bytes = reference.finish();
  assert.equal(bytes.at(-1), 0x3b);
  const atLimit = record(bytes.byteLength);
  atLimit.addFrame(context, 100);
  assert.deepEqual(atLimit.finish(), bytes);

  const frameBytes = bytes.byteLength - 1;
  const trailerOverflow = record(frameBytes);
  trailerOverflow.addFrame(context, 100);
  assert.throws(
    () => trailerOverflow.finish(),
    new Error(`GIF exceeds the ${frameBytes}-byte budget (${bytes.byteLength} bytes encoded).`),
  );
  const frameOverflow = record(frameBytes - 1);
  assert.throws(
    () => frameOverflow.addFrame(context, 100),
    new Error(`GIF exceeds the ${frameBytes - 1}-byte budget (${frameBytes} bytes encoded).`),
  );
});
