import { deepFreeze } from '../immutable';
import type { AnimationClip, TransformChannel, TransformKeyframe } from '../model/motion';
import type { BoneNode } from '../model/scene';
import { quatFromEulerXyzDeg } from './quat';

interface BipedProportionMetrics {
  readonly pelvisHeight: number;
  readonly armLength: number;
  readonly legLength: number;
  readonly shoulderHalfWidth: number;
  readonly pelvisScale: number;
  readonly strideScale: number;
  readonly reachScale: number;
  readonly shoulderRatio: number;
}

const CANONICAL_PELVIS_Y = 12;
const CANONICAL_ARM_LEN = 10;
const CANONICAL_LEG_LEN = 10.5;
const CANONICAL_SHOULDER_X = 5.5;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const localBoneOffset = (
  bone: BoneNode | undefined,
  byId: ReadonlyMap<string, BoneNode>,
): readonly [number, number, number] | null => {
  if (!bone) return null;
  const pos = bone.transform.position;
  if (Math.abs(pos[0]) + Math.abs(pos[1]) + Math.abs(pos[2]) > 1e-6) return pos;
  const parent = bone.parentId !== null ? byId.get(bone.parentId) : undefined;
  const p = bone.transform.pivot;
  const pp = parent?.transform.pivot;
  return pp ? [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]] : p;
};

const boneVecLen = (
  bone: BoneNode | undefined,
  byId: ReadonlyMap<string, BoneNode>,
  fallback: number,
): number => {
  const p = localBoneOffset(bone, byId);
  if (!p) return fallback;
  return Math.hypot(p[0], p[1], p[2]);
};

/** Compute proportion ratios of a BipedRig skeleton relative to StandardBipedSkeleton. */
const computeBipedProportions = (
  bones: readonly BoneNode[],
  semanticToId: ReadonlyMap<string, string>,
): BipedProportionMetrics => {
  const byId = new Map(bones.map((b) => [b.id, b]));
  const get = (sem: string): BoneNode | undefined => {
    const id = semanticToId.get(sem) ?? sem;
    return byId.get(id);
  };
  const pelvisOff = localBoneOffset(get('pelvis'), byId);
  const pelvisHeight = pelvisOff ? Math.abs(pelvisOff[1]) : CANONICAL_PELVIS_Y;
  const armL = boneVecLen(get('left_forearm'), byId, 5.5) + boneVecLen(get('left_hand'), byId, 4.5);
  const armR =
    boneVecLen(get('right_forearm'), byId, 5.5) + boneVecLen(get('right_hand'), byId, 4.5);
  const armLength = (armL + armR) * 0.5;
  const legL = boneVecLen(get('left_shin'), byId, 6) + boneVecLen(get('left_foot'), byId, 4.5);
  const legR = boneVecLen(get('right_shin'), byId, 6) + boneVecLen(get('right_foot'), byId, 4.5);
  const legLength = (legL + legR) * 0.5;
  const leftArmOff = localBoneOffset(get('left_arm'), byId);
  const rightArmOff = localBoneOffset(get('right_arm'), byId);
  const sxL = leftArmOff ? Math.abs(leftArmOff[0]) : CANONICAL_SHOULDER_X;
  const sxR = rightArmOff ? Math.abs(rightArmOff[0]) : CANONICAL_SHOULDER_X;
  const shoulderHalfWidth = (sxL + sxR) * 0.5;
  return {
    pelvisHeight,
    armLength,
    legLength,
    shoulderHalfWidth,
    pelvisScale: clamp(pelvisHeight / CANONICAL_PELVIS_Y, 0.4, 2.5),
    strideScale: clamp(legLength / CANONICAL_LEG_LEN, 0.4, 2.5),
    reachScale: clamp(armLength / CANONICAL_ARM_LEN, 0.45, 2.5),
    shoulderRatio: clamp(shoulderHalfWidth / CANONICAL_SHOULDER_X, 0.7, 2.5),
  };
};

const isIdentityMetrics = (m: BipedProportionMetrics): boolean =>
  Math.abs(m.pelvisScale - 1) < 1e-4 &&
  Math.abs(m.strideScale - 1) < 1e-4 &&
  Math.abs(m.reachScale - 1) < 1e-4 &&
  Math.abs(m.shoulderRatio - 1) < 1e-4;

const scalePelvisPosKey = (
  k: TransformKeyframe,
  strideScale: number,
  pelvisScale: number,
): TransformKeyframe => {
  const [vx, vy, vz] = k.value;
  return {
    ...k,
    value: [
      typeof vx === 'number' ? round6(vx * strideScale) : vx,
      typeof vy === 'number' ? round6(vy * pelvisScale) : vy,
      typeof vz === 'number' ? round6(vz * strideScale) : vz,
    ] as const,
  };
};

const retargetArmRotKey = (
  k: TransformKeyframe,
  inwardZSign: number,
  adductDeg: number,
): TransformKeyframe => {
  const [rx, ry, rz] = k.value;
  if (typeof rx !== 'number' || typeof ry !== 'number' || typeof rz !== 'number' || rx <= 25) {
    return k;
  }
  // Adduct forward-raised arms across wide-chested proportions (e.g. Dwarf, Brute).
  const nextRy = round6(ry - inwardZSign * adductDeg * 0.45);
  const nextRz = round6(rz + inwardZSign * adductDeg);
  const nextVec = [rx, nextRy, nextRz] as const;
  return {
    ...k,
    value: nextVec,
    ...(k.quaternion ? { quaternion: quatFromEulerXyzDeg([rx, nextRy, nextRz]) } : {}),
  };
};

const retargetChannel = (
  channel: TransformChannel,
  pelvisId: string,
  leftArmId: string,
  rightArmId: string,
  metrics: BipedProportionMetrics,
): TransformChannel => {
  if (channel.targetNodeId === pelvisId && channel.property === 'position') {
    return {
      ...channel,
      keys: channel.keys.map((k) => scalePelvisPosKey(k, metrics.strideScale, metrics.pelvisScale)),
    };
  }
  const adductDeg = clamp((metrics.shoulderRatio - metrics.reachScale) * 26, 0, 22);
  if (adductDeg <= 0.1 || channel.property !== 'rotation') return channel;
  if (channel.targetNodeId !== leftArmId && channel.targetNodeId !== rightArmId) return channel;
  const inwardZSign = channel.targetNodeId === leftArmId ? 1 : -1;
  return {
    ...channel,
    keys: channel.keys.map((k) => retargetArmRotKey(k, inwardZSign, adductDeg)),
  };
};

/**
 * Compile-time proportion-aware retargeting for canonical `BipedRig` clips.
 * Identity on `StandardBipedSkeleton`/`BipedSkeleton` (`*Scale === 1`).
 */
export const retargetHumanoidClip = (
  clip: AnimationClip,
  bones: readonly BoneNode[],
  semanticToId: ReadonlyMap<string, string>,
  rigName: string,
): AnimationClip => {
  if (rigName !== 'BipedRig') return clip;
  const metrics = computeBipedProportions(bones, semanticToId);
  if (isIdentityMetrics(metrics)) return clip;
  const pelvisId = semanticToId.get('pelvis') ?? 'pelvis';
  const leftArmId = semanticToId.get('left_arm') ?? 'left_arm';
  const rightArmId = semanticToId.get('right_arm') ?? 'right_arm';
  const nextChannels: Record<string, TransformChannel> = {};
  for (const [id, ch] of Object.entries(clip.channels)) {
    nextChannels[id] = retargetChannel(ch, pelvisId, leftArmId, rightArmId, metrics);
  }
  return deepFreeze({ ...clip, channels: nextChannels });
};
