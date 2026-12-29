import type { AshfoxPoseGrip, AshfoxPoseRig } from './pose';
import * as THREE from 'three';
import type { AshfoxActor } from './types';

export function createOffhandIk(
  anchors: Record<string, THREE.Object3D>,
  rig: AshfoxPoseRig | undefined,
  supportOf: (child: AshfoxActor) => THREE.Object3D | undefined,
) {
  let support: THREE.Object3D | undefined;
  const plans = new Map<string, { socket: string; mount: THREE.Object3D; joint: number }>();
  for (const [id, joint] of Object.entries(rig?.sockets ?? {})) {
    const props = rig!.joints[joint]!.data?.hook?.props;
    const mount = anchors[id];
    if (!mount) throw new Error('Missing socket ' + id);
    if (props?.role === 'support') support = mount;
    if (props?.assist) plans.set(id, { socket: props.assist, mount, joint });
  }
  return {
    support,
    bind(socket: string, child: AshfoxActor) {
      if (supportOf(child) && !plans.has(socket))
        throw new Error('Missing assisting chain for ' + socket);
    },
    inputs(equipped: ReadonlyMap<string, AshfoxActor>) {
      const targets: AshfoxPoseGrip[] = [];
      for (const [socket, plan] of plans) {
        if (equipped.has(plan.socket)) continue;
        const child = equipped.get(socket);
        const target = child && supportOf(child);
        if (target)
          targets.push([
            plan.joint,
            plan.mount.worldToLocal(target.getWorldPosition(new THREE.Vector3())).toArray(),
          ]);
      }
      return targets;
    },
  };
}
