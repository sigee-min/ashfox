import * as THREE from 'three';
import { OFFHAND_IK_CHAINS, OFFHAND_IK_GRIP_ANCHOR } from '../../spec/runtime';
import { alignEquipNodeToMount } from './armor';
import type { AshfoxActor } from './types';

export function indexActorBones(root: THREE.Object3D): Record<string, THREE.Object3D> {
  const bones: Record<string, THREE.Object3D> = Object.create(null);
  root.traverse((obj) => {
    const u = obj.userData as { ashfoxId?: string; ashfoxKind?: string } | undefined;
    const isBone = u?.ashfoxKind === undefined || u.ashfoxKind === 'bone';
    if (u?.ashfoxId && isBone) bones[u.ashfoxId] = obj;
    if (
      isBone &&
      obj.name &&
      !obj.name.startsWith('anchor_') &&
      !obj.name.startsWith('hitzone_') &&
      !bones[obj.name]
    ) {
      bones[obj.name] = obj;
    }
  });
  return bones;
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

export function applyEquippedOffhandIk(
  root: THREE.Object3D,
  anchors: Record<string, THREE.Object3D>,
  bones: Record<string, THREE.Object3D>,
  equipped: Map<string, AshfoxActor>,
): void {
  if (equipped.size === 0) return;
  root.updateMatrixWorld(true);
  const rootQ = root.getWorldQuaternion(new THREE.Quaternion());
  for (const chain of OFFHAND_IK_CHAINS) {
    if (equipped.has(chain.freeSocket)) continue;
    const weapon = equipped.get(chain.weaponSocket);
    const targetNode =
      weapon && Object.hasOwn(weapon.anchors, OFFHAND_IK_GRIP_ANCHOR)
        ? weapon.anchors[OFFHAND_IK_GRIP_ANCHOR]
        : undefined;
    if (!targetNode) continue;
    const upper = bones[chain.upperBone];
    const lower = bones[chain.lowerBone];
    const eff =
      (Object.hasOwn(anchors, chain.freeSocket) ? anchors[chain.freeSocket] : undefined) ??
      bones[chain.handBone];
    if (!upper || !lower || !eff) continue;
    const targetWorld = targetNode.getWorldPosition(new THREE.Vector3());
    const poleWorld = new THREE.Vector3(...chain.pole).applyQuaternion(rootQ).normalize();
    solveTwoBoneArmIkThree(upper, lower, eff, targetWorld, poleWorld);
  }
}
