/**
 * Analytical 2-bone arm IK + primary grip alignment helpers emitted into the
 * Three.js runtime SDK (`ashfox-three.ts`). Kept separate from `actor.ts`
 * to maintain clean module boundaries and <= 500-line file budgets.
 */
export const THREE_ARM_IK_HELPERS = `function indexActorBones(root: THREE.Object3D): Record<string, THREE.Object3D> {
  const bones: Record<string, THREE.Object3D> = Object.create(null);
  root.traverse((obj) => {
    const u = obj.userData as { ashfoxId?: string; ashfoxKind?: string } | undefined;
    const isBone = u?.ashfoxKind === undefined || u.ashfoxKind === 'bone';
    if (u?.ashfoxId && isBone) bones[u.ashfoxId] = obj;
    if (isBone && obj.name && !obj.name.startsWith('anchor_') && !obj.name.startsWith('hitzone_') && !bones[obj.name]) {
      bones[obj.name] = obj;
    }
  });
  return bones;
}

function alignWeaponGripToMount(child: AshfoxActor): void {
  const grip = child.anchors.grip;
  if (!grip) return;
  child.root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(child.root.matrixWorld).invert();
  const rel = new THREE.Matrix4().multiplyMatrices(invRoot, grip.matrixWorld);
  const pos = new THREE.Vector3(); const quat = new THREE.Quaternion(); const scl = new THREE.Vector3();
  rel.decompose(pos, quat, scl);
  const invQ = quat.clone().invert();
  child.root.quaternion.copy(invQ);
  child.root.position.copy(pos.negate().applyQuaternion(invQ));
  child.root.updateMatrixWorld(true);
}

function solveTwoBoneArmIkThree(
  upper: THREE.Object3D, lower: THREE.Object3D, effector: THREE.Object3D,
  targetWorld: THREE.Vector3, poleDirWorld: THREE.Vector3,
): void {
  const s = upper.getWorldPosition(new THREE.Vector3());
  const e = lower.getWorldPosition(new THREE.Vector3());
  const h = effector.getWorldPosition(new THREE.Vector3());
  const uVec = e.clone().sub(s); const lVec = h.clone().sub(e);
  const uLen = uVec.length(); const lLen = lVec.length();
  if (uLen < 1e-4 || lLen < 1e-4 || !upper.parent || !lower.parent) return;
  const minR = Math.abs(uLen - lLen) + 1e-4; const maxR = Math.max(minR, (uLen + lLen) * 0.999);
  const dist = targetWorld.distanceTo(s);
  const reach = Math.min(maxR, Math.max(minR, dist));
  const aim = dist > 1e-6 ? targetWorld.clone().sub(s).divideScalar(dist) : uVec.clone().normalize();
  const cosA = Math.max(-1, Math.min(1, (uLen * uLen + reach * reach - lLen * lLen) / (2 * uLen * reach)));
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const pole = poleDirWorld.clone().addScaledVector(aim, -poleDirWorld.dot(aim));
  if (pole.lengthSq() < 1e-6) pole.crossVectors(aim, Math.abs(aim.z) < 0.9 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(1, 0, 0));
  pole.normalize();
  const mid = s.clone().addScaledVector(aim, uLen * cosA).addScaledVector(pole, uLen * sinA);
  const end = s.clone().addScaledVector(aim, reach);
  const qU = new THREE.Quaternion().setFromUnitVectors(uVec.normalize(), mid.clone().sub(s).normalize());
  const parentQ = upper.parent.getWorldQuaternion(new THREE.Quaternion());
  const curUpperQ = upper.getWorldQuaternion(new THREE.Quaternion());
  upper.quaternion.copy(parentQ.invert().multiply(qU.multiply(curUpperQ))).normalize();
  upper.updateMatrixWorld(true);
  const e2 = lower.getWorldPosition(new THREE.Vector3());
  const h2 = effector.getWorldPosition(new THREE.Vector3());
  const qL = new THREE.Quaternion().setFromUnitVectors(h2.sub(e2).normalize(), end.sub(e2).normalize());
  const lowerParentQ = lower.parent.getWorldQuaternion(new THREE.Quaternion());
  const curLowerQ = lower.getWorldQuaternion(new THREE.Quaternion());
  lower.quaternion.copy(lowerParentQ.invert().multiply(qL.multiply(curLowerQ))).normalize();
  upper.updateMatrixWorld(true);
}

const OFFHAND_IK_CHAINS: readonly (readonly [string, string, string, string, string, number])[] = [
  ['main_hand', 'off_hand', 'left_arm', 'left_forearm', 'left_hand', -0.6],
  ['off_hand', 'main_hand', 'right_arm', 'right_forearm', 'right_hand', 0.6],
];

function applyEquippedOffhandIk(
  root: THREE.Object3D, anchors: Record<string, THREE.Object3D>,
  bones: Record<string, THREE.Object3D>, equipped: Map<string, AshfoxActor>,
): void {
  if (equipped.size === 0) return;
  root.updateMatrixWorld(true);
  const rootQ = root.getWorldQuaternion(new THREE.Quaternion());
  for (const [primarySock, oppositeSock, upperId, lowerId, handId, poleX] of OFFHAND_IK_CHAINS) {
    if (equipped.has(oppositeSock)) continue;
    const weapon = equipped.get(primarySock);
    const targetNode = weapon?.anchors.offhand_grip;
    if (!targetNode) continue;
    const upper = bones[upperId]; const lower = bones[lowerId];
    const eff = anchors[oppositeSock] ?? bones[handId];
    if (!upper || !lower || !eff) continue;
    const targetWorld = targetNode.getWorldPosition(new THREE.Vector3());
    const poleWorld = new THREE.Vector3(poleX, -0.35, 0.72).applyQuaternion(rootQ).normalize();
    solveTwoBoneArmIkThree(upper, lower, eff, targetWorld, poleWorld);
  }
}`;
