import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import { evaluateHitstop } from '../../src/animation/combat';
import type { BakedChannel, ClipSpec, JointTrack, RigJoint } from '../../src/animation/contract';
import { evaluateLayerStack, prepareLayerEvaluator } from '../../src/animation/layers';
import { prepareBakedChannels } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT } from '../../src/animation/quat';
import { buildRigJointIndex, computeWorldTransforms } from '../../src/animation/rigIndex';
import { nextTime } from '../../src/animation/timing';
import type { Vec3 } from '../../src/model/identity';

const joint = (
  id: string,
  parentId: string | null,
  restPosition: Vec3,
  extra: Partial<RigJoint> = {},
): RigJoint => ({
  id,
  parentId,
  role: parentId === null ? 'root' : 'prop',
  channels: ['position', 'rotation', 'scale'],
  restPosition,
  restRotation: IDENTITY_QUAT,
  restScale: [1, 1, 1],
  ...extra,
});

const positionTrack = (
  jointId: string,
  keys: readonly [number, Vec3, 'step' | 'linear'][],
): JointTrack => ({
  jointId,
  property: 'position',
  keys: keys.map(([time, value, kind]) => ({ time, value, curve: { kind } })),
});

const bakedChannel = (
  channels: readonly BakedChannel[],
  jointId: string,
  property: BakedChannel['property'],
): BakedChannel => {
  const channel = channels.find((c) => c.jointId === jointId && c.property === property);
  assert.ok(channel, `missing baked ${jointId}.${property}`);
  return channel;
};

const assertVecClose = (actual: Vec3, expected: Vec3, tol: number, label: string): void => {
  const err = Math.hypot(actual[0] - expected[0], actual[1] - expected[1], actual[2] - expected[2]);
  assert.ok(err <= tol, `${label}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
};

/** Baked playback must equal the canonical evaluator before, at and after each jump. */
const assertPositionParity = (
  clip: ClipSpec,
  jointId: string,
  probes: readonly number[],
  label: string,
): void => {
  const evaluator = prepareLayerEvaluator(clip);
  const channel = bakedChannel(bakeClip(clip).channels, jointId, 'position');
  const prepared = prepareBakedChannels([channel]);
  for (const t of probes) {
    const hit = evaluateHitstop(clip.combat?.hitstops, t);
    const expected = evaluateLayerStack(evaluator, hit.evalTime)[jointId]!.position;
    assertVecClose(prepared.sampleVec3(channel, t, [0, 0, 0]), expected, 1e-6, `${label}@${t}`);
  }
};

const singleJointClip = (track: JointTrack, loop: ClipSpec['loop']): ClipSpec => ({
  id: 'transition',
  name: 'transition',
  duration: 1,
  fps: 20,
  loop,
  rig: { joints: [joint('root', null, [0, 0, 0])] },
  layers: [{ id: 'base', mode: 'base', tracks: [track] }],
});

// 1. Looped jumps sample the new side exactly, on and off the microsecond bake grid.
{
  const onGrid = singleJointClip(
    positionTrack('root', [
      [0, [0, 0, 0], 'step'],
      [0.2, [1, 0, 0], 'linear'],
      [1, [2, 0, 0], 'linear'],
    ]),
    'loop',
  );
  const onGridPos = bakedChannel(bakeClip(onGrid).channels, 'root', 'position');
  const jumpKey = onGridPos.keys.find((k) => k.time === 0.2);
  assert.deepEqual(jumpKey?.value, [1, 0, 0], 'looped jump key carries the new value');
  assertPositionParity(onGrid, 'root', [0.1, 0.1999, 0.199999, 0.2, 0.2001, 0.6], 'looped');

  const offGrid = singleJointClip(
    positionTrack('root', [
      [0, [0, 0, 0], 'step'],
      [0.2000004, [1, 0, 0], 'linear'],
      [1, [2, 0, 0], 'linear'],
    ]),
    'loop',
  );
  const offGridPos = bakedChannel(bakeClip(offGrid).channels, 'root', 'position');
  const offKey = offGridPos.keys.find((k) => k.time === 0.2000004);
  assert.deepEqual(offKey?.value, [1, 0, 0], 'fractional boundary carries the new value exactly');
  assertPositionParity(
    offGrid,
    'root',
    [0.2, 0.20000039, 0.2000004, 0.20000041, 0.200001, 0.6],
    'off-grid',
  );

  const onceOffGrid = singleJointClip(
    positionTrack('root', [
      [0, [0, 0, 0], 'step'],
      [0.3700004, [4, 0, 0], 'step'],
      [1, [6, 0, 0], 'step'],
    ]),
    'once',
  );
  assertPositionParity(
    onceOffGrid,
    'root',
    [0.37, 0.37000039, 0.3700004, 0.37000041, 0.5, 0.9999999999, 1],
    'once off-grid',
  );
}

const antiphaseClip = (track: JointTrack): ClipSpec => ({
  id: 'antiphase',
  name: 'antiphase',
  duration: 1,
  fps: 20,
  loop: 'loop',
  rig: {
    joints: [
      joint('root', null, [0, 0, 0]),
      joint('left', 'root', [1, 0, 0]),
      joint('right', 'root', [-1, 0, 0], { mirror: 'left' }),
    ],
  },
  layers: [{ id: 'base', mode: 'base', mirrorMode: 'antiphase', tracks: [track] }],
});

// 2. An antiphase-mirrored looping channel jumps at the source wrap (clip time duration/2).
{
  const clip = antiphaseClip(
    positionTrack('left', [
      [0, [0, 0, 0], 'step'],
      [0.37, [0, 3, 0], 'step'],
    ]),
  );
  const right = bakedChannel(bakeClip(clip).channels, 'right', 'position');
  const prepared = prepareBakedChannels([right]);
  assertVecClose(prepared.sampleVec3(right, 0.4999, [0, 0, 0]), [-1, 3, 0], 1e-9, 'pre-wrap');
  assertVecClose(prepared.sampleVec3(right, 0.5, [0, 0, 0]), [-1, 0, 0], 1e-9, 'at wrap');
  assertVecClose(prepared.sampleVec3(right, 0.6, [0, 0, 0]), [-1, 0, 0], 1e-9, 'post-wrap');
  assertPositionParity(
    clip,
    'right',
    [0.1, 0.4998, 0.4999, 0.499999, 0.5, 0.5001, 0.8699, 0.87, 0.9],
    'antiphase',
  );
}

// Matching declared endpoint values do not make the sampled STEP seam continuous.
{
  const clip = antiphaseClip(
    positionTrack('left', [
      [0, [0, 0, 0], 'step'],
      [0.37, [0, 3, 0], 'step'],
      [1, [0, 0, 0], 'step'],
    ]),
  );
  const evaluator = prepareLayerEvaluator(clip);
  assert.equal(evaluateLayerStack(evaluator, 0.4999999999).right!.position[1], 3);
  assert.equal(evaluateLayerStack(evaluator, 0.5).right!.position[1], 0);
  assertPositionParity(
    clip,
    'right',
    [0.499999, 0.4999999999, 0.5, 0.5000000001, 0.500001],
    'closed seam',
  );
}

// Multiple post-wrap STEP keys have distinct boundaries even within the old scan radius.
{
  const clip = antiphaseClip(
    positionTrack('left', [
      [0, [0, 0, 0], 'step'],
      [0.000003, [0, 1, 0], 'step'],
      [0.000006, [0, 3, 0], 'step'],
    ]),
  );
  const evaluator = prepareLayerEvaluator(clip);
  const probes = [0.5, 0.500003, 0.500006].flatMap((t) => [t - 1e-9, t, t + 1e-9]);
  assert.deepEqual(
    probes.map((t) => evaluateLayerStack(evaluator, t).right!.position[1]),
    [3, 0, 0, 0, 1, 1, 1, 3, 3],
  );
  assertPositionParity(clip, 'right', probes, 'near seam');
}

// A projected STEP boundary that collapses even in binary64 fails explicitly.
{
  const clip = antiphaseClip(
    positionTrack('left', [
      [0, [0, 0, 0], 'step'],
      [1e-17, [0, 1, 0], 'step'],
    ]),
  );
  assert.throws(() => bakeClip(clip), /collapses at the clip segment boundary/);
}

// 3. Combat hitstop shake ticks and release follow the evaluator's own transition sides.
{
  const clip: ClipSpec = {
    id: 'hitstop',
    name: 'hitstop',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: { joints: [joint('root', null, [0, 0, 0])] },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          positionTrack('root', [
            [0, [0, 0, 0], 'linear'],
            [1, [1, 0, 0], 'linear'],
          ]),
        ],
      },
    ],
    combat: {
      hitstops: [{ kind: 'hitstop', at: 0.1000004, hold: 0.2, shake: 0.05 }],
    },
  };
  const evaluator = prepareLayerEvaluator(clip);
  const expectedRoot = (t: number): Vec3 => {
    const hit = evaluateHitstop(clip.combat!.hitstops, t);
    const base = evaluateLayerStack(evaluator, hit.evalTime).root!.position;
    const shake = hit.frozen ? hit.shakeOffset : [0, 0, 0];
    return [base[0] + shake[0]!, base[1] + shake[1]!, base[2] + shake[2]!];
  };
  const pos = bakedChannel(bakeClip(clip).channels, 'root', 'position');
  const op = clip.combat!.hitstops![0]!;
  const entry = op.at - 1e-6;
  const inclusiveEnd = op.at + op.hold + 1e-6;
  const release = nextTime(inclusiveEnd);
  assert.equal(evaluateHitstop([op], entry - 1e-8).frozen, false);
  assert.equal(evaluateHitstop([op], entry).shakeOffset[0], -op.shake);
  assert.equal(evaluateHitstop([op], op.at - 1e-8).shakeOffset[0], -op.shake);
  assert.equal(evaluateHitstop([op], op.at).shakeOffset[0], op.shake);
  assert.equal(evaluateHitstop([op], inclusiveEnd).frozen, true);
  assert.equal(evaluateHitstop([op], release).frozen, false);
  const prepared = prepareBakedChannels([pos]);
  const edges = [entry, ...Array.from({ length: 7 }, (_, k) => op.at + (k / 6) * op.hold), release];
  for (const edge of edges) {
    for (const t of [edge - 1e-8, edge, edge + 1e-8]) {
      // The bake tolerance (0.002) sits far below each 0.1 shake flip and the 0.2 release jump.
      assertVecClose(
        prepared.sampleVec3(pos, t, [0, 0, 0]),
        expectedRoot(t),
        0.002,
        `hitstop${edge}@${t}`,
      );
    }
  }
  for (const t of [0.1, 0.100001, inclusiveEnd]) {
    assertVecClose(prepared.sampleVec3(pos, t, [0, 0, 0]), expectedRoot(t), 0.002, `grid@${t}`);
  }
}

// A very short hold can have several shake ticks inside its tolerance margins.
{
  const op = { kind: 'hitstop', at: 0.25, hold: 0.000002, shake: 0.05 } as const;
  const clip: ClipSpec = {
    ...singleJointClip(positionTrack('root', [[0, [0, 0, 0], 'step']]), 'once'),
    combat: { hitstops: [op] },
  };
  const channel = bakedChannel(bakeClip(clip).channels, 'root', 'position');
  const prepared = prepareBakedChannels([channel]);
  for (const tick of [-2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    const edge = op.at + (tick / 6) * op.hold;
    for (const t of [edge - 1e-9, edge, edge + 1e-9]) {
      assertVecClose(
        prepared.sampleVec3(channel, t, [0, 0, 0]),
        evaluateHitstop([op], t).shakeOffset,
        1e-6,
        `short hold@${t}`,
      );
    }
  }
}

// Freeze entry advances the authored STEP of every time-remapped joint, not just root shake.
{
  const clip: ClipSpec = {
    ...singleJointClip(
      positionTrack('child', [
        [0, [0, 0, 0], 'step'],
        [0.5, [0, 2, 0], 'step'],
        [1, [0, 2, 0], 'step'],
      ]),
      'once',
    ),
    rig: { joints: [joint('root', null, [0, 0, 0]), joint('child', 'root', [0, 0, 0])] },
    combat: { hitstops: [{ kind: 'hitstop', at: 0.5, hold: 0.2, shake: 0.05 }] },
  };
  const entry = 0.5 - 1e-6;
  const channel = bakedChannel(bakeClip(clip).channels, 'child', 'position');
  assert.deepEqual(channel.keys.find((k) => k.time === entry)?.value, [0, 2, 0]);
  assertPositionParity(
    clip,
    'child',
    [entry - 1e-8, entry, entry + 1e-8, 0.5, 0.500001],
    'child freeze entry',
  );
}

// 4. A hip STEP during a planted-foot lock jumps the solved limb rotations with it.
{
  const clip: ClipSpec = {
    id: 'ik_step',
    name: 'ik_step',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('hip', null, [0, 2, 0]),
        joint('thigh', 'hip', [0.3, 0, 0]),
        joint('shin', 'thigh', [0, -1, 0]),
        joint('foot', 'shin', [0, -1, 0]),
      ],
      ikLimbs: [
        {
          id: 'leg',
          chain: ['thigh', 'shin'],
          endEffectorId: 'foot',
          pole: [0, 0, 1],
          ground: 0,
          footLockWindows: [{ start: 0.2, end: 0.8 }],
        },
      ],
    },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          positionTrack('hip', [
            [0, [0, -0.1, 0], 'step'],
            [0.5, [0, -0.3, 0.3], 'linear'],
            [1, [0, -0.3, 0.3], 'linear'],
          ]),
        ],
      },
    ],
  };
  const baked = bakeClip(clip);
  const prepared = prepareBakedChannels(baked.channels);
  const rigIndex = buildRigJointIndex(clip.rig.joints);
  const footAt = (t: number): Vec3 => {
    const pose = Object.fromEntries(
      clip.rig.joints.map((j) => [
        j.id,
        {
          position: prepared.sampleVec3(
            bakedChannel(baked.channels, j.id, 'position'),
            t,
            j.restPosition,
          ),
          rotation: prepared.sampleQuat(bakedChannel(baked.channels, j.id, 'rotation'), t),
          scale: j.restScale,
        },
      ]),
    );
    return computeWorldTransforms(rigIndex, pose).get('foot')!.pos;
  };
  const anchor = footAt(0.4);
  assert.ok(Math.abs(anchor[1]) < 0.01, 'foot is planted on the ground');
  for (const t of [0.3, 0.4999, 0.49999, 0.5, 0.5001, 0.6]) {
    assertVecClose(footAt(t), anchor, 0.01, `planted foot@${t}`);
  }
  for (const id of ['thigh', 'shin']) {
    const rotation = bakedChannel(baked.channels, id, 'rotation');
    const jumpIdx = rotation.keys.findIndex((k) => k.time === 0.5);
    assert.ok(jumpIdx > 0, `${id} rotation keys the hip jump at 0.5s`);
    assert.equal(
      rotation.keys[jumpIdx - 1]!.interpolation,
      'step',
      `${id} rotation holds its pre-jump solve up to the jump`,
    );
  }
}
