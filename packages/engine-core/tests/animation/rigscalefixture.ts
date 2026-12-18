import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import type { BakedClip, ClipSpec, JointTrack, Quat, RigJoint } from '../../src/animation/contract';
import { prepareBakedChannels } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { multiplyMat4, trsMat4 } from '../../src/math/affine';
import type { Vec3 } from '../../src/model/identity';

export type LocalTrs = {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
};

export type LocalPose = Readonly<Record<string, LocalTrs>>;

export const joint = (
  id: string,
  parentId: string | null,
  restPosition: Vec3,
  restScale: Vec3 = [1, 1, 1],
): RigJoint => ({
  id,
  parentId,
  role: parentId === null ? 'root' : 'prop',
  channels: ['position', 'rotation', 'scale'],
  restPosition,
  restRotation: IDENTITY_QUAT,
  restScale,
});

export const trs = (
  position: Vec3,
  rotationDeg: Vec3 = [0, 0, 0],
  scale: Vec3 = [1, 1, 1],
): LocalTrs => ({
  position,
  rotation: quatFromEulerXyzDeg(rotationDeg),
  scale,
});

/** Exported/rendered authority: glTF node matrices composed parent-first (`M_parent * TRS`). */
export const exportedWorld = (
  joints: readonly RigJoint[],
  pose: LocalPose,
): Map<string, number[]> => {
  const out = new Map<string, number[]>();
  for (const j of joints) {
    const local = pose[j.id]!;
    const m = trsMat4(local.position, local.rotation, local.scale);
    out.set(j.id, j.parentId ? multiplyMat4(out.get(j.parentId)!, m) : m);
  }
  return out;
};

export const matPoint = (m: readonly number[], v: Vec3): Vec3 => [
  m[0]! * v[0] + m[4]! * v[1] + m[8]! * v[2] + m[12]!,
  m[1]! * v[0] + m[5]! * v[1] + m[9]! * v[2] + m[13]!,
  m[2]! * v[0] + m[6]! * v[1] + m[10]! * v[2] + m[14]!,
];

export const assertVecClose = (actual: Vec3, expected: Vec3, tol: number, label: string): void => {
  const err = Math.hypot(actual[0] - expected[0], actual[1] - expected[1], actual[2] - expected[2]);
  assert.ok(err <= tol, `${label}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
};

export const track = (
  jointId: string,
  property: 'position' | 'rotation' | 'scale',
  keys: readonly [number, Vec3][],
): JointTrack => ({
  jointId,
  property,
  keys: keys.map(([time, value]) => ({
    time,
    value,
    curve: { kind: 'linear' },
  })),
});

/** Exported world matrices of a baked clip at time `t` (absent channels hold rest). */
export const bakedExportedWorld = (clip: ClipSpec, baked: BakedClip, t: number) => {
  const channel = (id: string, property: 'position' | 'rotation' | 'scale') =>
    baked.channels.find((c) => c.jointId === id && c.property === property);
  const prepared = prepareBakedChannels(baked.channels);
  const pose: Record<string, LocalTrs> = {};
  for (const j of clip.rig.joints) {
    pose[j.id] = {
      position: prepared.sampleVec3(channel(j.id, 'position'), t, j.restPosition),
      rotation: prepared.sampleQuat(channel(j.id, 'rotation'), t, j.restRotation),
      scale: prepared.sampleVec3(channel(j.id, 'scale'), t, j.restScale),
    };
  }
  return exportedWorld(clip.rig.joints, pose);
};

export const ikLegClip = (
  id: string,
  joints: readonly RigJoint[],
  tracks: readonly JointTrack[],
  pole: Vec3 = [0, 0, 1],
): ClipSpec => ({
  id,
  name: id,
  duration: 1,
  fps: 20,
  loop: 'once',
  rig: {
    joints,
    ikLimbs: [
      {
        id: 'leg',
        chain: ['thigh', 'shin'],
        endEffectorId: 'foot',
        pole,
        ground: 0,
        footLockWindows: [{ start: 0, end: 1 }],
      },
    ],
  },
  layers: [{ id: 'base', mode: 'base', tracks }],
});

export const legClip = (id: string, hipRestScale: Vec3, tracks: readonly JointTrack[]): ClipSpec =>
  ikLegClip(
    id,
    [
      joint('hip', null, [0, 3.6, 0], hipRestScale),
      joint('thigh', 'hip', [0.3, 0, 0]),
      joint('shin', 'thigh', [0, -1, 0]),
      joint('foot', 'shin', [0, -1, 0]),
    ],
    tracks,
  );

/**
 * The IK solve must land the exported (glTF-composed) foot on its planted ground anchor and
 * keep each exported segment at the scaled length the solver measured.
 */
export const assertPlantedInExportSpace = (
  clip: ClipSpec,
  segScaleAt: (t: number) => number,
): void => {
  const baked = bakeClip(clip);
  const footAt = (t: number) =>
    matPoint(bakedExportedWorld(clip, baked, t).get('foot')!, [0, 0, 0]);
  const anchor = footAt(0.2);
  assert.ok(Math.abs(anchor[1]) < 0.02, `${clip.id}: planted foot on ground (${anchor[1]})`);
  for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) {
    const world = bakedExportedWorld(clip, baked, t);
    const at = (id: string) => matPoint(world.get(id)!, [0, 0, 0]);
    assertVecClose(at('foot'), anchor, 0.03, `${clip.id}: planted foot@${t}`);
    const s = segScaleAt(t);
    const upper = Math.hypot(
      ...([0, 1, 2].map((k) => at('shin')[k]! - at('thigh')[k]!) as [number, number, number]),
    );
    assert.ok(
      Math.abs(upper - s) < 1e-3,
      `${clip.id}: exported upper segment ${upper} vs ${s}@${t}`,
    );
  }
};

/**
 * IK under non-uniform ancestor scale + rotated hierarchy (sheared parent space):
 * exported glTF foot lands on the ground anchor and knee bends toward the world pole.
 */
export const assertNonUniformIkPlanted = (clip: ClipSpec, pole: Vec3): void => {
  const baked = bakeClip(clip);
  const at = (world: ReadonlyMap<string, number[]>, id: string): Vec3 =>
    matPoint(world.get(id)!, [0, 0, 0]);
  const anchor = at(bakedExportedWorld(clip, baked, 0.2), 'foot');
  assert.ok(Math.abs(anchor[1]) < 0.02, `${clip.id}: planted foot on ground (${anchor[1]})`);
  for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) {
    const world = bakedExportedWorld(clip, baked, t);
    const hip = at(world, 'thigh');
    const knee = at(world, 'shin');
    const foot = at(world, 'foot');
    assertVecClose(foot, anchor, 0.03, `${clip.id}: planted foot@${t}`);
    const hf: Vec3 = [foot[0] - hip[0], foot[1] - hip[1], foot[2] - hip[2]];
    const hk: Vec3 = [knee[0] - hip[0], knee[1] - hip[1], knee[2] - hip[2]];
    const hfLen2 = hf[0] * hf[0] + hf[1] * hf[1] + hf[2] * hf[2];
    const proj = (hk[0] * hf[0] + hk[1] * hf[1] + hk[2] * hf[2]) / hfLen2;
    const bend: Vec3 = [hk[0] - proj * hf[0], hk[1] - proj * hf[1], hk[2] - proj * hf[2]];
    const poleDot = bend[0] * pole[0] + bend[1] * pole[1] + bend[2] * pole[2];
    assert.ok(poleDot > 0.05, `${clip.id}: knee bends toward world pole@${t} (${poleDot})`);
  }
};
