import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as THREE from 'three';
import {
  clipPlaybackTime,
  compileVfxRecipe,
  vfxFlipbookFrameTime,
  type ProjectDocument,
} from '@ashfox/engine-core';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { stdVfxPalette } from '../../../../packages/engine-core/tests/support/vfxpalette';
import {
  BUILD_CAPTURE_FPS,
  createBuildCapturePlan,
} from '../../../../packages/render-core/src/capture/buildCaptureTimeline';
import { GifFrameRecorder } from '../../../../packages/render-core/src/capture/gifRecorder';
import { renderBuildGif } from '../../../../packages/render-core/src/capture/renderBuildGif';
import { planReplayFrames } from '../../../../packages/render-core/src/capture/replayTiming';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';
import { capture, load } from '../../../../packages/render-core/src/observation/browser';
import { DEFAULT_VIEW } from '../../../../packages/render-core/src/observation/contract';
import { paintModelFrames } from '../../../../packages/render-core/src/observation/modelRender';
import { presetLook } from '../../src/observe/studioLook';

const studio = {
  look: presetLook('sunlit_voxel'),
  quality: 'high',
  backdrop: 'sky',
} as const;

// 1. Loop vs once/hold clip playback time & GIF centisecond grid planning.
assert.equal(clipPlaybackTime('loop', 2, 2.5), 0.5);
assert.equal(clipPlaybackTime('once', 2, 2.5), 2);
assert.equal(clipPlaybackTime('hold_on_last_frame', 2, 7), 2);
for (const [duration, fps, cap] of [
  [4, 30, 60],
  [1.05, 10, Infinity],
  [0.05, 30, 60],
] as const) {
  const plan = planReplayFrames(duration, fps, cap);
  assert.equal(plan.frames, Math.min(Math.ceil(duration * fps - 1e-9), cap));
  assert.ok(plan.delaysMs.every((d) => d % 10 === 0 && d >= 20));
  assert.equal(
    plan.delaysMs.reduce((a, b) => a + b),
    Math.round(duration * 100) * 10,
  );
}

const gifDelays = (bytes: Uint8Array): number[] => {
  const delays: number[] = [];
  for (let i = 0; i + 5 < bytes.length; i += 1) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 4) {
      delays.push((bytes[i + 4]! | (bytes[i + 5]! << 8)) * 10);
    }
  }
  return delays;
};

// 2. Model replay wiring: poses every planned frame through canonical GLB + AnimationMixer and writes planned GIF delays.
test('model replay poses and encodes every planned frame', async () => {
  const document = structuredClone(exportProject().document) as ProjectDocument;
  const nodeId = Object.values(document.scene.nodes).find((n) => n.kind === 'bone')!.id;
  document.animations = {
    die: {
      id: 'die',
      name: 'die',
      durationSeconds: 1,
      fps: 10,
      loop: 'hold_on_last_frame',
      channels: {
        move: {
          id: 'move',
          targetNodeId: nodeId,
          property: 'position',
          keys: [
            {
              id: 'a',
              timeSeconds: 0,
              value: [0, 0, 0],
              interpolation: 'linear',
            },
            {
              id: 'b',
              timeSeconds: 1,
              value: [0, 10, 0],
              interpolation: 'linear',
            },
          ],
        },
      },
      triggers: {},
    },
  } as unknown as ProjectDocument['animations'];
  const modelHandle = await loadModelGlbScene(document, {
    showTextures: false,
  });
  const posedNode = modelHandle.objectsByAshfoxId.get(nodeId)!;
  const poses: number[] = [];
  const worldPos = new THREE.Vector3();
  const surface = {
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    renderCanvas: {},
    environment: {
      render: () => poses.push(posedNode.getWorldPosition(worldPos).y),
    },
  } as unknown as Parameters<typeof paintModelFrames>[1];
  const ctx = new Proxy(
    {
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      }),
    },
    { get: (t, k) => (k in t ? t[k as 'getImageData'] : () => {}) },
  ) as unknown as Parameters<typeof paintModelFrames>[2];
  const view = {
    ...DEFAULT_VIEW,
    width: 4,
    height: 4,
    wireframe: true,
    clip: 'die',
    duration: 2,
  };
  const plan = planReplayFrames(2, view.fps);
  const recorder = new GifFrameRecorder({
    width: view.width,
    height: view.height,
  });
  paintModelFrames(
    modelHandle,
    surface,
    ctx,
    view,
    document.animations.die!,
    { target: new THREE.Vector3(), distance: 5 },
    {
      plan,
      onFrame: (delayMs) => recorder.addFrame(ctx, delayMs),
    },
  );
  modelHandle.dispose();
  assert.equal(poses.length, plan.frames);
  poses.forEach((y, i) => assert.ok(Math.abs(y - Math.min(1, plan.frameSeconds[i]!) * 10) < 1e-3));
  assert.ok(Math.abs(poses.at(-1)! - 10) < 1e-3);
  assert.deepEqual(gifDelays(recorder.finish()), plan.delaysMs);
});

// 3. VFX flipbook manifest frame-centre alignment & clamped fps.
{
  const m = compileVfxRecipe({
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'slash_fx',
    durationSeconds: 2,
    fps: 30,
    loop: 'once',
    palette: stdVfxPalette('EmberSolar'),
    elements: [
      {
        id: 'slash',
        startTime: 0.08,
        endTime: 0.38,
        blendMode: 'additive',
        primitive: {
          kind: 'slash_arc',
          innerRadius: 7,
          outerRadius: 18,
          thetaStartDeg: -85,
          thetaEndDeg: 105,
        },
        texture: {
          kind: 'slash_streak',
          width: 64,
          height: 64,
          blendMode: 'additive',
          seed: 11,
        },
        colorRole: 'core',
        scaleCurve: [
          { t: 0, value: 0.7 },
          { t: 1, value: 1.2 },
        ],
        alphaCurve: [
          { t: 0, value: 0.4 },
          { t: 1, value: 0 },
        ],
      },
    ],
    emitters: [],
  }).flipbookManifest;
  assert.deepEqual([m.frameCount, m.fps], [36, 18]);
  const step = m.durationSeconds / m.frameCount;
  assert.ok(Math.abs(vfxFlipbookFrameTime(m, 0) - step / 2) < 1e-12);
  assert.ok(
    Math.abs(vfxFlipbookFrameTime(m, m.frameCount - 1) - (m.durationSeconds - step / 2)) < 1e-12,
  );
}

// 4. Build replay fractional idle timing + frame/pixel budget preflight.
const FRACTIONAL_IDLE_SECONDS = 1.05;
{
  const document: ProjectDocument = structuredClone(exportProject().document);
  const rootId = Object.keys(document.scene.nodes)[0]!;
  document.animations = {
    idle: {
      id: 'idle',
      name: 'idle',
      durationSeconds: FRACTIONAL_IDLE_SECONDS,
      fps: 24,
      loop: 'loop',
      triggers: {},
      channels: {
        rotate: {
          id: 'rotate',
          targetNodeId: rootId,
          property: 'rotation',
          rotationSpace: 'bone',
          keys: [
            {
              id: 'a',
              timeSeconds: 0,
              value: [0, 0, 0],
              interpolation: 'linear',
            },
            {
              id: 'b',
              timeSeconds: 0.5,
              value: [0, 10, 0],
              interpolation: 'linear',
            },
            {
              id: 'c',
              timeSeconds: FRACTIONAL_IDLE_SECONDS,
              value: [0, 0, 0],
              interpolation: 'linear',
            },
          ],
        },
      },
    },
  } as unknown as ProjectDocument['animations'];
  const plan = createBuildCapturePlan(document);
  const motionFrames = plan.frames.filter(({ event }) => event.category === 'motion').length;
  assert.equal(motionFrames, 11);

  const docSnapshot = structuredClone(document);
  test('build replay samples and encodes fractional idle duration on shared grid', async (t) => {
    const gifSurface: typeof import('../../../../packages/render-core/src/capture/gifCaptureSurface') = require('../../../../packages/render-core/src/capture/gifCaptureSurface');
    const glbModel: typeof import('../../../../packages/render-core/src/glbModel') = require('../../../../packages/render-core/src/glbModel');
    const captureAbort: typeof import('../../../../packages/render-core/src/captureAbort') = require('../../../../packages/render-core/src/captureAbort');
    const samples: (number | null)[] = [];
    let poseSeconds: number | null = null;
    t.mock.getter(gifSurface, 'createGifCaptureSurface', () => () => ({
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(),
      forward: docSnapshot.settings.forward,
      focusTarget: new THREE.Vector3(),
      width: 640,
      height: 360,
      renderCanvas: {},
      environment: { prepare() {}, render: () => samples.push(poseSeconds) },
      recorder: new GifFrameRecorder({ width: 1, height: 1 }),
      outputContext: new Proxy(
        {
          getImageData: () => ({
            data: new Uint8ClampedArray([128, 64, 32, 255]),
          }),
          measureText: () => ({ width: 0 }),
        },
        { get: (o, k) => Reflect.get(o, k) ?? (() => {}) },
      ),
    }));
    t.mock.getter(gifSurface, 'disposeGifCaptureSurface', () => () => {});
    t.mock.getter(captureAbort, 'yieldCaptureFrame', () => async () => {});
    t.mock.getter(glbModel, 'compileModelGlbScene', () => async () => async () => {
      const root = new THREE.Group();
      return {
        root,
        look: studio.look,
        gltfRoot: root,
        selectable: [],
        objectsByAshfoxId: new Map(),
        clips: [],
        poseAt(id: string | null, s: number) {
          poseSeconds = id === null ? null : s;
        },
        dispose() {},
      };
    });
    const result = await renderBuildGif({
      document: docSnapshot,
      cameraMode: 'front',
      studio,
    });
    const planned = planReplayFrames(FRACTIONAL_IDLE_SECONDS, BUILD_CAPTURE_FPS);
    assert.deepEqual(samples, [
      ...Array(7).fill(null),
      ...planned.frameSeconds,
      ...Array(15).fill(null),
    ]);
    const delays = gifDelays(result.bytes);
    assert.deepEqual(delays, [...Array(7).fill(100), ...planned.delaysMs, ...Array(15).fill(100)]);
    assert.equal(
      delays.slice(7, -15).reduce((a, b) => a + b, 0),
      1050,
    );
  });

  const idle = document.animations.idle!;
  idle.durationSeconds = (300 - (plan.frames.length - motionFrames)) / BUILD_CAPTURE_FPS;
  assert.equal(createBuildCapturePlan(document).frames.length, 300);
  idle.durationSeconds += 1 / BUILD_CAPTURE_FPS;
  assert.throws(() => createBuildCapturePlan(document), /Build replay needs 301 frames/);

  idle.durationSeconds = 30.1;
  test('model replay enforces budgets before planning', async () => {
    load({ document, studio });
    try {
      for (const opts of [
        { ...DEFAULT_VIEW, clip: 'idle' },
        { ...DEFAULT_VIEW, clip: 'idle', fps: 9, height: 640 },
      ]) {
        const fl = mock.method(Math, 'floor');
        const res = capture(opts, true);
        fl.mock.restore();
        await assert.rejects(res, {
          message: 'Replay exceeds 300 frames or 100 million pixels',
        });
        assert.equal(fl.mock.callCount(), 0);
      }
    } finally {
      load({});
    }
  });
}
