import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { clipPlaybackTime, type ProjectDocument } from '@ashfox/engine-core';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { GifFrameRecorder } from '../../../../packages/render-core/src/capture/gifRecorder';
import { planReplayFrames } from '../../../../packages/render-core/src/capture/replayTiming';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';
import { DEFAULT_VIEW } from '../../../../packages/render-core/src/observation/contract';
import { paintModelFrames } from '../../../../packages/render-core/src/observation/modelRender';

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

// 2. Model replay poses every planned frame through canonical GLB + AnimationMixer and writes GIF delays.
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
  const poses: number[] = [];
  const worldPos = new THREE.Vector3();
  const surface = {
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    renderCanvas: {},
    environment: { render: () => poses.push(posedNode.getWorldPosition(worldPos).y) },
  } as unknown as Parameters<typeof paintModelFrames>[1];
  const ctx = new Proxy(
    {
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      }),
    },
    { get: (t, k) => (k in t ? t[k as 'getImageData'] : () => {}) },
  ) as unknown as Parameters<typeof paintModelFrames>[2];
  const view = { ...DEFAULT_VIEW, width: 4, height: 4, wireframe: true, clip: 'die', duration: 2 };
  const plan = planReplayFrames(2, view.fps);
  const recorder = new GifFrameRecorder({ width: view.width, height: view.height });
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
  assert.deepEqual(gifDelays(recorder.finish()), plan.delaysMs);
});
