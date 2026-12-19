import type { JointBinding } from '../model/joint';
import { freeze } from '../immutable';
import { add3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { AnimationClip, TransformChannel } from '../model/motion';
import type { BoneNode, SceneNode } from '../model/scene';
import type { Quat, SkinBonePoints } from './contract';
import {
  assembleModifiedDeathClip,
  collectClipTimes,
  type DecimateQuatFn,
  type DecimateVec3Fn,
} from './deathPinChannels';
import { solveFloorSprawl, type SprawlFrameState } from './deathSprawl';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from './numericChannel';
import { IDENTITY_QUAT, quatFromEulerXyzDeg } from './quat';
import { collectSceneSkinBounds, nodeOrigin } from './skinBounds';
import {
  IDENTITY_WORLD,
  composeWorldPose,
  localVectorOf,
  worldPointOf,
  worldPoseFromTrs,
  type WorldPose,
} from './worldPose';

const EPS = 1e-6;
const MIN_FLOOR_Y_U = -0.08;
const TARGET_FINAL_MIN_Y_U = 0.04;
const MAX_SETTLED_CORE_Y_U = 0.65;
const MAX_PELVIS_POP_U = 0.24;
const MID_BODY_ENVELOPE_MARGIN_U = 0.2;

export const isDeathCollapseClip = (purpose: AnimationClip['purpose'], loop: string): boolean =>
  loop === 'hold_on_last_frame' && purpose === 'collapse';

export const deathPartition = (bones: readonly (JointBinding & { readonly id: string })[]) => {
  const core = new Set<string>();
  const gear = new Set<string>();
  const held = new Set<string>();
  for (const { role, id, attachment } of bones) {
    if (role === 'prop' || role === 'wing') gear.add(id);
    if (role === 'prop' && attachment === 'held') held.add(id);
    if (
      role === 'head' ||
      role === 'neck' ||
      role === 'chest' ||
      role === 'hips' ||
      role === 'spine'
    ) {
      core.add(id);
    }
  }
  return {
    isCore: (id: string) => core.has(id),
    isWeapon: (id: string) => held.has(id),
    isGear: (id: string) => gear.has(id),
  };
};

const collapseBlendWeight = (time: number, duration: number): number => {
  const start = 0.12 * duration;
  const settle = 0.78 * duration;
  if (time <= start) return 0;
  if (time >= settle) return 1;
  const s = (time - start) / Math.max(EPS, settle - start);
  return s * s * (3 - 2 * s);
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
      const y = worldPointOf(pose, pt)[1];
      if (y < minY) minY = y;
    }
  }
  return Number.isFinite(minY) ? minY : 0;
};

const sampleVec3Ch = (ch: TransformChannel | undefined, time: number, fallback: Vec3): Vec3 =>
  ch
    ? ((sampleComposedNumericTransformChannel(ch, time, { restValue: fallback }) as Vec3 | null) ??
      fallback)
    : fallback;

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
  let val: WorldPose;
  if (!bone.parentId) {
    val = worldPoseFromTrs(lPos, lQuat, lScale);
  } else {
    visiting.add(id);
    val = composeWorldPose(
      resolveFrameWorld(bone.parentId, boneMap, localPos, localQuat, localScale, out, visiting),
      lPos,
      lQuat,
      lScale,
    );
    visiting.delete(id);
  }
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
  for (const bone of bones) {
    const parent = bone.parentId ? boneMap.get(bone.parentId) : undefined;
    const restLocalPos = parent ? sub3(nodeOrigin(bone), nodeOrigin(parent)) : nodeOrigin(bone);
    const rotCh = chMap.get(`${bone.id}:rotation`);
    localPos.set(bone.id, sampleVec3Ch(chMap.get(`${bone.id}:position`), time, restLocalPos));
    localQuat.set(
      bone.id,
      rotCh
        ? (sampleComposedQuaternionChannel(rotCh, time, bone.transform.rotation) ??
            quatFromEulerXyzDeg(bone.transform.rotation))
        : quatFromEulerXyzDeg(bone.transform.rotation),
    );
    localScale.set(
      bone.id,
      sampleVec3Ch(chMap.get(`${bone.id}:scale`), time, bone.transform.scale),
    );
  }
  const world = new Map<string, WorldPose>();
  const visiting = new Set<string>();
  for (const b of bones)
    resolveFrameWorld(b.id, boneMap, localPos, localQuat, localScale, world, visiting);
  return { time, collapseWeight, localPos, localQuat, localScale, world };
};

const pinSingleClip = (
  clip: AnimationClip,
  allBones: readonly BoneNode[],
  boneMap: ReadonlyMap<string, BoneNode>,
  pinBone: BoneNode,
  body: readonly SkinBonePoints[],
  core: readonly SkinBonePoints[],
  boundsByBone: ReadonlyMap<string, readonly Vec3[]>,
  roles: ReturnType<typeof deathPartition>,
  restMinBodyY: number,
  decimateVec3Fn: DecimateVec3Fn,
  decimateQuatFn: DecimateQuatFn,
): AnimationClip => {
  const chMap = new Map<string, TransformChannel>();
  for (const ch of Object.values(clip.channels)) chMap.set(`${ch.targetNodeId}:${ch.property}`, ch);
  const posCh = chMap.get(`${pinBone.id}:position`);
  const frames = collectClipTimes(clip).map((t) =>
    sampleClipFrame(allBones, boneMap, chMap, t, collapseBlendWeight(t, clip.durationSeconds)),
  );
  const rows = frames.map((fw) => ({
    time: fw.time,
    minBodyY: computeMinMeshY(body, fw.world),
    minCoreY: computeMinMeshY(core, fw.world),
    relPos: sampleVec3Ch(posCh, fw.time, [0, 0, 0]),
  }));
  const hasPelvis = pinBone.role === 'hips';
  const dur = clip.durationSeconds;
  const endMinCoreY = rows.length > 0 ? rows[rows.length - 1]!.minCoreY : 0;
  const endShift =
    endMinCoreY >= TARGET_FINAL_MIN_Y_U && endMinCoreY <= MAX_SETTLED_CORE_Y_U
      ? 0
      : TARGET_FINAL_MIN_Y_U - endMinCoreY;
  const deltas =
    rows.length === 0 || dur <= EPS
      ? rows.map(() => 0)
      : rows.map((s) => {
          const w = collapseBlendWeight(s.time, dur);
          let dy = w * endShift;
          if (dy > 0 && hasPelvis) dy = Math.min(dy, Math.max(0, MAX_PELVIS_POP_U - s.relPos[1]));
          const ceiling =
            restMinBodyY + (TARGET_FINAL_MIN_Y_U - restMinBodyY) * w + MID_BODY_ENVELOPE_MARGIN_U;
          if (dy > ceiling - s.minBodyY) dy = ceiling - s.minBodyY;
          if (s.minCoreY + dy < MIN_FLOOR_Y_U) dy += MIN_FLOOR_Y_U - (s.minCoreY + dy);
          return dy;
        });
  const stage1Moved = deltas.some((d) => Math.abs(d) > 1e-4);
  const posSamples = stage1Moved
    ? frames.map((fw, i) => {
        const dy = deltas[i]!;
        const relPos = rows[i]!.relPos;
        if (Math.abs(dy) <= EPS) return { time: fw.time, value: relPos };
        const pWorld = pinBone.parentId
          ? (fw.world.get(pinBone.parentId) ?? IDENTITY_WORLD)
          : IDENTITY_WORLD;
        const localShift = localVectorOf(pWorld, [0, dy, 0]);
        const mutablePos = fw.localPos as Map<string, Vec3>;
        mutablePos.set(pinBone.id, add3(mutablePos.get(pinBone.id) ?? [0, 0, 0], localShift));
        fw.world.clear();
        const visiting = new Set<string>();
        for (const b of allBones) {
          resolveFrameWorld(
            b.id,
            boneMap,
            fw.localPos,
            fw.localQuat,
            fw.localScale,
            fw.world,
            visiting,
          );
        }
        return { time: fw.time, value: add3(relPos, localShift) };
      })
    : [];
  const modifiedJoints = solveFloorSprawl(allBones, boundsByBone, roles, frames);
  return !stage1Moved && modifiedJoints.size === 0
    ? clip
    : assembleModifiedDeathClip({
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
  purposes: Readonly<Record<string, AnimationClip['purpose']>>,
  decimateVec3Fn: DecimateVec3Fn,
  decimateQuatFn: DecimateQuatFn,
): Readonly<Record<string, AnimationClip>> => {
  const entries = Object.entries(animations);
  if (!entries.some(([, c]) => isDeathCollapseClip(purposes[c.id], c.loop))) return animations;
  const boneMap = new Map<string, BoneNode>();
  for (const b of bones) boneMap.set(b.id, b);
  for (const n of geomNodes) if (n.kind === 'bone') boneMap.set(n.id, n);
  const allBones = [...boneMap.values()];
  const skinBounds = collectSceneSkinBounds(allBones, geomNodes);
  if (skinBounds.length === 0) return animations;
  const roles = deathPartition(allBones);
  const bodyRaw = skinBounds.filter((b) => !roles.isGear(b.boneId));
  const body = bodyRaw.length > 0 ? bodyRaw : skinBounds;
  const coreRaw = skinBounds.filter((b) => roles.isCore(b.boneId));
  const core = coreRaw.length > 0 ? coreRaw : body;
  const boundsByBone = new Map(skinBounds.map((b) => [b.boneId, b.localPoints]));
  const restMinBodyY = computeMinMeshY(
    body,
    sampleClipFrame(allBones, boneMap, new Map(), 0, 0).world,
  );
  const pinBone =
    allBones.find((b) => b.role === 'hips') ??
    allBones.find((b) => b.role === 'chest') ??
    allBones.find((b) => b.role === 'root');

  const out: Record<string, AnimationClip> = {};
  for (const [id, clip] of entries) {
    if (!isDeathCollapseClip(purposes[clip.id], clip.loop)) {
      out[id] = clip;
      continue;
    }
    if (!pinBone) throw new Error('Death clip requires a hips, chest or root role.');
    out[id] = pinSingleClip(
      clip,
      allBones,
      boneMap,
      pinBone,
      body,
      core,
      boundsByBone,
      roles,
      restMinBodyY,
      decimateVec3Fn,
      decimateQuatFn,
    );
  }
  return freeze(out);
};
