import type { CueBoundary } from '../../../library/sdk/language/motion';
import { composeAffine3, type Affine3 } from '../math/affine';
import type { RigSocketAuthoringTelemetry } from '../model/telemetry';
import {
  selectPoseOwner,
  type LiveChannel,
  type PoseOwner,
} from '../../../library/sdk/language/poseBindings';
import { addScaled3, sub3 } from '../math/vec3';
import { mulQuat, conjugateQuat, scaleQuatPower } from './quat';
import type { bindAim } from './aim';
import type { bindReaction } from './reaction';
import { socketFrame, type bindGrip } from './grip';
import { type RigJointIndex, computeWorldTransforms } from './rigIndex';
import type { LocalPose } from './layers';

type Reaction = { apply: ReturnType<typeof bindReaction>; weight: number };
type Grip = NonNullable<ReturnType<typeof bindGrip>>;
interface PoseFrame {
  readonly base: LocalPose;
  readonly layers?: ReadonlyMap<string, LocalPose>;
  readonly full?: readonly (PoseOwner & { pose: LocalPose })[];
  readonly aim?: {
    apply: ReturnType<typeof bindAim>;
    yaw: number;
    pitch: number;
    lookYaw?: number;
    lookPitch?: number;
  };
  readonly reactions?: ReadonlyMap<string, Reaction>;
  readonly grip?: {
    apply: Grip;
    item: ReadonlyMap<string, Affine3>;
    occupied: ReadonlySet<string>;
    timeline: readonly CueBoundary[];
    phase: number;
  };
}

const blendLayers = (
  rig: RigJointIndex,
  base: LocalPose,
  layers: ReadonlyMap<string, LocalPose>,
) => {
  const result = { ...base };
  for (const joint of rig.byId.values())
    for (const mask of joint.masks ?? []) {
      const pose = layers.get(mask.id);
      if (!pose || !mask.weight) continue;
      for (const id of mask.joints) {
        const value = pose[id];
        if (!value) continue;
        const prior = result[id]!,
          rest = rig.byId.get(id)!;
        const additive = mask.mode === 'additive';
        const delta = mulQuat(
          conjugateQuat(additive ? rest.restRotation : prior.rotation),
          value.rotation,
        );
        result[id] = {
          position: addScaled3(
            prior.position,
            sub3(value.position, additive ? rest.restPosition : prior.position),
            mask.weight,
          ),
          rotation: mulQuat(prior.rotation, scaleQuatPower(delta, mask.weight)),
          scale: addScaled3(
            prior.scale,
            sub3(value.scale, additive ? rest.restScale : prior.scale),
            mask.weight,
          ),
        };
      }
    }
  return result;
};

/** Fresh samples only. Drop interrupted requests before evaluation, then deliver cues using world. */
export const evaluatePose = (rig: RigJointIndex, frame: PoseFrame) => {
  const full = selectPoseOwner(frame.full);
  const live = (channel: LiveChannel) => !full || (!full.terminal && full.allow.includes(channel));
  let local = frame.base;
  if (full) local = { ...local, ...full.pose };
  else if (frame.layers) local = blendLayers(rig, local, frame.layers);
  const { aim, reactions, grip } = frame;
  if (aim && live('aim')) local = aim.apply(local, aim.yaw, aim.pitch, aim.lookYaw, aim.lookPitch);
  if (reactions)
    for (const id of [...reactions.keys()].sort()) {
      const r = reactions.get(id)!;
      if (live(`reaction:${id}`)) local = r.apply(local, r.weight);
    }
  let world = computeWorldTransforms(rig, local);
  if (grip && live('grip')) {
    const result = grip.apply(local, world, grip.item, grip.occupied, grip.timeline, grip.phase);
    if (result !== local) world = computeWorldTransforms(rig, result);
    local = result;
  }
  const socket = (binding: RigSocketAuthoringTelemetry) => {
    const joint = world.get(binding.jointId);
    if (!joint) throw new Error(`Missing joint for socket ${binding.id}`);
    return composeAffine3(joint, socketFrame(binding));
  };
  return { local, world, socket };
};
