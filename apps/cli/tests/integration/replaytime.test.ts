import { stdVfxPalette } from '../../../../packages/engine-core/tests/support/vfxpalette';
import './support/sheetencode';
import { presetLook } from '../../src/observe/studioLook';
const studio = { look: presetLook('sunlit_voxel'), quality: 'high', backdrop: 'sky' } as const;
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';
import * as THREE from 'three';
import {
  clipPlaybackTime,
  compileVfxRecipe,
  emitVfxGlb,
  vfxFlipbookFrameTime,
  type ProjectDocument,
} from '@ashfox/engine-core';
type VfxRecipe = Parameters<typeof compileVfxRecipe>[0];
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import {
  BUILD_CAPTURE_FPS,
  createBuildCapturePlan,
} from '../../../../packages/render-core/src/capture/buildCaptureTimeline';
import { GifFrameRecorder } from '../../../../packages/render-core/src/capture/gifRecorder';
import { renderBuildGif } from '../../../../packages/render-core/src/capture/renderBuildGif';
import { planReplayFrames } from '../../../../packages/render-core/src/capture/replayTiming';
import { capture, load } from '../../../../packages/render-core/src/observation/browser';
import {
  DEFAULT_VIEW,
  type ViewOptions,
} from '../../../../packages/render-core/src/observation/contract';
import { paintModelFrames } from '../../../../packages/render-core/src/observation/modelRender';
import { captureVfxMedia } from '../../../../packages/render-core/src/observation/vfxSheet';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';

// Previews and captures play clips and flipbooks on the engine's time base (#R3-17..19).
// 1. Loop clips wrap; once and hold_on_last_frame clips stop on the last frame.
assert.equal(clipPlaybackTime('loop', 2, 2.5), 0.5);
assert.equal(clipPlaybackTime('loop', 2, -0.5), 1.5);
assert.equal(clipPlaybackTime('once', 2, 2.5), 2);
assert.equal(clipPlaybackTime('hold_on_last_frame', 2, 7), 2);
assert.equal(clipPlaybackTime('once', 2, 1.25), 1.25);

// 2. Replay GIFs sample real time on the GIF centisecond grid: encoded delays sum to the
//    duration, a frame cap raises the delays instead of compressing time, and every frame's
//    pose is sampled at the start of its own display interval.
{
  const totalMs = (plan: { delaysMs: readonly number[] }) => plan.delaysMs.reduce((a, b) => a + b);
  for (const [duration, fps, cap] of [
    [1, 30, 60],
    [4, 30, 60],
    [2, 60, 60],
    [3, 24, Infinity],
    [1.05, 10, Infinity],
    [0.05, 30, 60],
  ] as const) {
    const plan = planReplayFrames(duration, fps, cap);
    const label = `${duration}s @ ${fps}fps cap ${cap}`;
    assert.equal(plan.frames, Math.min(Math.ceil(duration * fps - 1e-9), cap), label);
    assert.ok(
      plan.delaysMs.every((d) => d % 10 === 0 && d >= 20),
      `${label}: whole cs >= 2`,
    );
    assert.equal(totalMs(plan), Math.round(duration * 100) * 10, `${label}: encoded total`);
    let elapsed = 0;
    plan.delaysMs.forEach((delay, i) => {
      assert.ok(Math.abs(plan.frameSeconds[i]! - elapsed / 1000) < 1e-9, `${label}: frame ${i}`);
      elapsed += delay;
    });
  }
  assert.equal(planReplayFrames(4, 30, 60).frames, 60);
  assert.equal(planReplayFrames(0.05, 30, 60).frames, 2, 'short clips are not padded to 4');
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

// 2b. Wiring: the model replay renderer poses each frame on the plan through canonical GLB + AnimationMixer.
const runReplayWiring = async () => {
  const document = structuredClone(exportProject().document) as ProjectDocument;
  const boneNode = Object.values(document.scene.nodes).find((n) => n.kind === 'bone')!;
  const nodeId = boneNode.id;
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
            { id: 'a', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
            { id: 'b', timeSeconds: 1, value: [0, 10, 0], interpolation: 'linear' },
          ],
        },
      },
      triggers: {},
    },
  } as unknown as ProjectDocument['animations'];
  const modelHandle = await loadModelGlbScene(document, { showTextures: false });
  const posedNode = modelHandle.objectsByAshfoxId.get(nodeId)!;
  assert.ok(posedNode, 'GLB scene exposes target bone by ashfoxId');
  const poses: number[] = [];
  const worldPos = new THREE.Vector3();
  const surface = {
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    renderCanvas: {},
    environment: { render: () => poses.push(posedNode.getWorldPosition(worldPos).y) },
  } as unknown as Parameters<typeof paintModelFrames>[1];
  const context = new Proxy(
    {
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      }),
    },
    { get: (target, key) => (key in target ? target[key as 'getImageData'] : () => {}) },
  );
  const drawingContext = context as unknown as Parameters<typeof paintModelFrames>[2];
  const view = { ...DEFAULT_VIEW, width: 4, height: 4, wireframe: true, clip: 'die', duration: 2 };
  const plan = planReplayFrames(2, view.fps);
  const clip = document.animations.die!;
  const recorder = new GifFrameRecorder({ width: view.width, height: view.height });
  paintModelFrames(
    modelHandle,
    surface,
    drawingContext,
    view,
    clip,
    { target: new THREE.Vector3(), distance: 5 },
    { plan, onFrame: (delayMs) => recorder.addFrame(drawingContext, delayMs) },
  );
  modelHandle.dispose();
  assert.equal(poses.length, plan.frames);
  poses.forEach((y, i) => {
    const expected = Math.min(1, plan.frameSeconds[i]!) * 10;
    assert.ok(Math.abs(y - expected) < 1e-3, `model replay frame ${i}: y ${y} != ${expected}`);
  });
  assert.ok(
    Math.abs(poses.at(-1)! - 10) < 1e-3,
    'a hold clip stays on its last frame instead of looping',
  );
  assert.deepEqual(
    gifDelays(recorder.finish()),
    plan.delaysMs,
    'model replay GIF delays come from the plan',
  );
};
test('model replay poses and encodes every planned frame', runReplayWiring);

// 2c. Wiring: the VFX replay and structure turntable use the same time rules
//     (their renderers need WebGL, so their sources are checked for the shared helpers).
{
  const source = (rel: string) =>
    readFileSync(path.resolve(__dirname, '../../../../packages/render-core/src', rel), 'utf8');
  const vfxSheet = source('observation/vfxSheet.ts');
  assert.match(vfxSheet, /replayClipTime\(vfx, plan, i\)/, 'VFX replay poses on the plan');
  assert.match(vfxSheet, /vfxFlipbookFrameTime\(vfx\.flipbookManifest, i\)/);
  const structSheet = source('observation/structSheet.ts');
  assert.match(structSheet, /planReplayFrames\(/, 'structure GIF uses the replay plan');
  for (const [rel, text] of [
    ['observation/vfxSheet.ts', vfxSheet],
    ['observation/structSheet.ts', structSheet],
    ['observation/modelRender.ts', source('observation/modelRender.ts')],
  ] as const) {
    assert.match(text, /plan\.delaysMs\[i\]/, `${rel} writes the planned GIF delays`);
    assert.doesNotMatch(text, /1000 \/ v\.fps|% clip\.durationSeconds|frames - 1\)/, rel);
  }
}

// 3. The flipbook manifest's fps matches its frame count and duration, and cells sit on frame
//    centres of that grid even when the cell count is clamped.
const vfxFixtures: readonly VfxRecipe[] = [
  {
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'slash_fx',
    durationSeconds: 0.65,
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
        texture: { kind: 'slash_streak', width: 64, height: 64, blendMode: 'additive', seed: 11 },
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
  },
  {
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'loop_fx',
    durationSeconds: 1.2,
    fps: 24,
    loop: 'loop',
    palette: stdVfxPalette('HearthGold'),
    elements: [],
    emitters: [
      {
        id: 'embers',
        startTime: 0,
        endTime: 1.18,
        seed: 503,
        count: 16,
        shape: 'cone',
        shapeParams: { angleDeg: 30, radius: 2.5 },
        particle: 'voxel_cube',
        speedMin: 6,
        speedMax: 13,
        lifeMin: 0.45,
        lifeMax: 0.95,
        gravity: 6,
        drag: 1.0,
        sizeOverLife: [
          { t: 0, value: 0.45 },
          { t: 1, value: 0 },
        ],
        colorOverLife: ['core', 'mid', 'edge'],
        blendMode: 'additive',
      },
    ],
  },
];
for (const recipe of vfxFixtures) {
  const manifest = compileVfxRecipe(recipe).flipbookManifest;
  assert.ok(
    Math.abs(manifest.fps * manifest.durationSeconds - manifest.frameCount) < 1e-9,
    `${recipe.name}: fps ${manifest.fps} x ${manifest.durationSeconds}s != ${manifest.frameCount}`,
  );
  const step = manifest.durationSeconds / manifest.frameCount;
  assert.ok(Math.abs(vfxFlipbookFrameTime(manifest, 0) - step / 2) < 1e-12);
  const last = vfxFlipbookFrameTime(manifest, manifest.frameCount - 1);
  assert.ok(Math.abs(last - (manifest.durationSeconds - step / 2)) < 1e-12);
}
{
  const base = vfxFixtures[0]!;
  const long = compileVfxRecipe({ ...base, durationSeconds: 2, fps: 30 }).flipbookManifest;
  assert.deepEqual(
    [long.frameCount, long.fps],
    [36, 18],
    'a clamped sheet plays in 2 s, not 1.2 s',
  );
}

const expectedVfxAngles: Readonly<Record<ViewOptions['camera'], readonly [number, number]>> = {
  perspective: [35, 22],
  native: [35, 22],
  front: [0, 8],
  back: [180, 8],
  left: [-90, 8],
  right: [90, 8],
  top: [35, 85],
  bottom: [35, -85],
};

test('VFX stills, flipbooks, and replays use the declared camera presets and overrides', async (t) => {
  const captureSurface: typeof import('../../../../packages/render-core/src/captureSurface') = require('../../../../packages/render-core/src/captureSurface');
  const modelRender: typeof import('../../../../packages/render-core/src/observation/modelRender') = require('../../../../packages/render-core/src/observation/modelRender');
  const directions: THREE.Vector3[] = [];
  t.mock.getter(captureSurface, 'createCaptureSurface', () => () => ({
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    renderCanvas: {},
    environment: {
      prepare() {},
      render: (camera: THREE.PerspectiveCamera) =>
        directions.push(camera.getWorldDirection(new THREE.Vector3())),
    },
  }));
  t.mock.getter(captureSurface, 'disposeCaptureSurface', () => () => {});
  t.mock.getter(modelRender, 'createCanvas2d', () => (width: number, height: number) => ({
    canvas: { width, height, toDataURL: () => 'data:image/png;base64,AA==' },
    context: {
      clearRect() {},
      fillRect() {},
      drawImage() {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      }),
    },
  }));
  const compiled = compileVfxRecipe(vfxFixtures[0]!);
  const { durationSeconds, loop, flipbookManifest } = compiled;
  const glb = emitVfxGlb(compiled);
  const payload = { look: studio.look, glb, durationSeconds, loop, flipbookManifest };
  const framesByMode = {
    still: 1,
    flipbook: flipbookManifest.frameCount,
    replay: planReplayFrames(durationSeconds, DEFAULT_VIEW.fps).frames,
  };

  for (const mode of ['still', 'flipbook', 'replay'] as const) {
    const view: ViewOptions = {
      ...DEFAULT_VIEW,
      width: 16,
      height: 16,
      sheet: mode === 'flipbook' ? mode : undefined,
    };
    const assertCamera = async (options: ViewOptions, azimuth: number, elevation: number) => {
      directions.length = 0;
      await captureVfxMedia(payload, { ...options, studio }, mode === 'replay');
      const label = `${mode}/${options.camera} (${azimuth}°, ${elevation}°)`;
      assert.equal(directions.length, framesByMode[mode], `${label}: captured frames`);
      for (const { x, y, z } of directions) {
        const az = THREE.MathUtils.radToDeg(Math.atan2(-x, z));
        const el = THREE.MathUtils.radToDeg(Math.asin(-y));
        assert.ok(Math.abs(((az - azimuth + 540) % 360) - 180) < 1e-6, `${label}: azimuth ${az}`);
        assert.ok(Math.abs(el - elevation) < 1e-6, `${label}: elevation ${el}`);
      }
    };
    for (const [camera, [azimuth, elevation]] of Object.entries(expectedVfxAngles)) {
      await assertCamera({ ...view, camera: camera as ViewOptions['camera'] }, azimuth, elevation);
    }
    await assertCamera({ ...view, camera: 'back', azimuth: 0 }, 0, 8);
    await assertCamera({ ...view, camera: 'bottom', elevation: 0 }, 35, 0);
  }
});

// The timing grid calls Math.floor for every frame boundary.
const assertModelReplayPreflight = async (document: ProjectDocument): Promise<void> => {
  load({ document, studio });
  const view = { ...DEFAULT_VIEW, clip: 'idle' };
  try {
    for (const options of [view, { ...view, fps: 9, height: 640 }]) {
      const floor = mock.method(Math, 'floor');
      const result = capture(options, true);
      floor.mock.restore();
      await assert.rejects(result, { message: 'Replay exceeds 300 frames or 100 million pixels' });
      assert.equal(floor.mock.callCount(), 0, 'model budget rejects before planning the grid');
    }
  } finally {
    load({});
  }
};

const FRACTIONAL_IDLE_SECONDS = 1.05;

const expectBuildReplayTiming = (document: ProjectDocument): void => {
  test('build replay samples and encodes a fractional idle duration on the shared grid', async (t) => {
    const gifSurface: typeof import('../../../../packages/render-core/src/capture/gifCaptureSurface') = require('../../../../packages/render-core/src/capture/gifCaptureSurface');
    const glbModel: typeof import('../../../../packages/render-core/src/glbModel') = require('../../../../packages/render-core/src/glbModel');
    const captureAbort: typeof import('../../../../packages/render-core/src/captureAbort') = require('../../../../packages/render-core/src/captureAbort');
    const outputContext = new Proxy(
      {
        getImageData: () => ({ data: new Uint8ClampedArray([128, 64, 32, 255]) }),
        measureText: () => ({ width: 0 }),
      },
      { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
    );
    const samples: (number | null)[] = [];
    let poseSeconds: number | null = null;
    const surface = {
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(),
      forward: document.settings.forward,
      focusTarget: new THREE.Vector3(),
      width: 640,
      height: 360,
      environment: { prepare() {}, render: () => samples.push(poseSeconds) },
      renderCanvas: {},
      recorder: new GifFrameRecorder({ width: 1, height: 1 }),
      outputContext,
    };
    t.mock.getter(gifSurface, 'createGifCaptureSurface', () => () => surface);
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
        poseAt(clipId: string | null, seconds: number) {
          assert.ok(clipId === 'idle' || clipId === null);
          poseSeconds = clipId === null ? null : seconds;
        },
        dispose() {},
      };
    });

    const result = await renderBuildGif({ document, cameraMode: 'front', studio });
    const planned = planReplayFrames(FRACTIONAL_IDLE_SECONDS, BUILD_CAPTURE_FPS);
    assert.equal(planned.frames, 11);
    const startAndRevealFrames = 7;
    const completeFrames = 15;
    assert.deepEqual(samples, [
      ...Array.from({ length: startAndRevealFrames }, () => null),
      ...planned.frameSeconds,
      ...Array.from({ length: completeFrames }, () => null),
    ]);
    const delays = gifDelays(result.bytes);
    assert.equal(delays.length, result.frameCount);
    assert.deepEqual(delays, [
      ...Array.from({ length: startAndRevealFrames }, () => 100),
      ...planned.delaysMs,
      ...Array.from({ length: completeFrames }, () => 100),
    ]);
    assert.equal(
      delays
        .slice(startAndRevealFrames, -completeFrames)
        .reduce((total, delay) => total + delay, 0),
      1050,
    );
  });
};

// 4. The build replay's motion segment holds one real-time clip duration.
{
  const project = exportProject();
  const document: ProjectDocument = structuredClone(project.document);
  const rootId = Object.keys(document.scene.nodes)[0]!;
  document.animations = {
    idle: {
      id: 'idle',
      name: 'idle',
      durationSeconds: FRACTIONAL_IDLE_SECONDS,
      fps: 24,
      loop: 'loop',
      channels: {
        rotate: {
          id: 'rotate',
          targetNodeId: rootId,
          property: 'rotation',
          rotationSpace: 'bone',
          keys: [
            { id: 'a', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
            { id: 'b', timeSeconds: 0.5, value: [0, 10, 0], interpolation: 'linear' },
            {
              id: 'c',
              timeSeconds: FRACTIONAL_IDLE_SECONDS,
              value: [0, 0, 0],
              interpolation: 'linear',
            },
          ],
        },
      },
      triggers: {},
    },
  } as unknown as ProjectDocument['animations'];
  const plan = createBuildCapturePlan(document);
  const motionFrames = plan.frames.filter(({ event }) => event.category === 'motion').length;
  assert.equal(motionFrames, 11, 'build replay keeps the fractional idle motion segment');
  expectBuildReplayTiming(structuredClone(document));

  const otherFrames = plan.frames.length - motionFrames;
  const idle = document.animations.idle!;
  idle.durationSeconds = (300 - otherFrames) / BUILD_CAPTURE_FPS;
  assert.equal(
    createBuildCapturePlan(document).frames.length,
    300,
    'build accepts its frame limit',
  );

  idle.durationSeconds += 1 / BUILD_CAPTURE_FPS;
  const floor = mock.method(Math, 'floor');
  try {
    assert.throws(() => createBuildCapturePlan(document), /Build replay needs 301 frames/);
    assert.equal(floor.mock.callCount(), 0, 'build budget rejects before planning the grid');
  } finally {
    floor.mock.restore();
  }

  idle.durationSeconds = 30.1;
  test('model replay enforces budgets before planning', () => assertModelReplayPreflight(document));
}
