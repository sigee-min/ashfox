import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Group, Scene } from 'three';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import type { GlbModelHandle } from '../../../../packages/render-core/src/glbModel';

type BuildGifModule = typeof import('../../../../packages/render-core/src/capture/renderBuildGif');
type ModelLoader = typeof import('../../../../packages/render-core/src/glbModel').loadModelGlbScene;

const renderPath = require.resolve('../../../../packages/render-core/src/capture/renderBuildGif');
const modelPath = require.resolve('../../../../packages/render-core/src/glbModel');
const surfacePath =
  require.resolve('../../../../packages/render-core/src/capture/gifCaptureSurface');

const loadRenderer = (
  loadModelGlbScene: ModelLoader,
  surface: { scene: Scene; dispose(): void },
) => {
  require(modelPath);
  require(surfacePath);
  const model = require.cache[modelPath]!;
  const capture = require.cache[surfacePath]!;
  const originalRenderer = require.cache[renderPath];
  const modelExports = model.exports;
  const captureExports = capture.exports;
  // Load the real renderer with stubs, then restore the shared test worker's cache.
  delete require.cache[renderPath];
  try {
    model.exports = { loadModelGlbScene };
    capture.exports = {
      createGifCaptureSurface: () => surface,
      disposeGifCaptureSurface: (disposed: typeof surface) => {
        assert.equal(disposed, surface);
        surface.dispose();
      },
    };
    const { renderBuildGif }: BuildGifModule = require(renderPath);
    return renderBuildGif;
  } finally {
    model.exports = modelExports;
    capture.exports = captureExports;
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
    gltfRoot: root,
    selectable: [],
    objectsByAshfoxId: new Map(),
    clips: [],
    poseAt: () => assert.fail('partial load reached frame recording'),
    dispose: () => modelDisposals++,
  };
  const renderBuildGif = loadRenderer(
    (_document, options) => (options?.showTextures ? textured.promise : neutral.promise),
    { scene: new Scene(), dispose: () => surfaceDisposals++ },
  );
  const rejected = assert.rejects(
    renderBuildGif({
      document: exportProject().document,
      cameraMode: 'front',
      environment: 'studio',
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
