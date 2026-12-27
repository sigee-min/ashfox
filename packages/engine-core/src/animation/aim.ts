import type { JointLimits, RigJoint } from './contract';
import type { LocalPose } from './layers';
import { conjugateQuat, mulQuat, quatFromRotVec, quatToRotVec } from './quat';
import type { RigJointIndex } from './rigIndex';

const radians = Math.PI / 180;

const aimAxis = (
  base: number,
  aim: number,
  look: number,
  [min, max]: readonly [number, number],
) => {
  const bound = (v: number) => Math.max(min * radians, Math.min(max * radians, v));
  return bound(bound(base + aim * radians) + look * radians);
};

export const validAimJoint = (
  joint: Pick<RigJoint, 'lookWeight' | 'aimWeight' | 'channels'>,
  limits?: JointLimits | null,
) =>
  joint.channels.includes('rotation') &&
  [joint.aimWeight, joint.lookWeight].every((w) => w === undefined || (w > 0 && w <= 1)) &&
  [limits?.pitch, limits?.yaw].every(
    (r) => r && r[0] >= -180 && r[0] <= 0 && r[1] >= 0 && r[1] <= 180,
  );

/** Saturated shares never spill onto other joints. */
export const bindAim = (rig: RigJointIndex) => {
  let total = 0;
  let lookTotal = 0;
  const plan = Array.from(rig.byId.values())
    .filter((j) => j.aimWeight !== undefined || j.lookWeight !== undefined)
    .map((joint) => {
      if (!validAimJoint(joint, joint.limits))
        throw new RangeError(`Invalid aim joint ${joint.id}`);
      const weight = joint.aimWeight ?? 0;
      const pitch = joint.limits!.pitch!;
      const yaw = joint.limits!.yaw!;
      total += weight;
      lookTotal += joint.lookWeight ?? 0;
      return { joint, weight, pitch, yaw };
    });
  if (!plan.length) throw new RangeError('Invalid aim distribution');

  return (pose: LocalPose, yawDeg: number, pitchDeg: number, lookYawDeg = 0, lookPitchDeg = 0) => {
    if (![yawDeg, pitchDeg, lookYawDeg, lookPitchDeg].every(Number.isFinite))
      throw new RangeError('Invalid aim');
    const result = { ...pose };
    for (const { joint, weight, pitch, yaw } of plan) {
      const local = pose[joint.id]!;
      const [x, y, z] = quatToRotVec(mulQuat(conjugateQuat(joint.restRotation), local.rotation));
      const share = weight ? weight / total : 0;
      const look = joint.lookWeight ? joint.lookWeight / lookTotal : 0;
      const px = aimAxis(x, pitchDeg * share, lookPitchDeg * look, pitch);
      const py = aimAxis(y, yawDeg * share, lookYawDeg * look, yaw);
      // Keep the rest-relative rotation vector on the principal hemisphere without changing roll.
      // Leave 1 microradian at the half-turn so float32 cannot reverse the signed axis.
      const available = Math.sqrt(Math.max(0, (Math.PI - 1e-6) ** 2 - z * z));
      const magnitude = Math.hypot(px, py);
      const factor = magnitude > available ? available / magnitude : 1;
      const delta = quatFromRotVec([px * factor, py * factor, z]);
      result[joint.id] = { ...local, rotation: mulQuat(joint.restRotation, delta) };
    }
    return result;
  };
};
