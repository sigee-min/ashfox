import { addScaled3, sub3 } from '../math/vec3';
import { jointLayer } from '../model/joint';
import type { EvaluatedJointTransform, LocalPose } from './layers';
import { conjugateQuat, mulQuat, scaleQuatPower } from './quat';
import type { RigJointIndex } from './rigIndex';

const checkSample = (local: EvaluatedJointTransform | undefined, id: string) => {
  if (
    !local ||
    !local.position.every(Number.isFinite) ||
    !(Math.abs(Math.hypot(...local.rotation) - 1) < 1e-5)
  )
    throw new Error(`Invalid reaction transform on ${id}`);
  return local;
};

/** Precompute a sparse local delta. Always apply to this frame's aimed pose, never the last output. */
export const bindReaction = (
  rig: RigJointIndex,
  reference: LocalPose,
  sample: LocalPose,
  mask: ReadonlySet<string> = new Set(Object.keys(sample)),
) => {
  const deltas = Array.from(mask, (id) => {
    const joint = rig.byId.get(id);
    if (!joint || jointLayer(joint) !== 'upper') throw new Error(`Invalid reaction joint ${id}`);
    const from = checkSample(reference[id], id);
    const to = checkSample(sample[id], id);
    return {
      id,
      translation: joint.channels.includes('position')
        ? sub3(to.position, from.position)
        : undefined,
      rotation: joint.channels.includes('rotation')
        ? mulQuat(conjugateQuat(from.rotation), to.rotation)
        : undefined,
    };
  });
  return (pose: LocalPose, strength: number) => {
    if (!(strength >= 0 && strength <= 1)) throw new RangeError('Reaction strength outside [0,1]');
    if (!strength) return pose;
    const result = { ...pose };
    for (const { id, translation, rotation } of deltas) {
      const base = pose[id]!;
      result[id] = {
        position: translation ? addScaled3(base.position, translation, strength) : base.position,
        rotation: rotation
          ? mulQuat(base.rotation, scaleQuatPower(rotation, strength))
          : base.rotation,
        scale: base.scale,
      };
    }
    return result;
  };
};
