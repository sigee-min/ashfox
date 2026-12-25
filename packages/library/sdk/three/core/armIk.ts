import * as THREE from 'three';
import { OFFHAND_IK_GRIP_ANCHOR } from '../../spec/runtime';
import { alignEquipNodeToMount } from './armor';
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

export function alignWeaponGripToMount(child: AshfoxActor): void {
  alignEquipNodeToMount(child.root, child.anchors);
}

function solveTwoBoneArmIkThree(
  upper: THREE.Object3D,
  lower: THREE.Object3D,
  effector: THREE.Object3D,
  targetWorld: THREE.Vector3,
  poleDirWorld: THREE.Vector3,
): void {
  const s = upper.getWorldPosition(new THREE.Vector3());
  const e = lower.getWorldPosition(new THREE.Vector3());
  const h = effector.getWorldPosition(new THREE.Vector3());
  const uVec = e.clone().sub(s);
  const lVec = h.clone().sub(e);
  const uLen = uVec.length();
  const lLen = lVec.length();
  if (uLen < 1e-4 || lLen < 1e-4 || !upper.parent || !lower.parent) return;
  const minR = Math.abs(uLen - lLen) + 1e-4;
  const maxR = Math.max(minR, (uLen + lLen) * 0.999);
  const dist = targetWorld.distanceTo(s);
  const reach = Math.min(maxR, Math.max(minR, dist));
  const aim =
    dist > 1e-6 ? targetWorld.clone().sub(s).divideScalar(dist) : uVec.clone().normalize();
  const cosA = Math.max(
    -1,
    Math.min(1, (uLen * uLen + reach * reach - lLen * lLen) / (2 * uLen * reach)),
  );
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const pole = poleDirWorld.clone().addScaledVector(aim, -poleDirWorld.dot(aim));
  if (pole.lengthSq() < 1e-6) {
    pole.crossVectors(
      aim,
      Math.abs(aim.z) < 0.9 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(1, 0, 0),
    );
  }
  pole.normalize();
  const mid = s
    .clone()
    .addScaledVector(aim, uLen * cosA)
    .addScaledVector(pole, uLen * sinA);
  const end = s.clone().addScaledVector(aim, reach);
  const qU = new THREE.Quaternion().setFromUnitVectors(
    uVec.normalize(),
    mid.clone().sub(s).normalize(),
  );
  const parentQ = upper.parent.getWorldQuaternion(new THREE.Quaternion());
  const curUpperQ = upper.getWorldQuaternion(new THREE.Quaternion());
  upper.quaternion.copy(parentQ.invert().multiply(qU.multiply(curUpperQ))).normalize();
  upper.updateMatrixWorld(true);
  const e2 = lower.getWorldPosition(new THREE.Vector3());
  const h2 = effector.getWorldPosition(new THREE.Vector3());
  const qL = new THREE.Quaternion().setFromUnitVectors(
    h2.sub(e2).normalize(),
    end.sub(e2).normalize(),
  );
  const lowerParentQ = lower.parent.getWorldQuaternion(new THREE.Quaternion());
  const curLowerQ = lower.getWorldQuaternion(new THREE.Quaternion());
  lower.quaternion.copy(lowerParentQ.invert().multiply(qL.multiply(curLowerQ))).normalize();
  upper.updateMatrixWorld(true);
}

function bindOffhandIk(grips: HandGrips, socket: string, child: AshfoxActor) {
  const target = child.anchors[OFFHAND_IK_GRIP_ANCHOR];
  if (!target) return;
  const side =
    grips.right?.socket === socket ? 'left' : grips.left?.socket === socket ? 'right' : undefined;
  const free = side && grips[side];
  const lower = free?.hand.parent;
  const upper = lower?.parent;
  const matches = (node: THREE.Object3D | null | undefined, role: string) => {
    const joint = node?.userData.ashfox;
    return joint?.role === role && joint.limb === 'arm' && joint.side === side;
  };
  if (!free || !lower || !upper || !matches(lower, 'lower_limb') || !matches(upper, 'upper_limb'))
    throw new Error(
      `Socket "${socket}" requires an opposite arm with upper_limb, lower_limb, end_limb and grip for "${child.id}".`,
    );
  return {
    free,
    lower,
    upper,
    target,
    pole: new THREE.Vector3(side === 'left' ? -0.6 : 0.6, -0.35, 0.72),
  };
}

export function createOffhandIk(anchors: Record<string, THREE.Object3D>) {
  const grips = collectHandGrips(anchors);
  const chains = new WeakMap<AshfoxActor, NonNullable<ReturnType<typeof bindOffhandIk>>>();
  return {
    bind(socket: string, child: AshfoxActor) {
      const chain = bindOffhandIk(grips, socket, child);
      if (chain) chains.set(child, chain);
    },
    apply(root: THREE.Object3D, equipped: ReadonlyMap<string, AshfoxActor>) {
      for (const child of equipped.values()) {
        const chain = chains.get(child);
        if (!chain || equipped.has(chain.free.socket)) continue;
        const { free, lower, upper, target, pole } = chain;
        root.updateMatrixWorld(true);
        const rootQ = root.getWorldQuaternion(new THREE.Quaternion());
        solveTwoBoneArmIkThree(
          upper,
          lower,
          free.mount,
          target.getWorldPosition(new THREE.Vector3()),
          pole.clone().applyQuaternion(rootQ).normalize(),
        );
      }
    },
  };
}
