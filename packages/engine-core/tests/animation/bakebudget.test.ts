import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import type { ClipSpec, JointTrack } from '../../src/animation/contract';
import { prepareLayerEvaluator } from '../../src/animation/layers';
import { buildRigJointIndex } from '../../src/animation/rigIndex';
import { buildTransitionSchedule, MotionBakeBudgetError } from '../../src/animation/schedule';
import { compileCreature, diagnosticCodes } from './authorfixture';
import { joint } from './rigscalefixture';

const clipFor = (width: number, times: number[], step = false): ClipSpec => {
  const joints = Array.from({ length: width }, (_, i) =>
    joint(String(i), i === 0 ? null : '0', [0, 0, 0]),
  );
  const tracks: JointTrack[] = joints.slice(0, 2).map(({ id }) => ({
    jointId: id,
    property: 'position',
    keys: [0, ...times, 1].map((time, i) => ({
      time,
      value: [i, 0, 0],
      curve: { kind: step && i === 0 ? 'step' : 'linear' },
    })),
  }));
  return {
    id: 'budget',
    name: 'budget',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: { joints },
    layers: [{ id: 'base', mode: 'base', tracks }],
  };
};

const schedule = (clip: ClipSpec) =>
  buildTransitionSchedule(clip, prepareLayerEvaluator(clip), buildRigJointIndex(clip.rig.joints));

// 121 grid times + six off-grid keys + one rounded pre-jump, shared by two channels.
// The authored jump itself retains binary64 precision.
const keys = [0.0310004, 0.042, 0.053, 0.064, 0.0751, 0.086];
const exact = clipFor(512, keys, true);
const { sampleTimes, uniformTimes } = schedule(exact);
assert.deepEqual(
  sampleTimes,
  [...uniformTimes, ...keys, 0.0308].sort((a, b) => a - b),
);
assert.equal(sampleTimes.length * exact.rig.joints.length, 65_536);
const baked = bakeClip(exact);
assert.equal(baked.sampledFrames, 128);
assert.throws(() => bakeClip(clipFor(513, keys, true)), MotionBakeBudgetError);
assert.throws(() => bakeClip(clipFor(512, [...keys, 0.097, 0.098])), MotionBakeBudgetError);
assert.throws(() => bakeClip(clipFor(542, [])), MotionBakeBudgetError);
assert.throws(() => bakeClip({ ...clipFor(0, []), duration: 600 }), MotionBakeBudgetError);

const small = bakeClip(clipFor(2, keys, true));
assert.deepEqual(baked.channels.slice(0, small.channels.length), small.channels);

const compileLong = (fps: number) =>
  compileCreature(
    `
  motion long_clip for Rig {
    duration = 60s; fps = ${fps}; loop = once; rest_relative = true;
    layer look { mode = override; track head.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 60s = (10deg, 0deg, 0deg) linear;
    } }
  }`,
    ['long_clip'],
  );
assert.ok(diagnosticCodes(compileLong(5)).includes('asset.motion-joint-sample-limit'));
assert.ok(diagnosticCodes(compileLong(6)).includes('asset.motion-frame-limit'));
