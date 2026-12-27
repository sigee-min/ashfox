import { clamp } from '@ashfox/internal-contracts';
import { deepFreeze } from '../immutable';
import type { AnimationClip, TransformChannel, TransformKeyframe } from '../model/motion';
import type { BoneNode } from '../model/scene';
import { quatFromEulerXyzDeg } from './quat';

type BindJoint = Pick<BoneNode, 'role' | 'limb'> & {
  id: string;
  offset: readonly [number, number, number];
  reference: readonly [number, number, number];
};

const ratio = (target: number, source: number) => {
  if (Math.min(target, source) <= 1e-6) throw new RangeError('Singular retarget bind');
  return target / source;
};

const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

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

/** Resolve proportions once from evaluated parent-space links on the same rig. */
export const bindRetarget = (
  joints: readonly BindJoint[],
  chains: readonly (readonly string[])[],
) => {
  const byId = new Map(joints.map((j) => [j.id, j]));
  const arms = new Map<string, number>();
  const legs: number[] = [];
  for (const chain of chains) {
    const root = byId.get(chain[0]!)!;
    if (root.role !== 'upper_limb' || chain.length < 2) continue;
    const length = (key: 'reference' | 'offset') =>
      chain.slice(1).reduce((sum, id) => sum + Math.hypot(...byId.get(id)![key]), 0);
    const scale = ratio(length('offset'), length('reference'));
    if (root.limb === 'leg') legs.push(scale);
    if (root.limb !== 'arm' || !root.reference[0]) continue;
    const width = clamp(ratio(Math.abs(root.offset[0]), Math.abs(root.reference[0])), 0.7, 2.5);
    const angle = clamp((width - clamp(scale, 0.45, 2.5)) * 26, 0, 22);
    if (angle > 0.1) arms.set(root.id, -Math.sign(root.offset[0]) * angle);
  }
  const stride = legs.length ? clamp(legs.reduce((a, b) => a + b) / legs.length, 0.4, 2.5) : 1;
  const heights = new Map(
    joints
      .filter((j) => j.role === 'hips')
      .map((j) => [j.id, clamp(ratio(Math.abs(j.offset[1]), Math.abs(j.reference[1])), 0.4, 2.5)]),
  );
  return (clip: AnimationClip, locked: boolean): AnimationClip => {
    const channels: Record<string, TransformChannel> = {};
    for (const [id, ch] of Object.entries(clip.channels)) {
      const height = heights.get(ch.targetNodeId);
      const angle = arms.get(ch.targetNodeId);
      if (!locked && height && ch.property === 'position' && (height !== 1 || stride !== 1))
        channels[id] = { ...ch, keys: ch.keys.map((k) => scalePelvisPosKey(k, stride, height)) };
      else if (angle && ch.property === 'rotation')
        channels[id] = {
          ...ch,
          keys: ch.keys.map((k) => retargetArmRotKey(k, Math.sign(angle), Math.abs(angle))),
        };
      else channels[id] = ch;
    }
    return deepFreeze({ ...clip, channels });
  };
};
