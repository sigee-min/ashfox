import type { BakedChannel, BakedClip, RigJoint, SkinBonePoints } from '../../animation/contract';
import { deathPartition, isDeathCollapseClip } from '../../animation/deathPin';
import { prepareBakedChannels, type PreparedBakedChannels } from '../../animation/numericChannel';
import {
  IDENTITY_WORLD,
  composeWorldPose,
  worldPointOf,
  worldPoseFromTrs,
  type WorldPose,
} from '../../animation/worldPose';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip } from '../../model/motion';
import { transformObb, type BonePoseSampler, type PosedTransform } from './poseObb';
import type { AuditObb } from './primObb';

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

/** Resolve posed world transform for one baked joint at a given time. */
export const resolveBakedJointWorld = (
  id: string,
  jointMap: ReadonlyMap<string, RigJoint>,
  chMap: ReadonlyMap<string, BakedChannel>,
  time: number,
  world: Map<string, WorldPose>,
  visiting: Set<string>,
  samplers = prepareBakedChannels([...chMap.values()]),
): WorldPose => {
  const cached = world.get(id);
  if (cached) return cached;
  const joint = jointMap.get(id);
  if (!joint || visiting.has(id)) return IDENTITY_WORLD;
  const lPos = samplers.sampleVec3(chMap.get(`${id}:position`), time, joint.restPosition);
  const lQuat = samplers.sampleQuat(chMap.get(`${id}:rotation`), time, joint.restRotation);
  const lScale = samplers.sampleVec3(chMap.get(`${id}:scale`), time, joint.restScale);
  if (!joint.parentId) {
    const val = worldPoseFromTrs(lPos, lQuat, lScale);
    world.set(id, val);
    return val;
  }
  visiting.add(id);
  const p = resolveBakedJointWorld(
    joint.parentId,
    jointMap,
    chMap,
    time,
    world,
    visiting,
    samplers,
  );
  visiting.delete(id);
  const val = composeWorldPose(p, lPos, lQuat, lScale);
  world.set(id, val);
  return val;
};

export type BakedWorldSampler = (
  time: number,
  jointIds?: readonly string[],
) => ReadonlyMap<string, WorldPose>;

/** Prepare the joint and channel indexes once for a sequence of world-pose queries. */
export const prepareBakedWorldSampler = (
  joints: readonly RigJoint[],
  channels: readonly BakedChannel[],
  samplers: PreparedBakedChannels,
): BakedWorldSampler => {
  const jointMap = new Map(joints.map((j) => [j.id, j]));
  const allJointIds = joints.map((j) => j.id);
  const chMap = new Map(channels.map((c) => [`${c.jointId}:${c.property}`, c]));
  return (time, jointIds = allJointIds) => {
    const world = new Map<string, WorldPose>();
    const visiting = new Set<string>();
    for (const id of jointIds) {
      resolveBakedJointWorld(id, jointMap, chMap, time, world, visiting, samplers);
    }
    return world;
  };
};

export interface MotionClipPoses {
  readonly source: { readonly duration: number; readonly sample: BonePoseSampler } | null;
  readonly baked: BakedWorldSampler | null;
}

/** Compute lowest Y across skin bounds in an already sampled world pose. */
export const minSkinY = (
  skinBounds: readonly SkinBonePoints[],
  world: ReadonlyMap<string, WorldPose>,
): number => {
  let minY = Infinity;
  for (const entry of skinBounds) {
    const pose = world.get(entry.boneId);
    if (!pose) continue;
    for (const pt of entry.localPoints) {
      const y = worldPointOf(pose, pt)[1];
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

export const motionBones = (ctx: MotionGateContext) =>
  ctx.model
    ? Object.values(ctx.model.scene.nodes).filter((b) => b.kind === 'bone')
    : (ctx.joints ?? []);

const maxPelvisRelY = (clip: BakedClip, ctx: MotionGateContext): number => {
  const hips = ctx.joints?.find((j) => j.role === 'hips');
  const hipId = motionBones(ctx).find((b) => b.role === 'hips')?.id ?? hips?.id;
  const animClip = ctx.model ? findMatchingAnimClip(ctx.model, clip) : undefined;
  if (animClip) {
    const ch = Object.values(animClip.channels).find(
      (c) => c.targetNodeId === hipId && c.property === 'position',
    );
    return ch && ch.keys.length > 0
      ? Math.max(...ch.keys.map((k) => (typeof k.value[1] === 'number' ? k.value[1] : 0)))
      : 0;
  }
  const pelvisCh = clip.channels.find((c) => c.jointId === hips?.id && c.property === 'position');
  if (!pelvisCh || pelvisCh.keys.length === 0) return 0;
  const restY = hips?.restPosition[1] ?? 0;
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
  roles: ReturnType<typeof deathPartition>,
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
    if ((!hasBody || !roles.isGear(pid)) && obbMinY < minBody) minBody = obbMinY;
    if (hasCore && roles.isCore(pid) && obbMinY < minCore) minCore = obbMinY;
  }
  return { minAll, minBody, minCore };
};

const sampleDeathObbMetrics = (
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  source: NonNullable<MotionClipPoses['source']>,
  roles: ReturnType<typeof deathPartition>,
): DeathMetrics => {
  const hasCore = obbs.some((o) => roles.isCore(o.parentId ?? ''));
  const hasBody = obbs.some((o) => !roles.isGear(o.parentId ?? ''));
  const restMinBodyY = sampleObbFrameMetrics(
    obbs,
    restWorld,
    restWorld,
    roles,
    hasBody,
    hasCore,
  ).minBody;
  let globalMinAllY = Infinity;
  let maxMidBodyY = -Infinity;
  let finalMinAllY = Infinity;
  let finalMinCoreY = Infinity;
  const steps = 40;
  for (let s = 0; s <= steps; s += 1) {
    const posed = source.sample((s / steps) * source.duration);
    const frame = sampleObbFrameMetrics(obbs, restWorld, posed, roles, hasBody, hasCore);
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
  sample: BakedWorldSampler,
  samplers: PreparedBakedChannels,
): DeathMetrics => {
  const roles = deathPartition(joints);
  const hasCore = skinBounds.some((b) => roles.isCore(b.boneId));
  const hasBody = skinBounds.some((b) => !roles.isGear(b.boneId));
  const bodyBounds = hasBody ? skinBounds.filter((b) => !roles.isGear(b.boneId)) : skinBounds;
  const coreBounds = hasCore ? skinBounds.filter((b) => roles.isCore(b.boneId)) : [];
  const restMinBodyY = minSkinY(bodyBounds, prepareBakedWorldSampler(joints, [], samplers)(0));
  let globalMinAllY = Infinity;
  let maxMidBodyY = -Infinity;
  for (let s = 0; s <= 40; s += 1) {
    const t = (s / 40) * clip.duration;
    const world = sample(t);
    globalMinAllY = Math.min(globalMinAllY, minSkinY(skinBounds, world));
    maxMidBodyY = Math.max(maxMidBodyY, minSkinY(bodyBounds, world));
  }
  const finalWorld = sample(clip.duration);
  return {
    finalMinAllY: minSkinY(skinBounds, finalWorld),
    globalMinAllY,
    finalMinCoreY: hasCore ? minSkinY(coreBounds, finalWorld) : Infinity,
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
  poses: MotionClipPoses,
  samplers: PreparedBakedChannels,
): void => {
  if (!isDeathCollapseClip(clip.purpose, clip.loopMode ?? clip.loop)) return;
  const popY = maxPelvisRelY(clip, ctx);
  if (popY > MAX_DEATH_PELVIS_POP_U + 1e-4) {
    failures.push(
      `death_pelvis_pop(${clip.name}): maxPelvisRelY=${popY.toFixed(2)}u (> ${MAX_DEATH_PELVIS_POP_U}u)`,
    );
  }
  let metrics: DeathMetrics | null = null;
  if (ctx.obbs && ctx.obbs.length > 0 && restWorld && poses.source) {
    metrics = sampleDeathObbMetrics(
      ctx.obbs,
      restWorld,
      poses.source,
      deathPartition(motionBones(ctx)),
    );
  } else if (ctx.skinBounds?.length && ctx.joints?.length && poses.baked) {
    metrics = sampleDeathSkinMetrics(ctx.skinBounds, ctx.joints, clip, poses.baked, samplers);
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
