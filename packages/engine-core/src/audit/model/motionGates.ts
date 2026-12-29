import type { BakedClip, Quat } from '../../animation/contract';
import { deathPartition, isDeathCollapseClip } from '../../animation/deathPin';
import { EPS } from '../../animation/footLock';
import { quatAngleDeg } from '../../animation/quat';
import {
  buildChannelLookup,
  prepareBonePoseSampler,
  type BonePoseSampler,
  type WorldPose,
} from '../../animation/worldPose';
import { createLazyValue } from '../../lazy';
import type { CompiledModel } from '../../model/compiled';
import type { AnimationClip } from '../../model/motion';
import type { BoneNode } from '../../model/scene';
import { rotateVec3ByQuat } from '../../model/transform';
import type { AuditObb } from './geometry';
import { transformObb } from './poseObb';
import { checksAim, MAX_STANCE_TIP_BACKWARD_Z } from './weaponGripAxis';

/** Max per-frame rotation delta on non-`step` tracks (degrees). */
const MAX_FRAME_JUMP_DEG = 35;
/** Max angular velocity on non-`step` tracks (deg/s). */
const MAX_ANGULAR_VEL_DEG_S = 1800;
/** Stance foot ground contact bounds: [-0.02m, +0.025m] = [-0.32u, +0.40u]. */
const MIN_FOOT_Y_U = -0.32;
const MAX_FOOT_Y_U = 0.4;
/** Max allowed upward pelvis pop above rest during death/collapse (+0.02m = +0.32u). */
const MAX_DEATH_PELVIS_POP_U = 0.32;
/** Settled death clip posed minY bounds and core/levitation thresholds (in Ashfox units). */
const MIN_DEATH_FINAL_Y_U = -0.16;
const MIN_DEATH_MID_Y_U = -0.25;
const MAX_DEATH_CORE_Y_U = 1.2;
const DEATH_LEVITATION_DELTA_U = 0.35;
const MIN_DEATH_LEVITATION_FLOOR_U = 0.5;

const hasRotationContinuityFailure = (clip: BakedClip): boolean => {
  const frameDt = 1 / Math.max(1, clip.fps);
  for (const ch of clip.channels) {
    if (ch.property !== 'rotation' || ch.keys.length < 2) continue;
    for (let i = 1; i < ch.keys.length; i += 1) {
      const a = ch.keys[i - 1]!;
      const b = ch.keys[i]!;
      const dt = b.time - a.time;
      if (a.interpolation === 'step' || dt <= EPS) continue;
      const deg = quatAngleDeg(a.value as Quat, b.value as Quat);
      const vel = deg / dt;
      const stepDeg = dt <= frameDt + 1e-4 ? deg : vel * frameDt;
      if (stepDeg > MAX_FRAME_JUMP_DEG || vel > MAX_ANGULAR_VEL_DEG_S) return true;
    }
  }
  return false;
};

const hasFootGroundFailure = (
  footObbs: readonly AuditObb[],
  duration: number,
  restWorld: ReadonlyMap<string, WorldPose>,
  samplePose: BonePoseSampler,
): boolean => {
  if (footObbs.length === 0) return false;
  let minFootY = Infinity;
  for (let s = 0; s <= 32; s += 1) {
    const posed = samplePose((s / 32) * duration);
    for (const obb of footObbs) {
      const y = transformObb(obb, restWorld, posed).aabbMin[1];
      if (y < minFootY) minFootY = y;
    }
  }
  return Number.isFinite(minFootY) && (minFootY < MIN_FOOT_Y_U || minFootY > MAX_FOOT_Y_U);
};

const hasWeaponAimFailure = (
  purpose: AnimationClip['purpose'],
  duration: number,
  held: string | undefined,
  samplePose: BonePoseSampler,
): boolean => {
  if (!held || !checksAim(purpose)) return false;
  for (let s = 0; s <= 16; s += 1) {
    const pose = samplePose((s / 16) * duration).get(held);
    if (pose && rotateVec3ByQuat([0, 0, -1], pose.quat)[2] > MAX_STANCE_TIP_BACKWARD_Z + 1e-4) {
      return true;
    }
  }
  return false;
};

const maxPelvisRelY = (animClip: AnimationClip, hipId: string | undefined): number => {
  const ch = Object.values(animClip.channels).find(
    (c) => c.targetNodeId === hipId && c.property === 'position',
  );
  return ch && ch.keys.length > 0
    ? Math.max(...ch.keys.map((k) => (typeof k.value[1] === 'number' ? k.value[1] : 0)))
    : 0;
};

const sampleObbFrameMetrics = (
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, WorldPose>,
  posed: ReadonlyMap<string, WorldPose>,
  roles: ReturnType<typeof deathPartition>,
  hasBody: boolean,
  hasCore: boolean,
) => {
  let minAll = Infinity;
  let minBody = Infinity;
  let minCore = Infinity;
  for (const obb of obbs) {
    const pid = obb.parentId ?? '';
    const obbMinY = transformObb(obb, restWorld, posed).aabbMin[1];
    if (obbMinY < minAll) minAll = obbMinY;
    if ((!hasBody || !roles.isGear(pid)) && obbMinY < minBody) minBody = obbMinY;
    if (hasCore && roles.isCore(pid) && obbMinY < minCore) minCore = obbMinY;
  }
  return { minAll, minBody, minCore };
};

const hasDeathGroundFailure = (
  animClip: AnimationClip,
  bones: readonly BoneNode[],
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, WorldPose>,
  samplePose: BonePoseSampler,
): boolean => {
  if (!isDeathCollapseClip(animClip.purpose, animClip.loop)) return false;
  const hipId = bones.find((b) => b.role === 'hips')?.id;
  if (maxPelvisRelY(animClip, hipId) > MAX_DEATH_PELVIS_POP_U + 1e-4) return true;
  if (obbs.length === 0) return false;
  const roles = deathPartition(bones);
  const hasCore = obbs.some((o) => roles.isCore(o.parentId ?? ''));
  const hasBody = obbs.some((o) => !roles.isGear(o.parentId ?? ''));
  const frameAt = (posed: ReadonlyMap<string, WorldPose>) =>
    sampleObbFrameMetrics(obbs, restWorld, posed, roles, hasBody, hasCore);
  const restMinBodyY = frameAt(restWorld).minBody;
  let globalMinAllY = Infinity;
  let maxMidBodyY = -Infinity;
  let finalMinAllY = Infinity;
  let finalMinCoreY = Infinity;
  const steps = 40;
  for (let s = 0; s <= steps; s += 1) {
    const frame = frameAt(samplePose((s / steps) * animClip.durationSeconds));
    if (frame.minAll < globalMinAllY) globalMinAllY = frame.minAll;
    if (frame.minBody > maxMidBodyY) maxMidBodyY = frame.minBody;
    if (s === steps) {
      finalMinAllY = frame.minAll;
      finalMinCoreY = frame.minCore;
    }
  }
  const levLimit = Math.max(restMinBodyY + DEATH_LEVITATION_DELTA_U, MIN_DEATH_LEVITATION_FLOOR_U);
  return (
    finalMinAllY < MIN_DEATH_FINAL_Y_U ||
    globalMinAllY < MIN_DEATH_MID_Y_U ||
    (Number.isFinite(finalMinCoreY) && finalMinCoreY > MAX_DEATH_CORE_Y_U) ||
    (Number.isFinite(maxMidBodyY) && maxMidBodyY > levLimit + 1e-4)
  );
};

/** Return true if any clip violates hard motion physics or biomechanical gates. */
export const hasHardMotionGateFailure = (
  model: CompiledModel,
  clips: readonly BakedClip[],
  bones: readonly BoneNode[],
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, WorldPose>,
): boolean => {
  const hasLocomotionFeet = bones.some(
    (b) => b.locomotion === 'quadruped' || b.locomotion === 'biped',
  );
  const feet = new Set(
    bones.filter((b) => b.limb === 'leg' && b.role === 'end_limb').map((b) => b.id),
  );
  const footObbs =
    hasLocomotionFeet && feet.size > 0
      ? obbs.filter((o) => o.parentId !== null && feet.has(o.parentId))
      : [];
  const held = bones.find((b) => b.role === 'prop' && b.attachment === 'held')?.id;
  for (const clip of clips) {
    if (hasRotationContinuityFailure(clip)) return true;
    const animClip = model.animations[clip.id];
    if (!animClip) continue;
    const sample = createLazyValue(() =>
      prepareBonePoseSampler(model.scene.nodes, buildChannelLookup(animClip)),
    );
    const samplePose: BonePoseSampler = (t) => sample()(t);
    if (hasDeathGroundFailure(animClip, bones, obbs, restWorld, samplePose)) return true;
    if (hasWeaponAimFailure(animClip.purpose, animClip.durationSeconds, held, samplePose)) {
      return true;
    }
    if (
      footObbs.length > 0 &&
      (clip.purpose === 'symmetric_stride' || clip.purpose === 'stride') &&
      hasFootGroundFailure(footObbs, animClip.durationSeconds, restWorld, samplePose)
    ) {
      return true;
    }
  }
  return false;
};
