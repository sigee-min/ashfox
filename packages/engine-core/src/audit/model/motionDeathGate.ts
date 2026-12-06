import type {
  BakedChannel,
  BakedClip,
  Quat,
  RigJoint,
  SkinBonePoints,
} from '../../animation/contract';
import { isBodySupportBone, isCoreMassBone, isDeathCollapseClip } from '../../animation/deathPin';
import { IDENTITY_QUAT, mulQuat, rotateVec3ByQuat, slerpQuat } from '../../animation/quat';
import { add3, mul3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip } from '../../model/motion';
import { buildChannelLookup, poseBonesAt, transformObb, type PosedTransform } from './poseObb';
import type { AuditObb } from './primObb';

const EPS = 1e-6;
/** Max allowed upward pelvis pop above rest during death/collapse (+0.02m = +0.32u). */
const MAX_DEATH_PELVIS_POP_U = 0.32;
/** Settled death clip posed minY bounds and core/levitation thresholds (in Ashfox units). */
const MIN_DEATH_FINAL_Y_U = -0.16;
const MIN_DEATH_MID_Y_U = -0.25;
const MAX_DEATH_CORE_Y_U = 1.2;
const DEATH_LEVITATION_DELTA_U = 0.35;
const MIN_DEATH_LEVITATION_FLOOR_U = 0.5;

export interface MotionGateContext {
  readonly clips: readonly BakedClip[];
  readonly joints?: readonly RigJoint[];
  readonly model?: CompiledModel;
  readonly obbs?: readonly AuditObb[];
  readonly skinBounds?: readonly SkinBonePoints[];
}

export interface WorldPose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

const IDENTITY_WORLD: WorldPose = { pos: [0, 0, 0], quat: IDENTITY_QUAT, scale: [1, 1, 1] };

/** Sample a baked vec3 channel cleanly with linear or step interpolation. */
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

/** Sample a baked quaternion channel cleanly with slerp or step interpolation. */
export const sampleBakedQuat = (
  ch: BakedChannel | undefined,
  time: number,
  fallback: Quat,
): Quat => {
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

/** Resolve posed world transform for one baked joint at a given time. */
export const resolveBakedJointWorld = (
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

/** Compute lowest Y across posed skin bounds points at a given time. */
export const minSkinYAt = (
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

/** Find matching source AnimationClip for a baked clip. */
export const findMatchingAnimClip = (
  model: CompiledModel,
  clip: BakedClip,
): AnimationClip | undefined =>
  model.animations[clip.id] ?? Object.values(model.animations).find((a) => a.name === clip.name);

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

interface DeathMetrics {
  readonly finalMinAllY: number;
  readonly globalMinAllY: number;
  readonly finalMinCoreY: number;
  readonly maxMidBodyY: number;
  readonly restMinBodyY: number;
}

const minObbCornersY = (
  obb: AuditObb,
  restWorld: ReadonlyMap<string, PosedTransform>,
  posed: ReadonlyMap<string, PosedTransform>,
): number => {
  let minY = Infinity;
  for (const c of transformObb(obb, restWorld, posed).corners) {
    if (c[1] < minY) minY = c[1];
  }
  return minY;
};

const sampleObbFrameMetrics = (
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posed: ReadonlyMap<string, PosedTransform>,
  hasBody: boolean,
  hasCore: boolean,
): { readonly minAll: number; readonly minBody: number; readonly minCore: number } => {
  let minAll = Infinity;
  let minBody = Infinity;
  let minCore = Infinity;
  for (const obb of obbs) {
    const pid = obb.parentId ?? '';
    const obbMinY = minObbCornersY(obb, restWorld, posed);
    if (obbMinY < minAll) minAll = obbMinY;
    if ((!hasBody || isBodySupportBone(pid)) && obbMinY < minBody) minBody = obbMinY;
    if (hasCore && isCoreMassBone(pid) && obbMinY < minCore) minCore = obbMinY;
  }
  return { minAll, minBody, minCore };
};

const sampleDeathObbMetrics = (
  model: CompiledModel,
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  animClip: AnimationClip,
): DeathMetrics => {
  const chMap = buildChannelLookup(animClip);
  const hasCore = obbs.some((o) => isCoreMassBone(o.parentId ?? ''));
  const hasBody = obbs.some((o) => isBodySupportBone(o.parentId ?? ''));
  const restMinBodyY = sampleObbFrameMetrics(obbs, restWorld, restWorld, hasBody, hasCore).minBody;
  let globalMinAllY = Infinity;
  let maxMidBodyY = -Infinity;
  let finalMinAllY = Infinity;
  let finalMinCoreY = Infinity;
  const steps = 40;
  for (let s = 0; s <= steps; s += 1) {
    const posed = poseBonesAt(model.scene.nodes, chMap, (s / steps) * animClip.durationSeconds);
    const frame = sampleObbFrameMetrics(obbs, restWorld, posed, hasBody, hasCore);
    if (frame.minAll < globalMinAllY) globalMinAllY = frame.minAll;
    if (frame.minBody > maxMidBodyY) maxMidBodyY = frame.minBody;
    if (s === steps) {
      finalMinAllY = frame.minAll;
      finalMinCoreY = frame.minCore;
    }
  }
  return { finalMinAllY, globalMinAllY, finalMinCoreY, maxMidBodyY, restMinBodyY };
};

const sampleDeathSkinMetrics = (
  skinBounds: readonly SkinBonePoints[],
  joints: readonly RigJoint[],
  clip: BakedClip,
): DeathMetrics => {
  const hasCore = skinBounds.some((b) => isCoreMassBone(b.boneId));
  const hasBody = skinBounds.some((b) => isBodySupportBone(b.boneId));
  const bodyBounds = hasBody ? skinBounds.filter((b) => isBodySupportBone(b.boneId)) : skinBounds;
  const coreBounds = hasCore ? skinBounds.filter((b) => isCoreMassBone(b.boneId)) : [];
  const restMinBodyY = minSkinYAt(bodyBounds, joints, { ...clip, channels: [] }, 0);
  let globalMinAllY = Infinity;
  let maxMidBodyY = -Infinity;
  for (let s = 0; s <= 40; s += 1) {
    const t = (s / 40) * clip.duration;
    globalMinAllY = Math.min(globalMinAllY, minSkinYAt(skinBounds, joints, clip, t));
    maxMidBodyY = Math.max(maxMidBodyY, minSkinYAt(bodyBounds, joints, clip, t));
  }
  return {
    finalMinAllY: minSkinYAt(skinBounds, joints, clip, clip.duration),
    globalMinAllY,
    finalMinCoreY: hasCore ? minSkinYAt(coreBounds, joints, clip, clip.duration) : Infinity,
    maxMidBodyY,
    restMinBodyY,
  };
};

/** Enforce no-penetration, core-mass grounding, and zero mid-clip levitation on collapse clips. */
export const checkDeathGroundContact = (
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
  const animClip = ctx.model ? findMatchingAnimClip(ctx.model, clip) : undefined;
  let metrics: DeathMetrics | null = null;
  if (ctx.model && ctx.obbs && ctx.obbs.length > 0 && restWorld && animClip) {
    metrics = sampleDeathObbMetrics(ctx.model, ctx.obbs, restWorld, animClip);
  } else if (ctx.skinBounds && ctx.skinBounds.length > 0 && ctx.joints && ctx.joints.length > 0) {
    metrics = sampleDeathSkinMetrics(ctx.skinBounds, ctx.joints, clip);
  }
  if (!metrics) return;
  if (metrics.finalMinAllY < MIN_DEATH_FINAL_Y_U || metrics.globalMinAllY < MIN_DEATH_MID_Y_U) {
    failures.push(
      `death_ground_contact(${clip.name}): finalMinAllY=${metrics.finalMinAllY.toFixed(2)}u, minAllY=${metrics.globalMinAllY.toFixed(2)}u`,
    );
  }
  if (Number.isFinite(metrics.finalMinCoreY) && metrics.finalMinCoreY > MAX_DEATH_CORE_Y_U) {
    failures.push(
      `death_ground_contact_core(${clip.name}): finalMinCoreY=${metrics.finalMinCoreY.toFixed(2)}u (> ${MAX_DEATH_CORE_Y_U.toFixed(2)}u)`,
    );
  }
  const levLimit = Math.max(
    metrics.restMinBodyY + DEATH_LEVITATION_DELTA_U,
    MIN_DEATH_LEVITATION_FLOOR_U,
  );
  if (Number.isFinite(metrics.maxMidBodyY) && metrics.maxMidBodyY > levLimit + 1e-4) {
    failures.push(
      `death_mid_levitation(${clip.name}): maxMinBodyY=${metrics.maxMidBodyY.toFixed(2)}u (> ${levLimit.toFixed(2)}u)`,
    );
  }
};
