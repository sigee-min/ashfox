import { clamp } from '@ashfox/internal-contracts';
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

const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const localBoneOffset = (
  bone: BoneNode,
  byId: ReadonlyMap<string, BoneNode>,
): readonly [number, number, number] => {
  const pos = bone.transform.position;
  if (Math.abs(pos[0]) + Math.abs(pos[1]) + Math.abs(pos[2]) > 1e-6) return pos;
  const parent = bone.parentId !== null ? byId.get(bone.parentId) : undefined;
  const p = bone.transform.pivot;
  const pp = parent?.transform.pivot;
  return pp ? [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]] : p;
};

const bipedJoints = (bones: readonly BoneNode[]) => {
  const get = (role: BoneNode['role'], limb?: BoneNode['limb'], side?: BoneNode['side']) => {
    const matches = bones.filter(
      (b) => b.role === role && (!limb || b.limb === limb) && (!side || b.side === side),
    );
    if (matches.length !== 1)
      throw new Error(
        'Biped retarget requires exactly one ' +
          [role, limb, side].filter(Boolean).join(' ') +
          ' role',
      );
    return matches[0]!;
  };
  const segment = (side: 'left' | 'right') => ({
    arm: get('upper_limb', 'arm', side),
    forearm: get('lower_limb', 'arm', side),
    hand: get('end_limb', 'arm', side),
    shin: get('lower_limb', 'leg', side),
    foot: get('end_limb', 'leg', side),
  });
  return { hips: get('hips'), left: segment('left'), right: segment('right') };
};

const computeBipedProportions = (
  bones: readonly BoneNode[],
  { hips, left, right }: ReturnType<typeof bipedJoints>,
): BipedProportionMetrics => {
  const byId = new Map(bones.map((b) => [b.id, b]));
  const offset = (bone: BoneNode) => localBoneOffset(bone, byId);
  const length = (bone: BoneNode) => Math.hypot(...offset(bone));
  const pelvisHeight = Math.abs(offset(hips)[1]);
  const armLength =
    (length(left.forearm) + length(left.hand) + (length(right.forearm) + length(right.hand))) * 0.5;
  const legLength =
    (length(left.shin) + length(left.foot) + (length(right.shin) + length(right.foot))) * 0.5;
  const sxL = Math.abs(offset(left.arm)[0]);
  const sxR = Math.abs(offset(right.arm)[0]);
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
  skipPelvis: boolean,
): TransformChannel => {
  if (!skipPelvis && channel.targetNodeId === pelvisId && channel.property === 'position') {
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
 * Compile-time proportion-aware retargeting for declared biped locomotion.
 * Identity on `BipedSkeleton` (`*Scale === 1`). When `options.skipPelvis` is set
 * (IK-solved clips), pelvis positions stay untouched so planted foot locks hold.
 */
export const retargetHumanoidClip = (
  clip: AnimationClip,
  bones: readonly BoneNode[],
  options: { readonly skipPelvis?: boolean } = {},
): AnimationClip => {
  if (!bones.some((b) => b.locomotion === 'biped')) return clip;
  const rig = bipedJoints(bones);
  const metrics = computeBipedProportions(bones, rig);
  if (isIdentityMetrics(metrics)) return clip;
  const skipPelvis = options.skipPelvis ?? false;
  const nextChannels: Record<string, TransformChannel> = {};
  for (const [id, ch] of Object.entries(clip.channels)) {
    nextChannels[id] = retargetChannel(
      ch,
      rig.hips.id,
      rig.left.arm.id,
      rig.right.arm.id,
      metrics,
      skipPelvis,
    );
  }
  return deepFreeze({ ...clip, channels: nextChannels });
};
