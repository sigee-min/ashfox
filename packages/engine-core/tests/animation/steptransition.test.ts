import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import { evaluateHitstop } from '../../src/animation/combat';
import type { BakedChannel, ClipSpec, JointTrack, RigJoint } from '../../src/animation/contract';
import { evaluateLayerStack, prepareLayerEvaluator } from '../../src/animation/layers';
import { sampleBakedQuatChannel, sampleBakedVec3Channel } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT } from '../../src/animation/quat';
import { buildRigJointIndex, computeWorldTransforms } from '../../src/animation/rigIndex';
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
  for (const t of probes) {
    const expected = evaluateLayerStack(evaluator, t)[jointId]!.position;
    assertVecClose(sampleBakedVec3Channel(channel, t, [0, 0, 0]), expected, 1e-6, `${label}@${t}`);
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
  const offKey = offGridPos.keys.find((k) => k.time === 0.200001);
  assert.ok(offKey, 'off-grid jump resolves to the first post-transition grid sample');
  assert.ok(Math.abs(offKey.value[0]! - 1) < 1e-5, 'off-grid jump key carries the new value');
  assertPositionParity(offGrid, 'root', [0.1999, 0.2, 0.200001, 0.2002, 0.6], 'off-grid');

  const onceOffGrid = singleJointClip(
    positionTrack('root', [
      [0, [0, 0, 0], 'step'],
      [0.3700004, [4, 0, 0], 'step'],
      [1, [6, 0, 0], 'step'],
    ]),
    'once',
  );
  assertPositionParity(onceOffGrid, 'root', [0.37, 0.370001, 0.5, 0.999999, 1], 'once off-grid');
}

// 2. An antiphase-mirrored looping channel jumps at the source wrap (clip time duration/2).
{
  const clip: ClipSpec = {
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
    layers: [
      {
        id: 'base',
        mode: 'base',
        mirrorMode: 'antiphase',
        tracks: [
          positionTrack('left', [
            [0, [0, 0, 0], 'step'],
            [0.37, [0, 3, 0], 'step'],
          ]),
        ],
      },
    ],
  };
  const right = bakedChannel(bakeClip(clip).channels, 'right', 'position');
  assertVecClose(sampleBakedVec3Channel(right, 0.4999, [0, 0, 0]), [-1, 3, 0], 1e-9, 'pre-wrap');
  assertVecClose(sampleBakedVec3Channel(right, 0.5, [0, 0, 0]), [-1, 0, 0], 1e-9, 'at wrap');
  assertVecClose(sampleBakedVec3Channel(right, 0.6, [0, 0, 0]), [-1, 0, 0], 1e-9, 'post-wrap');
  assertPositionParity(
    clip,
    'right',
    [0.1, 0.4998, 0.4999, 0.499999, 0.5, 0.5001, 0.8699, 0.87, 0.9],
    'antiphase',
  );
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
      hitstops: [{ kind: 'hitstop', at: 0.1, hold: 0.2, shake: 0.05 }],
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
  // First microsecond-grid sample on each side of every tick, computed from the evaluator.
  const firstChanged = (nominal: number): number => {
    let t = Math.round(nominal * 1e6 - 4) / 1e6;
    const old = JSON.stringify(expectedRoot(t));
    while (JSON.stringify(expectedRoot(t)) === old) t = Math.round(t * 1e6 + 1) / 1e6;
    return t;
  };
  for (let k = 0; k <= 6; k += 1) {
    const edge = firstChanged(0.1 + (k / 6) * 0.2);
    const previous = Math.round(edge * 1e6 - 1) / 1e6;
    for (const t of [edge - 0.0001, previous, edge, edge + 0.0001]) {
      // The bake tolerance (0.002) sits far below each 0.1 shake flip and the 0.2 release jump.
      assertVecClose(
        sampleBakedVec3Channel(pos, t, [0, 0, 0]),
        expectedRoot(t),
        0.002,
        `tick${k}@${t}`,
      );
    }
  }
  assert.ok(firstChanged(0.1 + 0.2 / 6) > 0.133333, 'first tick sample lies past 0.133333s');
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
  const rigIndex = buildRigJointIndex(clip.rig.joints);
  const footAt = (t: number): Vec3 => {
    const pose = Object.fromEntries(
      clip.rig.joints.map((j) => [
        j.id,
        {
          position: sampleBakedVec3Channel(
            bakedChannel(baked.channels, j.id, 'position'),
            t,
            j.restPosition,
          ),
          rotation: sampleBakedQuatChannel(bakedChannel(baked.channels, j.id, 'rotation'), t),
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
