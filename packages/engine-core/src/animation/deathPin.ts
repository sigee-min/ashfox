import { freeze } from '../immutable';
import { add3, mul3, sub3 } from '../math/vec3';
import type { ChannelId, KeyframeId, Vec3 } from '../model/identity';
import type { AnimationClip, TransformChannel, TransformKeyframe } from '../model/motion';
import type { BoneNode, SceneNode } from '../model/scene';
import type { BakedKey, ClipSpec, Quat, RigJoint, SkinBonePoints } from './contract';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from './numericChannel';
import { conjugateQuat, mulQuat, quatFromEulerXyzDeg, rotateVec3ByQuat } from './quat';
import {
  IDENTITY_WORLD,
  collectSceneSkinBounds,
  composeWorldPose,
  nodeOrigin,
  safeDivVec3,
  type WorldPose,
} from './skinBounds';

const EPS = 1e-6;
/** -0.01m in Ashfox units (1u = 1/16m); keep a small margin above -0.16u. */
const MIN_FLOOR_Y_U = -0.14;
/** Target settled minY in [0.00m, 0.02m] = [0.00u, 0.32u]. */
const TARGET_FINAL_MIN_Y_U = 0.04;
const MAX_SETTLED_MIN_Y_U = 0.28;
/** Maximum allowed upward pelvis pop (+0.02m = +0.32u). */
const MAX_PELVIS_POP_U = 0.24;

interface DeathPinSample {
  readonly time: number;
  readonly minY: number;
  readonly pelvisRelY: number;
}

const DEATH_COLLAPSE_RE = /(?:^|[_-])(?:death|die|dying|collapse|fall_dead)(?:$|[_-])/i;

/** True when a clip is a `hold_on_last_frame` death/collapse clip. */
export const isDeathCollapseClip = (name: string, loop: string): boolean =>
  loop === 'hold_on_last_frame' && DEATH_COLLAPSE_RE.test(name);

const collapseBlendWeight = (time: number, duration: number): number => {
  const start = 0.15 * duration;
  const settle = 0.8 * duration;
  if (time <= start) return 0;
  if (time >= settle) return 1;
  const s = (time - start) / Math.max(EPS, settle - start);
  return s * s * (3 - 2 * s);
};

/**
 * Compute per-sample world-Y pelvis adjustments for a death/collapse clip:
 * 1) Prevent floor penetration (minY(t) >= -0.01m).
 * 2) Smoothly blend settled pelvis.position.y (t >= 0.80 * duration) so minY(duration) rests in [0.00m, 0.02m].
 */
const computeDeathPinDeltas = (
  samples: readonly DeathPinSample[],
  duration: number,
): readonly number[] => {
  if (samples.length === 0 || duration <= EPS) return samples.map(() => 0);
  const endMinY = samples[samples.length - 1]!.minY;
  const endShift =
    endMinY >= 0 && endMinY <= MAX_SETTLED_MIN_Y_U ? 0 : TARGET_FINAL_MIN_Y_U - endMinY;
  return samples.map((s) => {
    let dy = collapseBlendWeight(s.time, duration) * endShift;
    if (dy > 0) {
      dy = Math.min(dy, Math.max(0, MAX_PELVIS_POP_U - s.pelvisRelY));
    }
    const minAfter = s.minY + dy;
    if (minAfter < MIN_FLOOR_Y_U) dy += MIN_FLOOR_Y_U - minAfter;
    return dy;
  });
};

const resolveJointWorld = (
  id: string,
  jointMap: ReadonlyMap<string, RigJoint>,
  localPose: Readonly<
    Record<string, { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }>
  >,
  world: Map<string, WorldPose>,
  visiting: Set<string>,
): WorldPose => {
  const cached = world.get(id);
  if (cached) return cached;
  const joint = jointMap.get(id);
  const local = localPose[id];
  if (!joint || !local || visiting.has(id)) return IDENTITY_WORLD;
  if (!joint.parentId) {
    const val: WorldPose = { pos: local.position, quat: local.rotation, scale: local.scale };
    world.set(id, val);
    return val;
  }
  visiting.add(id);
  const parent = resolveJointWorld(joint.parentId, jointMap, localPose, world, visiting);
  visiting.delete(id);
  const val = composeWorldPose(parent, local.position, local.rotation, local.scale);
  world.set(id, val);
  return val;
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

/** Apply ground-contact pinning to sampled bake frames when `ClipSpec.skinBounds` is provided. */
export const applyDeathPinToFrames = (
  frames: {
    readonly time: number;
    readonly pose: Record<string, { position: Vec3; rotation: Quat; scale: Vec3 }>;
  }[],
  clip: ClipSpec,
): void => {
  if (!isDeathCollapseClip(clip.name, clip.loopMode ?? clip.loop)) return;
  const bounds = clip.skinBounds;
  if (!bounds || bounds.length === 0 || frames.length === 0) return;
  const pelvis = clip.rig.joints.find((j) => j.role === 'pelvis' || j.id === 'pelvis');
  if (!pelvis) return;
  const jointMap = new Map(clip.rig.joints.map((j) => [j.id, j]));
  const samples: DeathPinSample[] = frames.map((f) => {
    const world = new Map<string, WorldPose>();
    for (const j of clip.rig.joints) resolveJointWorld(j.id, jointMap, f.pose, world, new Set());
    const minY = computeMinMeshY(bounds, world);
    const pelvisRelY = f.pose[pelvis.id]!.position[1] - pelvis.restPosition[1];
    return { time: f.time, minY, pelvisRelY };
  });
  const deltas = computeDeathPinDeltas(samples, clip.duration);
  for (let i = 0; i < frames.length; i += 1) {
    const dy = deltas[i]!;
    if (Math.abs(dy) <= EPS) continue;
    const f = frames[i]!;
    const world = new Map<string, WorldPose>();
    const parentWorld = pelvis.parentId
      ? resolveJointWorld(pelvis.parentId, jointMap, f.pose, world, new Set())
      : IDENTITY_WORLD;
    const localShift = safeDivVec3(
      rotateVec3ByQuat([0, dy, 0], conjugateQuat(parentWorld.quat)),
      parentWorld.scale,
    );
    const curr = f.pose[pelvis.id]!;
    f.pose[pelvis.id] = { ...curr, position: add3(curr.position, localShift) };
  }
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

const sampleBoneWorldPose = (
  id: string,
  boneMap: ReadonlyMap<string, BoneNode>,
  chMap: ReadonlyMap<string, TransformChannel>,
  time: number,
  out: Map<string, WorldPose>,
  visiting: Set<string>,
): WorldPose => {
  const cached = out.get(id);
  if (cached) return cached;
  const bone = boneMap.get(id);
  if (!bone || visiting.has(id)) return IDENTITY_WORLD;
  const parent = bone.parentId ? boneMap.get(bone.parentId) : undefined;
  const restLocalPos = parent ? sub3(nodeOrigin(bone), nodeOrigin(parent)) : nodeOrigin(bone);
  const rotCh = chMap.get(`${id}:rotation`);
  const lPos = sampleVec3Ch(chMap.get(`${id}:position`), time, restLocalPos);
  const lQuat: Quat = rotCh
    ? (sampleComposedQuaternionChannel(rotCh, time, bone.transform.rotation) ??
      quatFromEulerXyzDeg(bone.transform.rotation))
    : quatFromEulerXyzDeg(bone.transform.rotation);
  const lScale = sampleVec3Ch(chMap.get(`${id}:scale`), time, bone.transform.scale);
  if (!parent) {
    const val: WorldPose = { pos: lPos, quat: lQuat, scale: lScale };
    out.set(id, val);
    return val;
  }
  visiting.add(id);
  const p = sampleBoneWorldPose(parent.id, boneMap, chMap, time, out, visiting);
  visiting.delete(id);
  const val: WorldPose = {
    pos: add3(p.pos, rotateVec3ByQuat(mul3(lPos, p.scale), p.quat)),
    quat: mulQuat(p.quat, lQuat),
    scale: mul3(p.scale, lScale),
  };
  out.set(id, val);
  return val;
};

const sortedExistingKeys = (ch: TransformChannel | undefined): readonly TransformKeyframe[] =>
  ch ? [...ch.keys].sort((a, b) => a.timeSeconds - b.timeSeconds) : [];

const collectStepBounds = (
  keys: readonly TransformKeyframe[],
  duration: number,
): readonly number[] => {
  const marks: number[] = [];
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (keys[i]!.interpolation !== 'step') continue;
    const tNext = keys[i + 1]!.timeSeconds;
    if (tNext > 2e-4 && tNext <= duration + EPS && tNext - keys[i]!.timeSeconds > 2e-4) {
      marks.push(Number((tNext - 4e-5).toFixed(6)));
    }
  }
  return marks;
};

const collectClipTimes = (
  clip: AnimationClip,
  pelvisPosCh?: TransformChannel,
): readonly number[] => {
  const steps = Math.max(40, Math.ceil(clip.durationSeconds * Math.max(48, clip.fps * 2)));
  const times = new Set<number>([0, 0.8 * clip.durationSeconds, clip.durationSeconds]);
  for (let i = 0; i <= steps; i += 1) {
    times.add(Number(((i / steps) * clip.durationSeconds).toFixed(6)));
  }
  const existingKeys = sortedExistingKeys(pelvisPosCh);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const k = existingKeys[i]!;
    if (k.timeSeconds >= 0 && k.timeSeconds <= clip.durationSeconds) times.add(k.timeSeconds);
    if (k.interpolation === 'step' && i + 1 < existingKeys.length) {
      const tNext = existingKeys[i + 1]!.timeSeconds;
      if (tNext <= clip.durationSeconds + EPS && tNext - k.timeSeconds > 2e-4) {
        times.add(Number((tNext - 1e-4).toFixed(6)));
      }
    }
  }
  return [...times].sort((a, b) => a - b);
};

const cleanNum = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

type DecimateFn = (
  s: readonly { readonly time: number; readonly val: Vec3 }[],
  stepBounds: readonly number[],
) => readonly BakedKey[];

const buildPinnedPositionChannel = (
  clip: AnimationClip,
  pelvis: BoneNode,
  existing: TransformChannel | undefined,
  samples: readonly { readonly time: number; readonly value: Vec3 }[],
  decimateFn: DecimateFn,
): TransformChannel => {
  const channelId = (existing?.id ?? `${clip.id}:pelvis:position`) as ChannelId;
  const existingKeys = sortedExistingKeys(existing);
  const bakedKeys = decimateFn(
    samples.map((s) => ({ time: s.time, val: s.value })),
    collectStepBounds(existingKeys, clip.durationSeconds),
  );
  const endIsStep = existingKeys.at(-1)?.interpolation === 'step';
  const keys: TransformKeyframe[] = bakedKeys.map((k, idx) => {
    const v = k.value as Vec3;
    const isLast = idx === bakedKeys.length - 1;
    const interp = isLast && endIsStep ? ('step' as const) : k.interpolation;
    return freeze({
      id: `${clip.id}:${channelId}:${idx}` as KeyframeId,
      timeSeconds: cleanNum(k.time),
      value: freeze([cleanNum(v[0]), cleanNum(v[1]), cleanNum(v[2])] as const),
      interpolation: interp,
    });
  });
  return freeze({
    id: channelId,
    targetNodeId: pelvis.id,
    property: 'position',
    keys: freeze(keys),
  });
};

const pinSingleDeathClip = (
  clip: AnimationClip,
  bones: readonly BoneNode[],
  pelvis: BoneNode,
  skinBounds: readonly SkinBonePoints[],
  decimateFn: DecimateFn,
): AnimationClip => {
  const boneMap = new Map(bones.map((b) => [b.id as string, b]));
  const chMap = indexClipChannels(clip);
  const posCh = chMap.get(`${pelvis.id}:position`);
  const times = collectClipTimes(clip, posCh);
  const frameWorlds = times.map((t) => {
    const world = new Map<string, WorldPose>();
    for (const b of bones) sampleBoneWorldPose(b.id, boneMap, chMap, t, world, new Set());
    const relPos: Vec3 = posCh
      ? ((sampleComposedNumericTransformChannel(posCh, t, {
          restValue: [0, 0, 0],
        }) as Vec3 | null) ?? [0, 0, 0])
      : [0, 0, 0];
    return { t, world, relPos, minY: computeMinMeshY(skinBounds, world) };
  });
  const deltas = computeDeathPinDeltas(
    frameWorlds.map((fw) => ({ time: fw.t, minY: fw.minY, pelvisRelY: fw.relPos[1] })),
    clip.durationSeconds,
  );
  if (deltas.every((d) => Math.abs(d) <= 1e-4)) return clip;
  const newSamples = frameWorlds.map((fw, i) => {
    const dy = deltas[i]!;
    const pWorld = pelvis.parentId
      ? (fw.world.get(pelvis.parentId) ?? IDENTITY_WORLD)
      : IDENTITY_WORLD;
    const localShift = safeDivVec3(
      rotateVec3ByQuat([0, dy, 0], conjugateQuat(pWorld.quat)),
      pWorld.scale,
    );
    return { time: fw.t, value: add3(fw.relPos, localShift) };
  });
  const updatedChannel = buildPinnedPositionChannel(clip, pelvis, posCh, newSamples, decimateFn);
  return freeze({
    ...clip,
    channels: freeze({ ...clip.channels, [updatedChannel.id]: updatedChannel }),
  });
};

/** Post-geometry ground-contact pin pass for all `hold_on_last_frame` death/collapse clips. */
export const pinDeathAnimationsToGround = (
  bones: readonly BoneNode[],
  geomNodes: readonly SceneNode[],
  animations: Readonly<Record<string, AnimationClip>>,
  decimateFn: DecimateFn,
): Readonly<Record<string, AnimationClip>> => {
  const entries = Object.entries(animations);
  if (!entries.some(([, c]) => isDeathCollapseClip(c.name, c.loop))) return animations;
  const allBonesMap = new Map<string, BoneNode>();
  for (const b of bones) allBonesMap.set(b.id, b);
  for (const n of geomNodes) if (n.kind === 'bone') allBonesMap.set(n.id, n);
  const allBones = [...allBonesMap.values()];
  const pelvis =
    allBones.find((b) => b.name === 'pelvis' || b.id === 'pelvis') ??
    allBones.find((b) => b.parentId === null);
  if (!pelvis) return animations;
  const skinBounds = collectSceneSkinBounds(allBones, geomNodes);
  if (skinBounds.length === 0) return animations;
  const out: Record<string, AnimationClip> = {};
  for (const [id, clip] of entries) {
    out[id] = isDeathCollapseClip(clip.name, clip.loop)
      ? pinSingleDeathClip(clip, allBones, pelvis, skinBounds, decimateFn)
      : clip;
  }
  return freeze(out);
};
