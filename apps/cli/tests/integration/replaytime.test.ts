import assert from 'node:assert/strict';
import {
  clipPlaybackTime,
  compileVfxRecipe,
  vfxFlipbookFrameTime,
  VFX_SHOWCASE_PRESETS,
  type ProjectDocument,
} from '@ashfox/engine-core';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import {
  BUILD_CAPTURE_FPS,
  createBuildCapturePlan,
} from '../../../../packages/render-core/src/capture/buildCaptureTimeline';
import { planReplayFrames } from '../../../../packages/render-core/src/capture/replayTiming';

// Previews and captures play clips and flipbooks on the engine's time base (#R3-17..19).

// 1. Loop clips wrap; once and hold_on_last_frame clips stop on the last frame.
assert.equal(clipPlaybackTime('loop', 2, 2.5), 0.5);
assert.equal(clipPlaybackTime('loop', 2, -0.5), 1.5);
assert.equal(clipPlaybackTime('once', 2, 2.5), 2);
assert.equal(clipPlaybackTime('hold_on_last_frame', 2, 7), 2);
assert.equal(clipPlaybackTime('once', 2, 1.25), 1.25);

// 2. Replay GIFs sample real time; a frame cap raises the delay instead of compressing time.
{
  const plain = planReplayFrames(1, 30, 60);
  assert.deepEqual([plain.frames, plain.stepSeconds], [30, 1 / 30]);
  assert.equal(plain.delayMs, 1000 / 30);
  const capped = planReplayFrames(4, 30, 60);
  assert.equal(capped.frames, 60);
  assert.ok(Math.abs(capped.frames * capped.delayMs - 4000) < 1e-6, 'capped replay spans 4 s');
  assert.equal(planReplayFrames(0.05, 30, 60).frames, 2, 'short clips are not padded to 4');
}

// 3. The flipbook manifest's fps matches its frame count and duration, and cells sit on frame
//    centres of that grid even when the cell count is clamped.
for (const recipe of Object.values(VFX_SHOWCASE_PRESETS)) {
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
  const base = Object.values(VFX_SHOWCASE_PRESETS)[0]!;
  const long = compileVfxRecipe({ ...base, durationSeconds: 2, fps: 30 }).flipbookManifest;
  assert.deepEqual(
    [long.frameCount, long.fps],
    [36, 18],
    'a clamped sheet plays in 2 s, not 1.2 s',
  );
}

// 4. The build replay's motion segment holds one real-time clip duration.
{
  const project = exportProject();
  const document: ProjectDocument = structuredClone(project.document);
  const rootId = Object.keys(document.scene.nodes)[0]!;
  document.animations = {
    idle: {
      id: 'idle',
      name: 'idle',
      durationSeconds: 2.4,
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
            { id: 'b', timeSeconds: 1.2, value: [0, 10, 0], interpolation: 'linear' },
            { id: 'c', timeSeconds: 2.4, value: [0, 0, 0], interpolation: 'linear' },
          ],
        },
      },
      triggers: {},
    },
  } as unknown as ProjectDocument['animations'];
  const motion = createBuildCapturePlan(document).events.find((e) => e.category === 'motion');
  assert.ok(motion, 'build replay keeps the idle motion segment');
  assert.equal(motion.holdFrames, Math.ceil(2.4 * BUILD_CAPTURE_FPS));
}

console.log('replay timing ok');
