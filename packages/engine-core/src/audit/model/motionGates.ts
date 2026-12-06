import type {
  BakedChannel,
  BakedClip,
  Quat,
  RigJoint,
  SkinBonePoints,
} from '../../animation/contract';
import { isDeathCollapseClip } from '../../animation/deathPin';
import {
  IDENTITY_QUAT,
  mirrorQuatAcrossX,
  mulQuat,
  quatAngleDeg,
  rotateVec3ByQuat,
  slerpQuat,
} from '../../animation/quat';
import { add3, mul3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip } from '../../model/motion';
import { buildChannelLookup, poseBonesAt, transformObb, type PosedTransform } from './poseObb';
import type { AuditObb } from './primObb';

const EPS = 1e-6;
/** Max per-frame rotation delta on non-`step` tracks (degrees). */
const MAX_FRAME_JUMP_DEG = 35;
/** Max angular velocity on non-`step` tracks (deg/s). */
const MAX_ANGULAR_VEL_DEG_S = 1800;
/** Max allowed upward pelvis pop above rest during death/collapse (+0.02m = +0.32u). */
const MAX_DEATH_PELVIS_POP_U = 0.32;
/** Settled death clip posed minY bounds: [-0.01m, +0.03m] = [-0.16u, +0.48u]. */
const MIN_DEATH_FINAL_Y_U = -0.16;
const MAX_DEATH_FINAL_Y_U = 0.48;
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

interface MotionGateContext {
  readonly clips: readonly BakedClip[];
  readonly joints?: readonly RigJoint[];
  readonly model?: CompiledModel;
  readonly obbs?: readonly AuditObb[];
  readonly skinBounds?: readonly SkinBonePoints[];
}

interface WorldPose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

const IDENTITY_WORLD: WorldPose = { pos: [0, 0, 0], quat: IDENTITY_QUAT, scale: [1, 1, 1] };

const sampleBakedVec3 = (ch: BakedChannel | undefined, time: number, fallback: Vec3): Vec3 => {
  if (!ch || ch.keys.length === 0) return fallback;
  const keys = ch.keys;
  if (time <= keys[0]!.time + EPS) return keys[0]!.value as Vec3;
  if (time >= keys[keys.length - 1]!.time - EPS) return keys[keys.length - 1]!.value as Vec3;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (time > b.time) continue;
    if (a.interpolation === 'step') return a.value as Vec3;
    const u = Math.max(0, Math.min(1, (time - a.time) / Math.max(EPS, b.time - a.time)));
    const va = a.value as Vec3;
    const vb = b.value as Vec3;
    return [va[0] + (vb[0] - va[0]) * u, va[1] + (vb[1] - va[1]) * u, va[2] + (vb[2] - va[2]) * u];
  }
  return fallback;
};

const sampleBakedQuat = (ch: BakedChannel | undefined, time: number, fallback: Quat): Quat => {
  if (!ch || ch.keys.length === 0) return fallback;
  const keys = ch.keys;
  if (time <= keys[0]!.time + EPS) return keys[0]!.value as Quat;
  if (time >= keys[keys.length - 1]!.time - EPS) return keys[keys.length - 1]!.value as Quat;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (time > b.time) continue;
    if (a.interpolation === 'step') return a.value as Quat;
    const u = Math.max(0, Math.min(1, (time - a.time) / Math.max(EPS, b.time - a.time)));
    return slerpQuat(a.value as Quat, b.value as Quat, u);
  }
  return fallback;
};

const resolveBakedJointWorld = (
  id: string,
  jointMap: ReadonlyMap<string, RigJoint>,
  chMap: ReadonlyMap<string, BakedChannel>,
  time: number,
  world: Map<string, WorldPose>,
  visiting: Set<string>,
): WorldPose => {
  const cached = world.get(id);
  if (cached) return cached;
  const joint = jointMap.get(id);
  if (!joint || visiting.has(id)) return IDENTITY_WORLD;
  const lPos = sampleBakedVec3(chMap.get(`${id}:position`), time, joint.restPosition);
  const lQuat = sampleBakedQuat(chMap.get(`${id}:rotation`), time, joint.restRotation);
  const lScale = sampleBakedVec3(chMap.get(`${id}:scale`), time, joint.restScale);
  if (!joint.parentId) {
    const val: WorldPose = { pos: lPos, quat: lQuat, scale: lScale };
    world.set(id, val);
    return val;
  }
  visiting.add(id);
  const p = resolveBakedJointWorld(joint.parentId, jointMap, chMap, time, world, visiting);
  visiting.delete(id);
  const val: WorldPose = {
    pos: add3(p.pos, rotateVec3ByQuat(mul3(lPos, p.scale), p.quat)),
    quat: mulQuat(p.quat, lQuat),
    scale: mul3(p.scale, lScale),
  };
  world.set(id, val);
  return val;
};

const minSkinYAt = (
  skinBounds: readonly SkinBonePoints[],
  joints: readonly RigJoint[],
  clip: BakedClip,
  time: number,
): number => {
  const jointMap = new Map(joints.map((j) => [j.id, j]));
  const chMap = new Map(clip.channels.map((c) => [`${c.jointId}:${c.property}`, c]));
  const world = new Map<string, WorldPose>();
  for (const j of joints) resolveBakedJointWorld(j.id, jointMap, chMap, time, world, new Set());
  let minY = Infinity;
  for (const entry of skinBounds) {
    const pose = world.get(entry.boneId);
    if (!pose) continue;
    for (const pt of entry.localPoints) {
      const y = add3(pose.pos, rotateVec3ByQuat(mul3(pt, pose.scale), pose.quat))[1];
      if (y < minY) minY = y;
    }
  }
  return minY;
};

const minObbYAt = (
  model: CompiledModel,
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  animClip: AnimationClip,
  time: number,
  boneFilter?: RegExp,
): number => {
  const posed = poseBonesAt(model.scene.nodes, buildChannelLookup(animClip), time);
  let minY = Infinity;
  for (const obb of obbs) {
    if (boneFilter && (!obb.parentId || !boneFilter.test(obb.parentId))) continue;
    for (const c of transformObb(obb, restWorld, posed).corners) {
      if (c[1] < minY) minY = c[1];
    }
  }
  return minY;
};

const findMatchingAnimClip = (model: CompiledModel, clip: BakedClip): AnimationClip | undefined =>
  model.animations[clip.id] ?? Object.values(model.animations).find((a) => a.name === clip.name);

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

const maxPelvisRelY = (clip: BakedClip, ctx: MotionGateContext): number => {
  const animClip = ctx.model ? findMatchingAnimClip(ctx.model, clip) : undefined;
  if (animClip) {
    const ch = Object.values(animClip.channels).find(
      (c) => c.targetNodeId === 'pelvis' && c.property === 'position',
    );
    return ch && ch.keys.length > 0
      ? Math.max(...ch.keys.map((k) => (typeof k.value[1] === 'number' ? k.value[1] : 0)))
      : 0;
  }
  const pelvisCh = clip.channels.find((c) => c.jointId === 'pelvis' && c.property === 'position');
  if (!pelvisCh || pelvisCh.keys.length === 0) return 0;
  const restY =
    ctx.joints?.find((j) => j.id === 'pelvis' || j.role === 'pelvis')?.restPosition[1] ?? 0;
  return Math.max(...pelvisCh.keys.map((k) => (k.value as Vec3)[1] - restY));
};

const checkDeathGroundContact = (
  clip: BakedClip,
  ctx: MotionGateContext,
  restWorld: ReadonlyMap<string, PosedTransform> | null,
  failures: string[],
): void => {
  if (!isDeathCollapseClip(clip.name, clip.loopMode ?? clip.loop)) return;
  const popY = maxPelvisRelY(clip, ctx);
  if (popY > MAX_DEATH_PELVIS_POP_U + 1e-4) {
    failures.push(
      `death_pelvis_pop(${clip.name}): maxPelvisRelY=${popY.toFixed(2)}u (> ${MAX_DEATH_PELVIS_POP_U}u)`,
    );
  }
  let finalMinY = Infinity;
  const animClip = ctx.model ? findMatchingAnimClip(ctx.model, clip) : undefined;
  if (ctx.model && ctx.obbs && ctx.obbs.length > 0 && restWorld && animClip) {
    finalMinY = minObbYAt(ctx.model, ctx.obbs, restWorld, animClip, animClip.durationSeconds);
  } else if (ctx.skinBounds && ctx.skinBounds.length > 0 && ctx.joints && ctx.joints.length > 0) {
    finalMinY = minSkinYAt(ctx.skinBounds, ctx.joints, clip, clip.duration);
  }
  if (
    Number.isFinite(finalMinY) &&
    (finalMinY < MIN_DEATH_FINAL_Y_U || finalMinY > MAX_DEATH_FINAL_Y_U)
  ) {
    failures.push(
      `death_ground_contact(${clip.name}): finalMinY=${finalMinY.toFixed(2)}u outside [${MIN_DEATH_FINAL_Y_U}, ${MAX_DEATH_FINAL_Y_U}]u`,
    );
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

const checkBilateralSymmetry = (clip: BakedClip, failures: string[]): void => {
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
      const qL = sampleBakedQuat(chL, u * clip.duration, IDENTITY_QUAT);
      const qR = sampleBakedQuat(chR, ((u + 0.5) % 1) * clip.duration, IDENTITY_QUAT);
      const diff = quatAngleDeg(qL, mirrorQuatAcrossX(qR));
      if (diff > maxDiff) maxDiff = diff;
    }
    if (maxDiff > MAX_BILATERAL_DIFF_DEG) {
      failures.push(`quad_symmetry(${clip.name}.${id}): diff=${maxDiff.toFixed(2)}deg (> 2deg)`);
    }
  }
};

const sampleObbFootMinY = (
  model: CompiledModel,
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  animClip: AnimationClip,
): number => {
  let minY = Infinity;
  for (let s = 0; s <= 32; s += 1) {
    const y = minObbYAt(
      model,
      obbs,
      restWorld,
      animClip,
      (s / 32) * animClip.durationSeconds,
      FOOT_BONE_RE,
    );
    if (y < minY) minY = y;
  }
  return minY;
};

const sampleSkinFootMinY = (
  skinBounds: readonly SkinBonePoints[],
  joints: readonly RigJoint[],
  clip: BakedClip,
): number => {
  const footBounds = skinBounds.filter((b) => FOOT_BONE_RE.test(b.boneId));
  if (footBounds.length === 0) return Infinity;
  let minY = Infinity;
  for (let s = 0; s <= 32; s += 1) {
    const y = minSkinYAt(footBounds, joints, clip, (s / 32) * clip.duration);
    if (y < minY) minY = y;
  }
  return minY;
};

const checkQuadFootGroundContact = (
  clip: BakedClip,
  ctx: MotionGateContext,
  restWorld: ReadonlyMap<string, PosedTransform> | null,
  failures: string[],
): void => {
  const animClip = ctx.model ? findMatchingAnimClip(ctx.model, clip) : undefined;
  let minFootY = Infinity;
  if (ctx.model && ctx.obbs && restWorld && animClip) {
    minFootY = sampleObbFootMinY(ctx.model, ctx.obbs, restWorld, animClip);
  } else if (ctx.skinBounds && ctx.joints) {
    minFootY = sampleSkinFootMinY(ctx.skinBounds, ctx.joints, clip);
  }
  if (Number.isFinite(minFootY) && (minFootY < MIN_QUAD_FOOT_Y_U || minFootY > MAX_QUAD_FOOT_Y_U)) {
    failures.push(
      `quad_ground_contact(${clip.name}): minFootY=${minFootY.toFixed(2)}u outside [${MIN_QUAD_FOOT_Y_U}, ${MAX_QUAD_FOOT_Y_U}]u`,
    );
  }
};

const sampleWeaponDirZ = (clip: BakedClip, ctx: MotionGateContext, t: number): number | null => {
  if (ctx.model?.scene.nodes['weapon']?.kind === 'bone') {
    const animClip = findMatchingAnimClip(ctx.model, clip);
    if (!animClip) return null;
    const chMap = buildChannelLookup(animClip);
    const q = poseBonesAt(ctx.model.scene.nodes, chMap, t).get('weapon')?.quat;
    return q ? rotateVec3ByQuat([0, 0, -1], q)[2] : null;
  }
  if (!ctx.joints?.some((j) => j.id === 'weapon')) return null;
  const jointMap = new Map(ctx.joints.map((j) => [j.id, j]));
  const chMap = new Map(clip.channels.map((c) => [`${c.jointId}:${c.property}`, c]));
  const world = new Map<string, WorldPose>();
  const pose = resolveBakedJointWorld('weapon', jointMap, chMap, t, world, new Set());
  return rotateVec3ByQuat([0, 0, -1], pose.quat)[2];
};

const checkWeaponStanceAimForward = (
  clip: BakedClip,
  ctx: MotionGateContext,
  failures: string[],
): void => {
  if (!STANCE_CAST_AIM_RE.test(clip.name) || BOW_OR_SHIELD_CLIP_RE.test(clip.name)) return;
  let worstZ = -Infinity;
  let worstT = 0;
  for (let s = 0; s <= 16; s += 1) {
    const t = (s / 16) * clip.duration;
    const dz = sampleWeaponDirZ(clip, ctx, t);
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

/** Evaluate hard motion physics and biomechanical gates across all clips. */
export const evaluateHardMotionGates = (ctx: MotionGateContext): readonly string[] => {
  const failures: string[] = [];
  const restWorld = ctx.model ? poseBonesAt(ctx.model.scene.nodes, new Map(), 0) : null;
  for (const clip of ctx.clips) {
    checkRotationContinuity(clip, failures);
    checkDeathGroundContact(clip, ctx, restWorld, failures);
    checkWeaponStanceAimForward(clip, ctx, failures);
    if (QUAD_GAIT_RE.test(clip.name)) {
      checkSwingFlexion(clip, failures);
      checkBilateralSymmetry(clip, failures);
      checkQuadFootGroundContact(clip, ctx, restWorld, failures);
    }
  }
  return failures;
};
