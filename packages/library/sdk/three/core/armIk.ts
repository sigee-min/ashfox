import { actorRotationVector } from './actorPose';
import * as THREE from 'three';
import type { AshfoxActor } from './types';

interface GripBinding {
  mount: THREE.Object3D;
  root: string;
  bend: string;
  end: string;
  assist?: string;
}

export function collectHandGrips(anchors: Record<string, THREE.Object3D>) {
  const grips = new Map<string, GripBinding>();
  let support: THREE.Object3D | undefined;
  for (const [socket, mount] of Object.entries(anchors)) {
    const hook = mount.userData.ashfox?.hook;
    if (hook?.schema !== 'rig.socket') continue;
    const props = hook.props;
    if (props?.role === 'support') {
      if (support) throw new Error('Multiple support anchors');
      support = mount;
    }
    if (props?.role === 'grip')
      grips.set(socket, {
        mount,
        root: props.root,
        bend: props.bend,
        end: props.end,
        assist: props.assist,
      });
  }
  return { grips, support };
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

function supportArm(free: GripBinding) {
  let hand: THREE.Object3D | null = free.mount.parent;
  while (hand && hand.userData.ashfox?.id !== free.end) hand = hand.parent;
  const lower = hand?.parent,
    upper = lower?.parent;
  if (
    !hand ||
    !lower ||
    !upper?.parent ||
    lower.userData.ashfox?.id !== free.bend ||
    upper.userData.ashfox?.id !== free.root
  )
    throw new Error('Invalid assisting grip chain');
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
  l.copy(hand.position).applyQuaternion(lower.quaternion).applyQuaternion(upper.quaternion);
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
  return solve;
}

export function createOffhandIk(
  anchors: Record<string, THREE.Object3D>,
  required: boolean,
  supportOf: (child: AshfoxActor) => THREE.Object3D | undefined,
) {
  const { grips, support } = collectHandGrips(anchors);
  if (required && !support) throw new Error('Missing required support anchor');
  const plans = new Map<string, { socket: string; solve: ReturnType<typeof supportArm> }>();
  const used = new Set<string>();
  for (const [socket, { assist }] of grips) {
    if (!assist) continue;
    const free = grips.get(assist);
    if (!free || socket === assist || used.has(free.root))
      throw new Error('Invalid or ambiguous assisting grip');
    used.add(free.root);
    plans.set(socket, { socket: assist, solve: supportArm(free) });
  }
  return {
    support,
    bind(socket: string, child: AshfoxActor) {
      if (supportOf(child) && !plans.has(socket))
        throw new Error('Missing assisting chain for ' + socket);
    },
    apply(equipped: ReadonlyMap<string, AshfoxActor>) {
      for (const [socket, plan] of plans) {
        if (equipped.has(plan.socket)) continue;
        const child = equipped.get(socket);
        const target = child && supportOf(child);
        if (target) plan.solve(target);
      }
    },
  };
}
