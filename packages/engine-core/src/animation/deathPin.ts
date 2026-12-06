import { freeze } from '../immutable';
import { add3, mul3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { AnimationClip, TransformChannel } from '../model/motion';
import type { BoneNode, SceneNode } from '../model/scene';
import type { Quat, SkinBonePoints } from './contract';
import {
  assembleModifiedDeathClip,
  collectClipTimes,
  fallbackQuatDecimate,
  type DecimateQuatFn,
  type DecimateVec3Fn,
} from './deathPinChannels';
import { solveFloorSprawl, type SprawlFrameState } from './deathSprawl';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from './numericChannel';
import { IDENTITY_QUAT, conjugateQuat, quatFromEulerXyzDeg, rotateVec3ByQuat } from './quat';
import {
  IDENTITY_WORLD,
  collectSceneSkinBounds,
  composeWorldPose,
  nodeOrigin,
  safeDivVec3,
  type WorldPose,
} from './skinBounds';

const EPS = 1e-6;
/** -0.005m in Ashfox units (1u = 1/16m); keep a clean margin above -0.16u. */
const MIN_FLOOR_Y_U = -0.08;
/** Target settled minCoreY in [0.04u, 0.65u]. */
const TARGET_FINAL_MIN_Y_U = 0.04;
const MAX_SETTLED_CORE_Y_U = 0.65;
/** Maximum allowed upward pelvis pop (+0.24u) and mid-clip body envelope margin (+0.20u). */
const MAX_PELVIS_POP_U = 0.24;
const MID_BODY_ENVELOPE_MARGIN_U = 0.2;

const DEATH_COLLAPSE_RE =
  /(?:^|[_-])(?:death|die|dying|collapse|fall_dead|topple|slump)(?:$|[_-])/i;

const RIGID_PROP_RE =
  /(?:^|[_/])(?:weapon|shield|pavise|bow|crossbow|staff|cape|cloak|banner|quiver|wing|mantle|saddle|paul|scabbard|sword|halberd|club|cleaver|mallet|mortar|bomb|arrow)(?:$|[_/])/i;

const CORE_ATTACH_RE =
  /(?:^|[_/])(?:helm|helmet|sallet|kettle|hood|hat|crown|gorget|harness|cuirass|breastplate|rider_head)(?:$|[_/])/i;

const WEAPON_BONE_RE =
  /(?:^|[_/])(?:weapon|shield_item|bow|crossbow|staff|sword|halberd|club|cleaver|mallet|mortar|bomb|arrow)(?:$|[_/])/i;

const CORE_MASS_RE =
  /(?:^|_)(?:pelvis|spine|chest|chest_core|neck|head|torso|belly|body|stem|cap|core|rider_pelvis|rider_chest|rider_head)$/i;

/** True when a clip is a `hold_on_last_frame` death/collapse clip. */
export const isDeathCollapseClip = (name: string, loop: string): boolean =>
  loop === 'hold_on_last_frame' && DEATH_COLLAPSE_RE.test(name);

/** True when a bone belongs to the core anatomical mass (torso/pelvis/chest/neck/head + rigid armor/helm). */
export const isCoreMassBone = (boneId: string): boolean =>
  CORE_ATTACH_RE.test(boneId) ||
  (!boneId.includes('/') && !RIGID_PROP_RE.test(boneId) && CORE_MASS_RE.test(boneId));

/** True when a bone is part of the creature body support (excluding rigid held/worn props). */
export const isBodySupportBone = (boneId: string): boolean => !RIGID_PROP_RE.test(boneId);

interface SkinBoundsPartition {
  readonly all: readonly SkinBonePoints[];
  readonly body: readonly SkinBonePoints[];
  readonly core: readonly SkinBonePoints[];
  readonly hasCreatureCore: boolean;
}

/** Partition skin bounds into full rig, body support (non-gear), and core mass (torso/head). */
const partitionSkinBounds = (skinBounds: readonly SkinBonePoints[]): SkinBoundsPartition => {
  const bodyRaw = skinBounds.filter((b) => isBodySupportBone(b.boneId));
  const body = bodyRaw.length > 0 ? bodyRaw : skinBounds;
  const coreRaw = skinBounds.filter((b) => isCoreMassBone(b.boneId));
  const hasCreatureCore = coreRaw.length > 0;
  return { all: skinBounds, body, core: hasCreatureCore ? coreRaw : body, hasCreatureCore };
};

const collapseBlendWeight = (time: number, duration: number): number => {
  const start = 0.12 * duration;
  const settle = 0.78 * duration;
  if (time <= start) return 0;
  if (time >= settle) return 1;
  const s = (time - start) / Math.max(EPS, settle - start);
  return s * s * (3 - 2 * s);
};

interface Stage1Sample {
  readonly time: number;
  readonly minAllY: number;
  readonly minBodyY: number;
  readonly minCoreY: number;
  readonly pelvisRelY: number;
}

const computeStage1Deltas = (
  samples: readonly Stage1Sample[],
  duration: number,
  restMinBodyY: number,
  hasPelvis: boolean,
): readonly number[] => {
  if (samples.length === 0 || duration <= EPS) return samples.map(() => 0);
  const endMinCoreY = samples[samples.length - 1]!.minCoreY;
  const endShift =
    endMinCoreY >= TARGET_FINAL_MIN_Y_U && endMinCoreY <= MAX_SETTLED_CORE_Y_U
      ? 0
      : TARGET_FINAL_MIN_Y_U - endMinCoreY;
  return samples.map((s) => {
    const w = collapseBlendWeight(s.time, duration);
    let dy = w * endShift;
    if (dy > 0 && hasPelvis) dy = Math.min(dy, Math.max(0, MAX_PELVIS_POP_U - s.pelvisRelY));
    const envelopeCeiling =
      restMinBodyY + (TARGET_FINAL_MIN_Y_U - restMinBodyY) * w + MID_BODY_ENVELOPE_MARGIN_U;
    if (dy > envelopeCeiling - s.minBodyY) dy = envelopeCeiling - s.minBodyY;
    const coreAfter = s.minCoreY + dy;
    if (coreAfter < MIN_FLOOR_Y_U) dy += MIN_FLOOR_Y_U - coreAfter;
    return dy;
  });
};

const computeMinMeshY = (
  skinBounds: readonly SkinBonePoints[],
  world: ReadonlyMap<string, WorldPose>,
): number => {
  let minY = Infinity;
  for (const entry of skinBounds) {
    const pose = world.get(entry.boneId);
    if (!pose) continue;
    for (const pt of entry.localPoints) {
      const worldPt = add3(pose.pos, rotateVec3ByQuat(mul3(pt, pose.scale), pose.quat));
      if (worldPt[1] < minY) minY = worldPt[1];
    }
  }
  return Number.isFinite(minY) ? minY : 0;
};

const indexClipChannels = (clip: AnimationClip): ReadonlyMap<string, TransformChannel> => {
  const map = new Map<string, TransformChannel>();
  for (const ch of Object.values(clip.channels)) {
    map.set(`${ch.targetNodeId}:${ch.property}`, ch);
  }
  return map;
};

const sampleVec3Ch = (ch: TransformChannel | undefined, time: number, fallback: Vec3): Vec3 =>
  ch
    ? ((sampleComposedNumericTransformChannel(ch, time, { restValue: fallback }) as Vec3 | null) ??
      fallback)
    : fallback;

const sampleBoneLocal = (
  bone: BoneNode,
  boneMap: ReadonlyMap<string, BoneNode>,
  chMap: ReadonlyMap<string, TransformChannel>,
  time: number,
): { readonly pos: Vec3; readonly quat: Quat; readonly scale: Vec3 } => {
  const parent = bone.parentId ? boneMap.get(bone.parentId) : undefined;
  const restLocalPos = parent ? sub3(nodeOrigin(bone), nodeOrigin(parent)) : nodeOrigin(bone);
  const rotCh = chMap.get(`${bone.id}:rotation`);
  const pos = sampleVec3Ch(chMap.get(`${bone.id}:position`), time, restLocalPos);
  const quat: Quat = rotCh
    ? (sampleComposedQuaternionChannel(rotCh, time, bone.transform.rotation) ??
      quatFromEulerXyzDeg(bone.transform.rotation))
    : quatFromEulerXyzDeg(bone.transform.rotation);
  const scale = sampleVec3Ch(chMap.get(`${bone.id}:scale`), time, bone.transform.scale);
  return { pos, quat, scale };
};

const resolveFrameWorld = (
  id: string,
  boneMap: ReadonlyMap<string, BoneNode>,
  localPos: ReadonlyMap<string, Vec3>,
  localQuat: ReadonlyMap<string, Quat>,
  localScale: ReadonlyMap<string, Vec3>,
  out: Map<string, WorldPose>,
  visiting: Set<string>,
): WorldPose => {
  const cached = out.get(id);
  if (cached) return cached;
  const bone = boneMap.get(id);
  if (!bone || visiting.has(id)) return IDENTITY_WORLD;
  const lPos = localPos.get(id) ?? [0, 0, 0];
  const lQuat = localQuat.get(id) ?? IDENTITY_QUAT;
  const lScale = localScale.get(id) ?? [1, 1, 1];
  if (!bone.parentId) {
    const val: WorldPose = { pos: lPos, quat: lQuat, scale: lScale };
    out.set(id, val);
    return val;
  }
  visiting.add(id);
  const p = resolveFrameWorld(
    bone.parentId,
    boneMap,
    localPos,
    localQuat,
    localScale,
    out,
    visiting,
  );
  visiting.delete(id);
  const val = composeWorldPose(p, lPos, lQuat, lScale);
  out.set(id, val);
  return val;
};

const sampleClipFrame = (
  bones: readonly BoneNode[],
  boneMap: ReadonlyMap<string, BoneNode>,
  chMap: ReadonlyMap<string, TransformChannel>,
  time: number,
  collapseWeight: number,
): SprawlFrameState => {
  const localPos = new Map<string, Vec3>();
  const localQuat = new Map<string, Quat>();
  const localScale = new Map<string, Vec3>();
  for (const b of bones) {
    const l = sampleBoneLocal(b, boneMap, chMap, time);
    localPos.set(b.id, l.pos);
    localQuat.set(b.id, l.quat);
    localScale.set(b.id, l.scale);
  }
  const world = new Map<string, WorldPose>();
  const visiting = new Set<string>();
  for (const b of bones) {
    resolveFrameWorld(b.id, boneMap, localPos, localQuat, localScale, world, visiting);
  }
  return { time, collapseWeight, localPos, localQuat, localScale, world };
};

const recomputeFrameWorld = (
  bones: readonly BoneNode[],
  boneMap: ReadonlyMap<string, BoneNode>,
  frame: SprawlFrameState,
): void => {
  frame.world.clear();
  const visiting = new Set<string>();
  for (const b of bones) {
    resolveFrameWorld(
      b.id,
      boneMap,
      frame.localPos,
      frame.localQuat,
      frame.localScale,
      frame.world,
      visiting,
    );
  }
};

const sampleStage1Rows = (
  parts: SkinBoundsPartition,
  frames: readonly SprawlFrameState[],
  posCh: TransformChannel | undefined,
): readonly Stage1Sample[] =>
  frames.map((fw) => {
    const relPos: Vec3 = posCh
      ? ((sampleComposedNumericTransformChannel(posCh, fw.time, {
          restValue: [0, 0, 0],
        }) as Vec3 | null) ?? [0, 0, 0])
      : [0, 0, 0];
    return {
      time: fw.time,
      minAllY: computeMinMeshY(parts.all, fw.world),
      minBodyY: computeMinMeshY(parts.body, fw.world),
      minCoreY: computeMinMeshY(parts.core, fw.world),
      pelvisRelY: relPos[1],
    };
  });

const selectPinBone = (bones: readonly BoneNode[], clip: AnimationClip): BoneNode | undefined => {
  const pelvis = bones.find((b) => b.name === 'pelvis' || b.id === 'pelvis');
  if (pelvis) return pelvis;
  const posCh = Object.values(clip.channels).find((c) => c.property === 'position');
  const tracked = posCh ? bones.find((b) => b.id === posCh.targetNodeId) : undefined;
  return tracked ?? bones.find((b) => b.parentId === null);
};

const applyStage1PositionDeltas = (
  bones: readonly BoneNode[],
  boneMap: ReadonlyMap<string, BoneNode>,
  pinBone: BoneNode,
  posCh: TransformChannel | undefined,
  frames: readonly SprawlFrameState[],
  deltas: readonly number[],
): readonly { readonly time: number; readonly value: Vec3 }[] =>
  frames.map((fw, i) => {
    const dy = deltas[i]!;
    const relPos: Vec3 = posCh
      ? ((sampleComposedNumericTransformChannel(posCh, fw.time, {
          restValue: [0, 0, 0],
        }) as Vec3 | null) ?? [0, 0, 0])
      : [0, 0, 0];
    if (Math.abs(dy) <= EPS) return { time: fw.time, value: relPos };
    const pWorld = pinBone.parentId
      ? (fw.world.get(pinBone.parentId) ?? IDENTITY_WORLD)
      : IDENTITY_WORLD;
    const localShift = safeDivVec3(
      rotateVec3ByQuat([0, dy, 0], conjugateQuat(pWorld.quat)),
      pWorld.scale,
    );
    const mutablePos = fw.localPos as Map<string, Vec3>;
    mutablePos.set(pinBone.id, add3(mutablePos.get(pinBone.id) ?? [0, 0, 0], localShift));
    recomputeFrameWorld(bones, boneMap, fw);
    return { time: fw.time, value: add3(relPos, localShift) };
  });

const pinSingleDeathClip = (
  clip: AnimationClip,
  bones: readonly BoneNode[],
  parts: SkinBoundsPartition,
  restMinBodyY: number,
  decimateVec3Fn: DecimateVec3Fn,
  decimateQuatFn: DecimateQuatFn,
): AnimationClip => {
  const pinBone = selectPinBone(bones, clip);
  if (!pinBone) return clip;
  const boneMap = new Map(bones.map((b) => [b.id as string, b]));
  const chMap = indexClipChannels(clip);
  const posCh = chMap.get(`${pinBone.id}:position`);
  const times = collectClipTimes(clip);
  const frames = times.map((t) =>
    sampleClipFrame(bones, boneMap, chMap, t, collapseBlendWeight(t, clip.durationSeconds)),
  );
  const hasPelvis = pinBone.name === 'pelvis' || pinBone.id === 'pelvis';
  const deltas = computeStage1Deltas(
    sampleStage1Rows(parts, frames, posCh),
    clip.durationSeconds,
    restMinBodyY,
    hasPelvis,
  );
  const stage1Moved = deltas.some((d) => Math.abs(d) > 1e-4);
  const posSamples = stage1Moved
    ? applyStage1PositionDeltas(bones, boneMap, pinBone, posCh, frames, deltas)
    : [];
  const boundsByBone = new Map(parts.all.map((b) => [b.boneId, b.localPoints]));
  const modifiedJoints = solveFloorSprawl(
    bones,
    boundsByBone,
    {
      isCore: isCoreMassBone,
      isWeapon: (id) => WEAPON_BONE_RE.test(id),
      isGear: (id) => RIGID_PROP_RE.test(id) && !CORE_ATTACH_RE.test(id),
    },
    frames,
  );
  if (!stage1Moved && modifiedJoints.size === 0) return clip;
  return assembleModifiedDeathClip({
    clip,
    boneMap,
    chMap,
    pinBone,
    posSamples,
    stage1Moved,
    modifiedJoints,
    frames,
    decimateVec3Fn,
    decimateQuatFn,
  });
};

/** Post-geometry two-stage ground-contact pinning and floor sprawl pass for death/collapse clips. */
export const pinDeathAnimationsToGround = (
  bones: readonly BoneNode[],
  geomNodes: readonly SceneNode[],
  animations: Readonly<Record<string, AnimationClip>>,
  decimateVec3Fn: DecimateVec3Fn,
  decimateQuatFn: DecimateQuatFn = fallbackQuatDecimate,
): Readonly<Record<string, AnimationClip>> => {
  const entries = Object.entries(animations);
  if (!entries.some(([, c]) => isDeathCollapseClip(c.name, c.loop))) return animations;
  const allBonesMap = new Map<string, BoneNode>();
  for (const b of bones) allBonesMap.set(b.id, b);
  for (const n of geomNodes) if (n.kind === 'bone') allBonesMap.set(n.id, n);
  const allBones = [...allBonesMap.values()];
  const skinBounds = collectSceneSkinBounds(allBones, geomNodes);
  if (skinBounds.length === 0) return animations;
  const parts = partitionSkinBounds(skinBounds);
  const boneMap = new Map(allBones.map((b) => [b.id as string, b]));
  const restFrame = sampleClipFrame(allBones, boneMap, new Map(), 0, 0);
  const restMinBodyY = computeMinMeshY(parts.body, restFrame.world);
  const out: Record<string, AnimationClip> = {};
  for (const [id, clip] of entries) {
    out[id] = isDeathCollapseClip(clip.name, clip.loop)
      ? pinSingleDeathClip(clip, allBones, parts, restMinBodyY, decimateVec3Fn, decimateQuatFn)
      : clip;
  }
  return freeze(out);
};
