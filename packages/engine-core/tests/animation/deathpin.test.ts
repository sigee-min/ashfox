import assert from 'node:assert/strict';
import { bakeClip, decimateVec3Samples } from '../../src/animation/bake';
import type { ClipSpec, Quat, RigSpec } from '../../src/animation/contract';
import { isDeathCollapseClip, pinDeathAnimationsToGround } from '../../src/animation/deathPin';
import { sampleComposedNumericTransformChannel } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, mulQuat, rotateVec3ByQuat, slerpQuat } from '../../src/animation/quat';
import { add3 } from '../../src/math/vec3';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip } from '../../src/model/motion';
import type { BoneNode, PlaneNode } from '../../src/model/scene';

const makeRig = (pelvisHeightU: number): RigSpec => ({
  joints: [
    {
      id: 'root',
      parentId: null,
      role: 'root',
      channels: ['rotation', 'scale'],
      restPosition: [0, 0, 0],
      restRotation: IDENTITY_QUAT,
      restScale: [1, 1, 1],
    },
    {
      id: 'pelvis',
      parentId: 'root',
      role: 'pelvis',
      channels: ['position', 'rotation'],
      restPosition: [0, pelvisHeightU, 0],
      restRotation: IDENTITY_QUAT,
      restScale: [1, 1, 1],
    },
  ],
});

const sampleLinearVec3 = (
  keys: readonly { readonly time: number; readonly value: Vec3 | Quat }[],
  t: number,
): Vec3 => {
  if (t <= keys[0]!.time) return keys[0]!.value as Vec3;
  const last = keys[keys.length - 1]!;
  if (t >= last.time) return last.value as Vec3;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (t <= b.time) {
      const u = (t - a.time) / Math.max(1e-6, b.time - a.time);
      const va = a.value as Vec3;
      const vb = b.value as Vec3;
      return [
        va[0] + (vb[0] - va[0]) * u,
        va[1] + (vb[1] - va[1]) * u,
        va[2] + (vb[2] - va[2]) * u,
      ];
    }
  }
  return last.value as Vec3;
};

const sampleLinearQuat = (
  keys: readonly { readonly time: number; readonly value: Vec3 | Quat }[],
  t: number,
): Quat => {
  if (t <= keys[0]!.time) return keys[0]!.value as Quat;
  const last = keys[keys.length - 1]!;
  if (t >= last.time) return last.value as Quat;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (t <= b.time) {
      const u = (t - a.time) / Math.max(1e-6, b.time - a.time);
      return slerpQuat(a.value as Quat, b.value as Quat, u);
    }
  }
  return last.value as Quat;
};

const verifyPinnedDeath = (pelvisHeightU: number, dropU: number, label: string): void => {
  const halfFlank = 3.0;
  const rig = makeRig(pelvisHeightU);
  const spec: ClipSpec = {
    id: `death_${label}`,
    name: 'quad_death',
    duration: 1.0,
    fps: 30,
    loop: 'once',
    loopMode: 'hold_on_last_frame',
    rig,
    skinBounds: [
      {
        boneId: 'pelvis',
        localPoints: [
          [-halfFlank, -2, -3],
          [halfFlank, -2, -3],
          [-halfFlank, 2, 3],
          [halfFlank, 2, 3],
          [0, -pelvisHeightU, 0], // rest-pose foot touching y = 0
        ],
      },
    ],
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          {
            jointId: 'pelvis',
            property: 'position',
            keys: [
              { time: 0, value: [0, 0, 0], curve: { kind: 'smooth' } },
              { time: 0.7, value: [0, dropU, 0], curve: { kind: 'smooth' } },
              { time: 1.0, value: [0, dropU, 0], curve: { kind: 'smooth' } },
            ],
          },
          {
            jointId: 'pelvis',
            property: 'rotation',
            keys: [
              { time: 0, value: [0, 0, 0], curve: { kind: 'smooth' } },
              { time: 0.7, value: [0, 0, 86], curve: { kind: 'smooth' } },
              { time: 1.0, value: [0, 0, 86], curve: { kind: 'smooth' } },
            ],
          },
        ],
      },
    ],
  };

  const baked = bakeClip(spec);
  const posCh = baked.channels.find((c) => c.jointId === 'pelvis' && c.property === 'position')!;
  const rotCh = baked.channels.find((c) => c.jointId === 'pelvis' && c.property === 'rotation')!;
  const pts = spec.skinBounds![0]!.localPoints;

  let globalMinY = Infinity;
  let maxPelvisY = -Infinity;
  for (let i = 0; i <= 40; i += 1) {
    const t = i / 40;
    const p = sampleLinearVec3(posCh.keys, t);
    const q = sampleLinearQuat(rotCh.keys, t);
    maxPelvisY = Math.max(maxPelvisY, p[1]);
    for (const lp of pts) {
      const wp = add3(p, rotateVec3ByQuat(lp, mulQuat(IDENTITY_QUAT, q)));
      globalMinY = Math.min(globalMinY, wp[1]);
    }
  }
  assert.ok(globalMinY >= -0.16, `${label}: floor penetration minY=${globalMinY}u (< -0.01m)`);
  assert.ok(
    maxPelvisY <= pelvisHeightU + 0.32,
    `${label}: pelvis rose above rest+0.02m: ${maxPelvisY} > ${pelvisHeightU + 0.32}`,
  );

  // Check final settled frame t = duration: minY in [0.00m, 0.02m] = [0.00u, 0.32u]
  const endP = sampleLinearVec3(posCh.keys, 1.0);
  const endQ = sampleLinearQuat(rotCh.keys, 1.0);
  const endMinY = Math.min(...pts.map((lp) => add3(endP, rotateVec3ByQuat(lp, endQ))[1]));
  assert.ok(
    endMinY >= 0 && endMinY <= 0.32,
    `${label}: final minY=${endMinY}u outside [0.00u, 0.32u]`,
  );
};

// Short wolf/fox skeleton (10.5u) with insufficient drop (-2.0u), tall horse (16u) with -2.0u, and sunk clip (-12.0u)
verifyPinnedDeath(10.5, -2.0, 'floating_fox');
verifyPinnedDeath(16.0, -2.0, 'floating_horse');
verifyPinnedDeath(12.0, -12.0, 'sunk_biped');

// Token-boundary classification: never match substrings like `die` inside `soldier_salute`.
assert.equal(isDeathCollapseClip('soldier_salute', 'hold_on_last_frame'), false);
assert.equal(isDeathCollapseClip('radiator_idle', 'hold_on_last_frame'), false);
assert.equal(isDeathCollapseClip('biped_death_front', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('mounted_death', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('boss_collapse', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('die_forward', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('quad_death', 'loop'), false);

// Plane basis skips transform.rotation during rest-world skin bound extraction.
const pelvisBone: BoneNode = {
  id: 'pelvis' as EntityId,
  name: 'pelvis',
  kind: 'bone',
  parentId: null,
  visible: true,
  transform: { position: [0, 0, 0], pivot: [0, 8, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
};
const faceOff = { enabled: false, textureId: null } as const;
const basisPlane: PlaneNode = {
  id: 'fin_plane' as EntityId,
  name: 'fin_plane',
  kind: 'plane',
  parentId: pelvisBone.id,
  visible: true,
  size: [2, 8],
  basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
  sidedness: 'double',
  coverageId: 'fin',
  faces: { front: faceOff, back: faceOff },
  // Basis already places vAxis=+Y in world [8, 16]; hint rotation must not double-flip to [0, 8].
  transform: { position: [0, 0, 0], pivot: [0, 0, 0], rotation: [180, 0, 0], scale: [1, 1, 1] },
};
const basisDeathClip: AnimationClip = {
  id: 'basis_death' as ClipId,
  name: 'quad_death',
  durationSeconds: 1.0,
  fps: 30,
  loop: 'hold_on_last_frame',
  triggers: {},
  channels: {
    pelvis_pos: {
      id: 'pelvis_pos' as ChannelId,
      targetNodeId: pelvisBone.id,
      property: 'position',
      keys: [
        { id: 'k0' as KeyframeId, timeSeconds: 0, value: [0, 8, 0], interpolation: 'linear' },
        { id: 'k1' as KeyframeId, timeSeconds: 1, value: [0, 0, 0], interpolation: 'linear' },
      ],
    },
  },
};
const pinnedBasis = pinDeathAnimationsToGround(
  [pelvisBone],
  [basisPlane],
  { basis_death: basisDeathClip },
  decimateVec3Samples,
);
const endBasisY = pinnedBasis.basis_death!.channels.pelvis_pos!.keys.at(-1)!.value[1] as number;
assert.ok(
  Math.abs(endBasisY) < 0.1,
  `plane.basis double-rotated: expected endY~0, got ${endBasisY}`,
);

// STEP interpolation boundaries on pelvis.position X/Z are preserved without linear smearing.
const stepDeathClip: AnimationClip = {
  id: 'step_death' as ClipId,
  name: 'quad_death',
  durationSeconds: 1.0,
  fps: 30,
  loop: 'hold_on_last_frame',
  triggers: {},
  channels: {
    pelvis_pos: {
      id: 'pelvis_pos' as ChannelId,
      targetNodeId: pelvisBone.id,
      property: 'position',
      keys: [
        { id: 's0' as KeyframeId, timeSeconds: 0, value: [0, 8, 0], interpolation: 'step' },
        { id: 's1' as KeyframeId, timeSeconds: 0.5, value: [6, -1, 4], interpolation: 'linear' },
        { id: 's2' as KeyframeId, timeSeconds: 1.0, value: [6, -1, 4], interpolation: 'linear' },
      ],
    },
  },
};
const pinnedStep = pinDeathAnimationsToGround(
  [pelvisBone],
  [basisPlane],
  { step_death: stepDeathClip },
  decimateVec3Samples,
);
const pinnedStepCh = pinnedStep.step_death!.channels.pelvis_pos!;
assert.ok(
  pinnedStepCh.keys.some((k) => k.interpolation === 'step'),
  'expected STEP keyframe to be preserved after death ground pinning',
);
const midHold = sampleComposedNumericTransformChannel(pinnedStepCh, 0.48, { restValue: [0, 0, 0] });
const afterJump = sampleComposedNumericTransformChannel(pinnedStepCh, 0.5, {
  restValue: [0, 0, 0],
});
assert.ok(
  midHold && Math.abs(midHold[0]) < 1e-5 && Math.abs(midHold[2]) < 1e-5,
  `X/Z smeared at t=0.48: ${midHold}`,
);
assert.ok(
  afterJump && Math.abs(afterJump[0] - 6) < 1e-5 && Math.abs(afterJump[2] - 4) < 1e-5,
  `X/Z did not step at t=0.5: ${afterJump}`,
);
console.log('death pin pass ok');
