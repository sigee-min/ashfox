import * as THREE from 'three';
import type { LiveChannel, PoseOwner } from '../../language/poseBindings';
import type { AshfoxReactionJoint } from './types';

type ActorRange = readonly [number, number];
type ActorLimits = { pitch: ActorRange; yaw: ActorRange };

export function actorRotationVector(q: THREE.Quaternion, out: THREE.Vector3) {
  const n = out.set(q.x, q.y, q.z).length();
  return out.multiplyScalar(n ? (2 * Math.atan2(n, Math.abs(q.w)) * (q.w < 0 ? -1 : 1)) / n : 0);
}

export const actorAllows = (owner: PoseOwner | undefined, channel: LiveChannel) =>
  !owner || (!owner.terminal && owner.allow.includes(channel));

function actorPoseJoint(node: THREE.Object3D) {
  const { aimWeight, lookWeight, limits } = node.userData.ashfox;
  return {
    node,
    rest: node.quaternion.clone(),
    position: node.position.clone(),
    saved: node.quaternion.clone(),
    offset: node.position.clone(),
    limits: limits as ActorLimits,
    share: Number(aimWeight ?? 0),
    look: Number(lookWeight ?? 0),
  };
}

type ActorJoint = ReturnType<typeof actorPoseJoint>;

function bindActorDelta(
  joints: Map<string, ActorJoint>,
  { joint, sample, reference }: AshfoxReactionJoint,
) {
  const target = joints.get(joint);
  if (!target) throw new Error('Expected a reaction joint: ' + joint);
  const ref = reference?.rotation ?? target.rest;
  const translation = sample.position?.clone().sub(reference?.position ?? target.position);
  if (
    !(Math.abs(ref.lengthSq() - 1) < 1e-5 && Math.abs(sample.rotation.lengthSq() - 1) < 1e-5) ||
    (translation && !Number.isFinite(translation.lengthSq()))
  )
    throw new RangeError('Invalid reaction transform');
  return {
    node: target.node,
    translation,
    rotation: ref.clone().invert().multiply(sample.rotation).normalize(),
  };
}

function actorReaction(joints: Map<string, ActorJoint>, q: THREE.Quaternion) {
  let deltas: ReturnType<typeof bindActorDelta>[] = [];
  return {
    weight: 0,
    bind(samples: readonly AshfoxReactionJoint[], weight: number) {
      if (new Set(samples.map((s) => s.joint)).size !== samples.length)
        throw new Error('Duplicate reaction joint');
      deltas = samples.map((s) => bindActorDelta(joints, s));
      this.weight = weight;
    },
    clear() {
      deltas.length = 0;
      this.weight = 0;
    },
    apply() {
      if (!this.weight) return;
      for (const d of deltas) {
        if (d.translation) d.node.position.addScaledVector(d.translation, this.weight);
        d.node.quaternion.multiply(q.identity().slerp(d.rotation, this.weight)).normalize();
      }
    },
  };
}

function actorAimPlan(bound: ActorJoint[]) {
  const plan = bound.filter((j) => j.share || j.look);
  const total = plan.reduce((sum, j) => sum + j.share, 0);
  const look = plan.reduce((sum, j) => sum + j.look, 0);
  return plan.map(({ node, rest, limits, share, look: head }) => ({
    node,
    rest,
    share: share ? share / total : 0,
    look: head ? head / look : 0,
    min: new THREE.Vector3(limits.pitch[0], limits.yaw[0], -Infinity).multiplyScalar(
      THREE.MathUtils.DEG2RAD,
    ),
    max: new THREE.Vector3(limits.pitch[1], limits.yaw[1], Infinity).multiplyScalar(
      THREE.MathUtils.DEG2RAD,
    ),
  }));
}

function validateActorAim(y: number, p: number, ly: number, lp: number, count: number) {
  if (!Number.isFinite(y) || !Number.isFinite(p) || !Number.isFinite(ly) || !Number.isFinite(lp))
    throw new RangeError('Invalid aim');
  if (!count && (y || p || ly || lp)) throw new Error('Rig has no aim joints');
}

function actorReactions(joints: Map<string, ActorJoint>, q: THREE.Quaternion) {
  const reactions = new Map<string, ReturnType<typeof actorReaction>>();
  const order: string[] = [];
  const reaction = (id: string) => {
    if (!id) throw new Error('Empty reaction ID');
    let channel = reactions.get(id);
    if (!channel) {
      channel = actorReaction(joints, q);
      reactions.set(id, channel);
      order.push(id);
      order.sort();
    }
    return channel;
  };
  return {
    reaction,
    order,
    clear() {
      reactions.clear();
      order.length = 0;
    },
    apply(owner?: PoseOwner) {
      for (const id of order) if (actorAllows(owner, `reaction:${id}`)) reactions.get(id)!.apply();
    },
  };
}

export function createActorPose(all: ReadonlyMap<string, THREE.Object3D>) {
  const joints = new Map<string, ActorJoint>();
  for (const [id, node] of all) if (node.userData.ashfox?.id) joints.set(id, actorPoseJoint(node));
  const bound = [...joints.values()];
  const plan = actorAimPlan(bound);
  const q = new THREE.Quaternion(),
    v = new THREE.Vector3();
  const channels = actorReactions(joints, q);
  const turn = new THREE.Vector3(),
    look = new THREE.Vector3();
  let saved = false;
  function aim(j: (typeof plan)[number]) {
    actorRotationVector(q.copy(j.rest).invert().multiply(j.node.quaternion), v);
    v.addScaledVector(turn, j.share)
      .clamp(j.min, j.max)
      .addScaledVector(look, j.look)
      .clamp(j.min, j.max);
    // Preserve roll and stay on the principal hemisphere at the half-turn.
    const squared = v.x * v.x + v.y * v.y,
      available = Math.max(0, (Math.PI - 1e-6) ** 2 - v.z * v.z);
    if (squared > available) {
      const scale = Math.sqrt(available / squared);
      v.x *= scale;
      v.y *= scale;
    }
    const angle = v.length();
    j.node.quaternion.copy(j.rest).multiply(q.setFromAxisAngle(v.normalize(), angle));
  }
  return {
    reaction: channels.reaction,
    setAim(y: number, p: number, ly = 0, lp = 0) {
      validateActorAim(y, p, ly, lp, plan.length);
      turn.set(p, y, 0).multiplyScalar(THREE.MathUtils.DEG2RAD);
      look.set(lp, ly, 0).multiplyScalar(THREE.MathUtils.DEG2RAD);
    },
    clear() {
      turn.setScalar(0);
      look.setScalar(0);
      channels.clear();
    },
    restore() {
      if (!saved) return;
      for (const j of bound) {
        j.node.quaternion.copy(j.saved);
        j.node.position.copy(j.offset);
      }
      saved = false;
    },
    apply(owner: PoseOwner | undefined, grip: boolean) {
      const aiming = (turn.lengthSq() || look.lengthSq()) && actorAllows(owner, 'aim');
      if (!aiming && !channels.order.length && !grip) return;
      for (const j of bound) {
        j.saved.copy(j.node.quaternion);
        j.offset.copy(j.node.position);
      }
      saved = true;
      if (aiming) for (const j of plan) aim(j);
      channels.apply(owner);
    },
  };
}
