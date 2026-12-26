import { gripActive } from '../../../library/sdk/language/poseBindings';
import type { CueBoundary } from '../../../library/sdk/language/motion';
import { rotationViolation } from './ik';
import { applyAffine3, composeAffine3, type Affine3 } from '../math/affine';
import { add3, isIdentityPosition, isIdentityScale, length3, normalize3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { RigSocketAuthoringTelemetry } from '../model/telemetry';
import type { RigJoint } from './contract';
import { orthogonalPole } from './ellipsoidReach';
import { solveTwoBoneIk } from './footLock';
import type { LocalPose } from './layers';
import { conjugateQuat, mulQuat, rotateVec3ByQuat } from './quat';
import type { RigJointIndex } from './rigIndex';
import { localVectorOf, worldPointOf, type WorldPose } from './worldPose';

export const socketFrame = (socket: RigSocketAuthoringTelemetry): Affine3 => ({
  pos: socket.origin,
  linear: [
    ...(socket.xAxis ?? ([1, 0, 0] as const)),
    ...(socket.upAxis ?? ([0, 1, 0] as const)),
    ...(socket.zAxis ?? ([0, 0, 1] as const)),
  ],
});

const gripHand = (rig: RigJointIndex, socket: RigSocketAuthoringTelemetry) => {
  const seen = new Set<string>();
  let joint = rig.byId.get(socket.jointId);
  let hand: RigJoint | undefined;
  while (joint) {
    if (seen.has(joint.id) || (hand && joint.limb === 'arm' && joint.side !== hand.side))
      throw new Error('Cyclic or crossed grip chain');
    seen.add(joint.id);
    if (
      joint.role === 'end_limb' &&
      joint.limb === 'arm' &&
      (joint.side === 'left' || joint.side === 'right')
    )
      hand = joint;
    joint = joint.parentId ? rig.byId.get(joint.parentId) : undefined;
  }
  if (hand) return hand;
  throw new Error(`Unresolved hand for ${socket.id}`);
};

const armParent = (rig: RigJointIndex, child: RigJoint, role: 'upper_limb' | 'lower_limb') => {
  const joint = child.parentId && rig.byId.get(child.parentId);
  if (
    !joint ||
    joint.role !== role ||
    joint.limb !== 'arm' ||
    joint.side !== child.side ||
    !joint.channels.includes('rotation')
  )
    throw new Error(`Invalid support chain at ${child.id}`);
  return joint;
};

const solveArm = (upper: RigJoint, lower: RigJoint, hand: RigJoint) => {
  const bindUpper = rotateVec3ByQuat(lower.restPosition, upper.restRotation);
  const bindLower = rotateVec3ByQuat(
    hand.restPosition,
    mulQuat(upper.restRotation, lower.restRotation),
  );
  const poleDir = orthogonalPole(
    normalize3(add3(bindUpper, bindLower)),
    bindUpper,
    rotateVec3ByQuat([0, 0, 1], upper.restRotation),
  );
  return (pose: LocalPose, target: Vec3, origin: Vec3) => {
    const u = pose[upper.id]!;
    const l = pose[lower.id]!;
    const h = pose[hand.id]!;
    if (
      ![u, l, h].every((local) => isIdentityScale(local.scale)) ||
      !isIdentityPosition(sub3(l.position, lower.restPosition)) ||
      !isIdentityPosition(sub3(h.position, hand.restPosition))
    )
      throw new Error('Expected rigid support arm');
    const lowerRotation = mulQuat(u.rotation, l.rotation);
    const restUpperDir = rotateVec3ByQuat(l.position, u.rotation);
    const restLowerDir = rotateVec3ByQuat(
      add3(h.position, rotateVec3ByQuat(origin, h.rotation)),
      lowerRotation,
    );
    const upperLen = length3(restUpperDir);
    const lowerLen = length3(restLowerDir);
    if (!(upperLen >= 1e-4 && lowerLen >= 1e-4 && target.every(Number.isFinite)))
      throw new Error('Invalid grip geometry');
    const ik = solveTwoBoneIk({
      rootPos: u.position,
      targetPos: target,
      poleDir,
      upperLen,
      lowerLen,
      restUpperDir,
      restLowerDir,
    });
    const upperQ = mulQuat(ik.upperDeltaQuat, u.rotation);
    const lowerQ = mulQuat(conjugateQuat(upperQ), mulQuat(ik.lowerDeltaQuat, lowerRotation));
    if (rotationViolation(upper, upperQ) || rotationViolation(lower, lowerQ)) return pose;
    return {
      ...pose,
      [upper.id]: { ...u, rotation: upperQ },
      [lower.id]: { ...l, rotation: lowerQ },
    };
  };
};

/** Resolve the mounted item's moving anchor after aim and reactions. Only the support arm may move. */
export const bindGrip = (
  rig: RigJointIndex,
  sockets: readonly RigSocketAuthoringTelemetry[],
  main: string,
  item: readonly RigSocketAuthoringTelemetry[],
) => {
  const anchors = item.filter((a) => a.role === 'support');
  if (!anchors.length) return;
  const grips = sockets.filter((s) => s.role === 'grip');
  const lead = grips.find((s) => s.id === main);
  if (!lead || anchors.length !== 1) throw new Error('Invalid two-hand mount');
  const dominant = gripHand(rig, lead);
  const support = grips.find((s) => s.id !== main);
  if (!support || grips.length !== 2) throw new Error('Expected one opposite hand socket');
  const hand = gripHand(rig, support);
  if (hand.side === dominant.side) throw new Error('Expected opposite hand');
  const lower = armParent(rig, hand, 'lower_limb');
  const upper = armParent(rig, lower, 'upper_limb');
  const solve = solveArm(upper, lower, hand);
  const anchor = anchors[0]!;
  const mountFrame = socketFrame(lead);
  return (
    pose: LocalPose,
    actorWorld: ReadonlyMap<string, WorldPose>,
    itemPose: ReadonlyMap<string, Affine3>,
    occupied: ReadonlySet<string>,
    timeline: readonly CueBoundary[],
    phase: number,
  ) => {
    if (occupied.has(support.id) || !gripActive(timeline, phase)) return pose;
    const weapon = actorWorld.get(lead.jointId);
    const parent = upper.parentId && actorWorld.get(upper.parentId);
    const itemJoint = itemPose.get(anchor.jointId);
    const mount = actorWorld.get(support.jointId);
    const wrist = actorWorld.get(hand.id);
    if (!weapon || !parent || !itemJoint || !mount || !wrist)
      throw new Error('Missing support transform');
    // Item transforms are relative to the main grip, in the actor's length unit.
    const point = applyAffine3(
      composeAffine3(weapon, mountFrame),
      applyAffine3(itemJoint, anchor.origin),
    );
    const origin = localVectorOf(wrist, sub3(worldPointOf(mount, support.origin), wrist.pos));
    return solve(pose, localVectorOf(parent, sub3(point, parent.pos)), origin);
  };
};
