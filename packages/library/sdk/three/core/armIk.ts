import { actorRotationVector } from './actorPose';
import * as THREE from 'three';
import { OFFHAND_IK_GRIP_ANCHOR } from '../../spec/runtime';
import type { AshfoxActor } from './types';

interface ArmGrip {
  readonly socket: string;
  readonly mount: THREE.Object3D;
  readonly hand: THREE.Object3D;
}

type HandGrips = Partial<Record<'left' | 'right', ArmGrip>>;

export function collectHandGrips(anchors: Record<string, THREE.Object3D>): HandGrips {
  const grips: HandGrips = {};
  for (const [socket, mount] of Object.entries(anchors)) {
    if (mount.userData.ashfox?.hook?.props?.role !== 'grip') continue;
    for (let hand = mount.parent; hand; hand = hand.parent) {
      const joint = hand.userData.ashfox;
      if (joint?.role !== 'end_limb' || joint.limb !== 'arm') continue;
      const side: unknown = joint.side;
      if (side !== 'left' && side !== 'right') break;
      const existing = grips[side];
      if (existing)
        throw new Error(
          `Ambiguous ${side} grip sockets "${existing.socket}" and "${socket}" on joint "${joint.id}".`,
        );
      grips[side] = { socket, mount, hand };
      break;
    }
  }
  return grips;
}

function gripPole(dir: THREE.Vector3, pole: THREE.Vector3, fallback?: THREE.Vector3) {
  pole.addScaledVector(dir, -pole.dot(dir));
  if (pole.lengthSq() < 1e-8 && fallback)
    pole.copy(fallback).addScaledVector(dir, -fallback.dot(dir));
  if (pole.lengthSq() < 1e-8) {
    if (Math.abs(dir.z) < 0.9) pole.set(0, 0, -1);
    else pole.set(1, 0, 0);
    pole.addScaledVector(dir, -pole.dot(dir));
  }
  return pole.normalize();
}

function armLimit(node: THREE.Object3D) {
  const inverse = node.quaternion.clone().invert(),
    v = new THREE.Vector3(),
    q = new THREE.Quaternion();
  const limits = node.userData.ashfox?.limits;
  const within = (angle: number, range?: readonly number[]) =>
    !range || (angle >= range[0]! - 1e-4 && angle <= range[1]! + 1e-4);
  return (rotation: THREE.Quaternion) => {
    if (!limits) return true;
    actorRotationVector(q.copy(inverse).multiply(rotation), v).multiplyScalar(
      THREE.MathUtils.RAD2DEG,
    );
    return within(v.x, limits.pitch) && within(v.y, limits.yaw) && within(v.z, limits.roll);
  };
}

function supportArm(free: ArmGrip | undefined, side: string) {
  const lower = free?.hand.parent,
    upper = lower?.parent;
  const matches = (node: THREE.Object3D, role: string) => {
    const joint = node.userData.ashfox;
    return joint?.role === role && joint.limb === 'arm' && joint.side === side;
  };
  if (
    !free ||
    !lower ||
    !upper ||
    !upper.parent ||
    !matches(lower, 'lower_limb') ||
    !matches(upper, 'upper_limb')
  )
    return;
  const parent = upper.parent,
    checkUpper = armLimit(upper),
    checkLower = armLimit(lower);
  const u = new THREE.Vector3(),
    l = new THREE.Vector3(),
    aim = new THREE.Vector3(),
    mid = new THREE.Vector3(),
    end = new THREE.Vector3();
  const upperQ = new THREE.Quaternion(),
    lowerQ = new THREE.Quaternion(),
    inv = new THREE.Quaternion();
  const local = new THREE.Matrix4();
  u.copy(lower.position).applyQuaternion(upper.quaternion);
  l.copy(free.hand.position).applyQuaternion(lower.quaternion).applyQuaternion(upper.quaternion);
  const pole = gripPole(
    l.add(u).normalize(),
    u.clone(),
    new THREE.Vector3(0, 0, 1).applyQuaternion(upper.quaternion),
  );
  const solve = (target: THREE.Object3D) => {
    // Quantized GLB samples need unit quaternions for a rigid two-link solve.
    upper.quaternion.normalize();
    lower.quaternion.normalize();
    target.getWorldPosition(aim);
    free.mount.getWorldPosition(l);
    local.copy(parent.matrixWorld).invert();
    aim.applyMatrix4(local).sub(upper.position);
    u.copy(lower.position).applyQuaternion(upper.quaternion);
    l.applyMatrix4(local).sub(upper.position).sub(u);
    const a = u.length(),
      b = l.length(),
      dist = aim.length();
    if (a < 1e-4 || b < 1e-4 || !Number.isFinite(dist)) return;
    if (dist < 1e-8) aim.copy(u);
    aim.normalize();
    const reach = THREE.MathUtils.clamp(dist, Math.abs(a - b), a + b);
    const along = THREE.MathUtils.clamp(
      (a * a + reach * reach - b * b) / (2 * Math.max(1e-8, reach)),
      -a,
      a,
    );
    gripPole(aim, mid.copy(pole))
      .multiplyScalar(Math.sqrt(Math.max(0, a * a - along * along)))
      .addScaledVector(aim, along);
    end.copy(aim).multiplyScalar(reach).sub(mid);
    upperQ.setFromUnitVectors(u.normalize(), mid.normalize()).multiply(upper.quaternion);
    lowerQ
      .setFromUnitVectors(l.normalize(), end.normalize())
      .multiply(upper.quaternion)
      .multiply(lower.quaternion)
      .premultiply(inv.copy(upperQ).invert());
    if (!checkUpper(upperQ) || !checkLower(lowerQ)) return;
    upper.quaternion.copy(upperQ);
    lower.quaternion.copy(lowerQ);
  };
  return { socket: free.socket, solve };
}

export function createOffhandIk(anchors: Record<string, THREE.Object3D>) {
  const grips = collectHandGrips(anchors);
  const left = supportArm(grips.left, 'left'),
    right = supportArm(grips.right, 'right');
  const chains = new WeakMap<
    AshfoxActor,
    { arm: NonNullable<typeof left>; target: THREE.Object3D }
  >();
  return {
    bind(socket: string, child: AshfoxActor) {
      const target = child.anchors[OFFHAND_IK_GRIP_ANCHOR];
      if (!target) return;
      const arm =
        grips.right?.socket === socket ? left : grips.left?.socket === socket ? right : undefined;
      if (!arm)
        throw new Error(
          `Socket "${socket}" requires an opposite arm with upper_limb, lower_limb, end_limb and grip for "${child.id}".`,
        );
      chains.set(child, { arm, target });
    },
    apply(equipped: ReadonlyMap<string, AshfoxActor>) {
      for (const child of equipped.values()) {
        const chain = chains.get(child);
        if (chain && !equipped.has(chain.arm.socket)) chain.arm.solve(chain.target);
      }
    },
  };
}
