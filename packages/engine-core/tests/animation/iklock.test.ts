import assert from 'node:assert/strict';
import {
  mulQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
  rotateVec3ByQuat,
  slerpQuat,
} from '../../src/animation/quat';
import type { Quat } from '../../src/animation/contract';
import type { AnimationClip } from '../../src/model';
import type { Vec3 } from '../../src/model/identity';
import { channelOf, compileCreature, diagnosticCodes, onlyClip } from './authorfixture';

const IDENTITY: Quat = [0, 0, 0, 1];

const sampleQuat = (clip: AnimationClip, node: string, t: number): Quat => {
  const ch = channelOf(clip, node, 'rotation');
  if (!ch) return IDENTITY;
  const keys = ch.keys;
  const i = keys.findIndex((k, idx) => idx === keys.length - 1 || t <= keys[idx + 1]!.timeSeconds);
  const a = keys[i]!;
  const b = keys[Math.min(keys.length - 1, i + 1)]!;
  const span = b.timeSeconds - a.timeSeconds;
  const u = span > 1e-9 ? Math.max(0, Math.min(1, (t - a.timeSeconds) / span)) : 0;
  const q = (k: typeof a): Quat =>
    (k.quaternion as Quat | undefined) ??
    quatFromEulerXyzDeg(k.value.map(Number) as unknown as Vec3);
  return slerpQuat(q(a), q(b), u);
};

const sampleVec = (clip: AnimationClip, node: string, t: number): Vec3 => {
  const ch = channelOf(clip, node, 'position');
  if (!ch) return [0, 0, 0];
  const keys = ch.keys;
  const i = keys.findIndex((k, idx) => idx === keys.length - 1 || t <= keys[idx + 1]!.timeSeconds);
  const a = keys[i]!;
  const b = keys[Math.min(keys.length - 1, i + 1)]!;
  const span = b.timeSeconds - a.timeSeconds;
  const u = span > 1e-9 ? Math.max(0, Math.min(1, (t - a.timeSeconds) / span)) : 0;
  const av = a.value.map(Number);
  const bv = b.value.map(Number);
  return [0, 1, 2].map((k) => av[k]! + (bv[k]! - av[k]!) * u) as unknown as Vec3;
};

/** Forward kinematics of the left foot pivot (all rest rotations are identity). */
const leftFootWorld = (clip: AnimationClip, t: number): Vec3 => {
  const pelvisOffset = sampleVec(clip, 'pelvis', t);
  const pelvisRot = sampleQuat(clip, 'pelvis', t);
  const pelvis: Vec3 = [pelvisOffset[0], 8 + pelvisOffset[1], pelvisOffset[2]];
  const thighRot = mulQuat(pelvisRot, sampleQuat(clip, 'left_thigh', t));
  const shinRot = mulQuat(thighRot, sampleQuat(clip, 'left_shin', t));
  const hipOff = rotateVec3ByQuat([-2, 0, 0], pelvisRot);
  const knee = rotateVec3ByQuat([0, -4, 0], thighRot);
  const ankle = rotateVec3ByQuat([0, -4, 0], shinRot);
  return [0, 1, 2].map((k) => pelvis[k]! + hipOff[k]! + knee[k]! + ankle[k]!) as unknown as Vec3;
};

const KICK_TRACK = `
    track left_thigh.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (60deg, 0deg, 0deg) linear;
      key 1s = (0deg, 0deg, 0deg) linear;
    }`;

// R4-27: a rig ik_limb never rewrites a motion that does not opt in, on static or bake paths.
for (const bakeForcing of [
  '',
  'track pelvis.position { key 0s = (0u, 0u, 0u) smooth; key 1s = (0u, 0.5u, 0u) smooth; }',
]) {
  const compiled = compileCreature(
    `  motion kick for Rig { duration = 1s; fps = 20; loop = once; ${KICK_TRACK}\n    ${bakeForcing}\n  }`,
    ['kick'],
  );
  assert.ok(compiled.ok, JSON.stringify(diagnosticCodes(compiled)));
  if (!compiled.ok) continue;
  const clip = onlyClip(compiled.document);
  const kicked = sampleQuat(clip, 'left_thigh', 0.5);
  assert.ok(
    quatAngleDeg(kicked, quatFromEulerXyzDeg([60, 0, 0])) < 1,
    `authored kick survives (${bakeForcing ? 'bake' : 'static'} path)`,
  );
  assert.equal(channelOf(clip, 'right_thigh', 'rotation'), undefined, 'no IK on idle leg');
}

// R4-28: foot_lock windows are clip seconds, also past 1s in a 2s clip.
const plant = compileCreature(
  `  motion plant for Rig {
    duration = 2s; fps = 20; loop = once;
    track pelvis.position { key 0s = (0u, 0u, 0u) linear; key 2s = (0u, 0u, -4u) linear; }
    ik leg_l { foot_lock = 1.0s..1.6s; }
  }`,
  ['plant'],
);
assert.ok(plant.ok, JSON.stringify(diagnosticCodes(plant)));
if (plant.ok) {
  const clip = onlyClip(plant.document);
  const locked = [1.12, 1.3, 1.48].map((t) => leftFootWorld(clip, t));
  for (const p of locked) {
    const drift = Math.hypot(p[0] - locked[0]![0], p[1] - locked[0]![1], p[2] - locked[0]![2]);
    assert.ok(drift < 0.1, `foot stays planted inside the seconds window (drift ${drift})`);
  }
  const free = [0.2, 0.8].map((t) => leftFootWorld(clip, t));
  assert.ok(
    Math.abs(free[0]![2] - free[1]![2]) > 0.9,
    'foot follows the pelvis outside the window',
  );
}

// R4-28: windows must lie inside 0..duration in order; IK limbs must exist and be measurable.
for (const [ik, code] of [
  ['ik leg_l { foot_lock = 0.6s..0.2s; }', 'asset.invalid-motion-key'],
  ['ik leg_l { foot_lock = 0.5s..1.4s; }', 'asset.invalid-motion-key'],
  ['ik leg_x { foot_lock = 0.1s..0.2s; }', 'asset.invalid-property'],
] as const) {
  const bad = compileCreature(
    `  motion bad for Rig { duration = 1s; fps = 20; loop = once; ${KICK_TRACK}\n    ${ik}\n  }`,
    ['bad'],
  );
  assert.ok(diagnosticCodes(bad).includes(code), `${ik} -> ${code}: ${diagnosticCodes(bad)}`);
}

console.log('ik opt-in and foot lock seconds ok');
