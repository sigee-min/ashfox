import type { BakedChannel, BakedClip, Quat, SkinBonePoints } from '../../animation/contract';
import { prepareBakedChannels, type PreparedBakedChannels } from '../../animation/numericChannel';
import { mirrorQuatAcrossX, quatAngleDeg, rotateVec3ByQuat } from '../../animation/quat';
import { createLazyValue } from '../../lazy';
import {
  checkDeathGroundContact,
  findMatchingAnimClip,
  minSkinY,
  prepareBakedWorldSampler,
  type MotionGateContext,
  type MotionClipPoses,
} from './motionDeathGate';
import {
  buildChannelLookup,
  poseBonesAt,
  prepareBonePoseSampler,
  transformObb,
  type PosedTransform,
} from './poseObb';
import type { AuditObb } from './primObb';

const EPS = 1e-6;
/** Max per-frame rotation delta on non-`step` tracks (degrees). */
const MAX_FRAME_JUMP_DEG = 35;
/** Max angular velocity on non-`step` tracks (deg/s). */
const MAX_ANGULAR_VEL_DEG_S = 1800;
/** Quadruped stance foot ground contact bounds: [-0.02m, +0.025m] = [-0.32u, +0.40u]. */
const MIN_QUAD_FOOT_Y_U = -0.32;
const MAX_QUAD_FOOT_Y_U = 0.4;
/** Bilateral symmetry tolerance for quad_walk and quad_trot (degrees). */
const MAX_BILATERAL_DIFF_DEG = 2.0;
/** Required negative swing flexion and hyperextension guard on knee/hock joints. */
const REQUIRED_SWING_FLEX_DEG = -25;
const MAX_SWING_EXT_DEG = 15;

const QUAD_GAIT_RE = /^quad_(?:walk|trot|canter|run|gallop)$/;
const SYMMETRIC_GAIT_RE = /^quad_(?:walk|trot)$/;
const FOOT_BONE_RE = /_(?:paw|hoof|foot)$/;
const FLEX_JOINT_RE = /^(?:front_.*_lower|back_.*_hock)$/;
const STANCE_CAST_AIM_RE =
  /^(?:.*_)?(?:idle|stance|cast|channel|aim|brace|heal|ready|guard)(?:_.*)?$/i;
const BOW_OR_SHIELD_CLIP_RE = /(?:^|_)(?:bow|shield)(?:_|$)/i;
const MAX_STANCE_TIP_BACKWARD_Z = 0.2;

const minObbYAt = (
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posed: ReadonlyMap<string, PosedTransform>,
  boneFilter?: RegExp,
): number => {
  let minY = Infinity;
  for (const obb of obbs) {
    if (boneFilter && (!obb.parentId || !boneFilter.test(obb.parentId))) continue;
    for (const c of transformObb(obb, restWorld, posed).corners) {
      if (c[1] < minY) minY = c[1];
    }
  }
  return minY;
};

const channelMaxJump = (
  ch: BakedChannel,
  frameDt: number,
): { readonly maxFrameDeg: number; readonly maxVel: number } => {
  let maxFrameDeg = 0;
  let maxVel = 0;
  for (let i = 1; i < ch.keys.length; i += 1) {
    const a = ch.keys[i - 1]!;
    const b = ch.keys[i]!;
    const dt = b.time - a.time;
    if (a.interpolation === 'step' || dt <= EPS) continue;
    const deg = quatAngleDeg(a.value as Quat, b.value as Quat);
    const vel = deg / dt;
    const stepDeg = dt <= frameDt + 1e-4 ? deg : vel * frameDt;
    if (stepDeg > maxFrameDeg) maxFrameDeg = stepDeg;
    if (vel > maxVel) maxVel = vel;
  }
  return { maxFrameDeg, maxVel };
};

const checkRotationContinuity = (clip: BakedClip, failures: string[]): void => {
  const frameDt = 1 / Math.max(1, clip.fps);
  for (const ch of clip.channels) {
    if (ch.property !== 'rotation' || ch.keys.length < 2) continue;
    const { maxFrameDeg, maxVel } = channelMaxJump(ch, frameDt);
    if (maxFrameDeg > MAX_FRAME_JUMP_DEG || maxVel > MAX_ANGULAR_VEL_DEG_S) {
      failures.push(
        `rotation_continuity(${clip.name}.${ch.jointId}): jump=${maxFrameDeg.toFixed(1)}deg, vel=${maxVel.toFixed(0)}deg/s`,
      );
    }
  }
};

const quatPitchDeg = (q: Quat): number => {
  const sign = q[3] < 0 ? -1 : 1;
  return (2 * Math.atan2(sign * q[0], sign * q[3]) * 180) / Math.PI;
};

const checkSwingFlexion = (clip: BakedClip, failures: string[]): void => {
  for (const ch of clip.channels) {
    if (ch.property !== 'rotation' || !FLEX_JOINT_RE.test(ch.jointId) || ch.keys.length === 0) {
      continue;
    }
    let minDeg = Infinity;
    let maxDeg = -Infinity;
    for (const k of ch.keys) {
      const deg = quatPitchDeg(k.value as Quat);
      if (deg < minDeg) minDeg = deg;
      if (deg > maxDeg) maxDeg = deg;
    }
    if (minDeg > REQUIRED_SWING_FLEX_DEG || maxDeg > MAX_SWING_EXT_DEG) {
      failures.push(
        `quad_swing_flexion(${clip.name}.${ch.jointId}): range=[${minDeg.toFixed(1)}, ${maxDeg.toFixed(1)}]deg`,
      );
    }
  }
};

const checkBilateralSymmetry = (
  clip: BakedClip,
  failures: string[],
  samplers: PreparedBakedChannels,
): void => {
  if (!SYMMETRIC_GAIT_RE.test(clip.name) || clip.duration <= EPS) return;
  const rotMap = new Map(
    clip.channels.filter((c) => c.property === 'rotation').map((c) => [c.jointId, c]),
  );
  for (const [id, chL] of rotMap) {
    if (!id.includes('_left_')) continue;
    const chR = rotMap.get(id.replace('_left_', '_right_'));
    if (!chR) continue;
    let maxDiff = 0;
    for (let s = 0; s < 24; s += 1) {
      const u = s / 24;
      const qL = samplers.sampleQuat(chL, u * clip.duration);
      const qR = samplers.sampleQuat(chR, ((u + 0.5) % 1) * clip.duration);
      const diff = quatAngleDeg(qL, mirrorQuatAcrossX(qR));
      if (diff > maxDiff) maxDiff = diff;
    }
    if (maxDiff > MAX_BILATERAL_DIFF_DEG) {
      failures.push(`quad_symmetry(${clip.name}.${id}): diff=${maxDiff.toFixed(2)}deg (> 2deg)`);
    }
  }
};

const sampleObbFootMinY = (
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  source: NonNullable<MotionClipPoses['source']>,
): number => {
  let minY = Infinity;
  for (let s = 0; s <= 32; s += 1) {
    const y = minObbYAt(obbs, restWorld, source.sample((s / 32) * source.duration), FOOT_BONE_RE);
    if (y < minY) minY = y;
  }
  return minY;
};

const sampleSkinFootMinY = (
  skinBounds: readonly SkinBonePoints[],
  clip: BakedClip,
  sample: NonNullable<MotionClipPoses['baked']>,
): number => {
  const footBounds = skinBounds.filter((b) => FOOT_BONE_RE.test(b.boneId));
  if (footBounds.length === 0) return Infinity;
  let minY = Infinity;
  for (let s = 0; s <= 32; s += 1) {
    const y = minSkinY(footBounds, sample((s / 32) * clip.duration));
    if (y < minY) minY = y;
  }
  return minY;
};

const checkQuadFootGroundContact = (
  clip: BakedClip,
  ctx: MotionGateContext,
  restWorld: ReadonlyMap<string, PosedTransform> | null,
  failures: string[],
  poses: MotionClipPoses,
): void => {
  let minFootY = Infinity;
  if (ctx.obbs && restWorld && poses.source) {
    minFootY = sampleObbFootMinY(ctx.obbs, restWorld, poses.source);
  } else if (ctx.skinBounds && poses.baked) {
    minFootY = sampleSkinFootMinY(ctx.skinBounds, clip, poses.baked);
  }
  if (Number.isFinite(minFootY) && (minFootY < MIN_QUAD_FOOT_Y_U || minFootY > MAX_QUAD_FOOT_Y_U)) {
    failures.push(
      `quad_ground_contact(${clip.name}): minFootY=${minFootY.toFixed(2)}u outside [${MIN_QUAD_FOOT_Y_U}, ${MAX_QUAD_FOOT_Y_U}]u`,
    );
  }
};

const sampleWeaponDirZ = (
  ctx: MotionGateContext,
  poses: MotionClipPoses,
  t: number,
): number | null => {
  const pose =
    ctx.model?.scene.nodes['weapon']?.kind === 'bone'
      ? poses.source?.sample(t).get('weapon')
      : poses.baked?.(t, ['weapon']).get('weapon');
  return pose ? rotateVec3ByQuat([0, 0, -1], pose.quat)[2] : null;
};

const checkWeaponStanceAimForward = (
  clip: BakedClip,
  ctx: MotionGateContext,
  failures: string[],
  poses: MotionClipPoses,
): void => {
  if (!STANCE_CAST_AIM_RE.test(clip.name) || BOW_OR_SHIELD_CLIP_RE.test(clip.name)) return;
  if (
    ctx.model?.scene.nodes['weapon']?.kind !== 'bone' &&
    !ctx.joints?.some((j) => j.id === 'weapon')
  )
    return;
  let worstZ = -Infinity;
  let worstT = 0;
  for (let s = 0; s <= 16; s += 1) {
    const t = (s / 16) * clip.duration;
    const dz = sampleWeaponDirZ(ctx, poses, t);
    if (dz !== null && dz > worstZ) {
      worstZ = dz;
      worstT = t;
    }
  }
  if (worstZ > MAX_STANCE_TIP_BACKWARD_Z + 1e-4) {
    failures.push(
      `weapon_forward_direction(${clip.name}@${worstT.toFixed(2)}s): dir.z=${worstZ.toFixed(2)} (> +${MAX_STANCE_TIP_BACKWARD_Z.toFixed(2)})`,
    );
  }
};

const prepareClipPoses = (
  clip: BakedClip,
  ctx: MotionGateContext,
  samplers: PreparedBakedChannels,
): MotionClipPoses => {
  const model = ctx.model;
  const animClip = model && findMatchingAnimClip(model, clip);
  const joints = ctx.joints;
  const source =
    model && animClip
      ? createLazyValue(() =>
          prepareBonePoseSampler(model.scene.nodes, buildChannelLookup(animClip)),
        )
      : null;
  const baked = joints
    ? createLazyValue(() => prepareBakedWorldSampler(joints, clip.channels, samplers))
    : null;
  return {
    source:
      source && animClip
        ? { duration: animClip.durationSeconds, sample: (t) => source()(t) }
        : null,
    baked: baked ? (t, ids) => baked()(t, ids) : null,
  };
};

/** Evaluate hard motion physics and biomechanical gates across all clips. */
export const evaluateHardMotionGates = (
  ctx: MotionGateContext,
  samplers = prepareBakedChannels(ctx.clips.flatMap((clip) => clip.channels)),
): readonly string[] => {
  const failures: string[] = [];
  const restWorld = ctx.model ? poseBonesAt(ctx.model.scene.nodes, new Map(), 0) : null;
  for (const clip of ctx.clips) {
    const poses = prepareClipPoses(clip, ctx, samplers);
    checkRotationContinuity(clip, failures);
    checkDeathGroundContact(clip, ctx, restWorld, failures, poses, samplers);
    checkWeaponStanceAimForward(clip, ctx, failures, poses);
    if (QUAD_GAIT_RE.test(clip.name)) {
      checkSwingFlexion(clip, failures);
      checkBilateralSymmetry(clip, failures, samplers);
      checkQuadFootGroundContact(clip, ctx, restWorld, failures, poses);
    }
  }
  return failures;
};
