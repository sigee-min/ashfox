import { add3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { Quat, RigJoint } from './contract';
import { IDENTITY_QUAT, mulQuat, rotateVec3ByQuat } from './quat';

interface IndexedRigJoint {
  readonly joint: RigJoint;
  readonly parentId: string | null;
}

export interface RigJointIndex {
  readonly byId: ReadonlyMap<string, RigJoint>;
  readonly childrenByParent: ReadonlyMap<string, readonly RigJoint[]>;
  readonly order: readonly IndexedRigJoint[];
}

const ORIGIN_TRANSFORM: { readonly pos: Vec3; readonly quat: Quat } = {
  pos: [0, 0, 0],
  quat: IDENTITY_QUAT,
};

const collectRigMaps = (
  joints: readonly RigJoint[],
): {
  readonly byId: Map<string, RigJoint>;
  readonly childrenByParent: Map<string, RigJoint[]>;
} => {
  const byId = new Map<string, RigJoint>();
  const childrenByParent = new Map<string, RigJoint[]>();
  for (const joint of joints) {
    if (byId.has(joint.id)) continue;
    byId.set(joint.id, joint);
    if (!joint.parentId) continue;
    const list = childrenByParent.get(joint.parentId);
    if (list) list.push(joint);
    else childrenByParent.set(joint.parentId, [joint]);
  }
  return { byId, childrenByParent };
};

const appendJointChain = (
  start: RigJoint,
  byId: ReadonlyMap<string, RigJoint>,
  visited: Set<string>,
  visiting: Set<string>,
  order: IndexedRigJoint[],
): void => {
  const chain: RigJoint[] = [];
  let cur: RigJoint | undefined = start;
  while (cur && !visited.has(cur.id) && !visiting.has(cur.id)) {
    visiting.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    visiting.delete(node.id);
    const parentId = node.parentId && visited.has(node.parentId) ? node.parentId : null;
    visited.add(node.id);
    order.push({ joint: node, parentId });
  }
};

const buildTopologicalOrder = (
  joints: readonly RigJoint[],
  byId: ReadonlyMap<string, RigJoint>,
): readonly IndexedRigJoint[] => {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const order: IndexedRigJoint[] = [];
  for (const joint of joints) {
    if (visited.has(joint.id)) continue;
    const canonical = byId.get(joint.id);
    if (canonical) appendJointChain(canonical, byId, visited, visiting, order);
  }
  return order;
};

/** Pre-index rig joints by id, children, and parent-first evaluation order once per rig. */
export const buildRigJointIndex = (joints: readonly RigJoint[]): RigJointIndex => {
  const { byId, childrenByParent } = collectRigMaps(joints);
  return {
    byId,
    childrenByParent,
    order: buildTopologicalOrder(joints, byId),
  };
};

/** Evaluate world-space transforms for a pose in O(N) using a precomputed RigJointIndex. */
export const computeWorldTransforms = (
  rigIndex: RigJointIndex,
  localPose: Readonly<Record<string, { readonly position: Vec3; readonly rotation: Quat }>>,
): Map<string, { readonly pos: Vec3; readonly quat: Quat }> => {
  const world = new Map<string, { readonly pos: Vec3; readonly quat: Quat }>();
  for (const { joint, parentId } of rigIndex.order) {
    const local = localPose[joint.id];
    if (!local) continue;
    if (!joint.parentId) {
      world.set(joint.id, { pos: local.position, quat: local.rotation });
      continue;
    }
    const parent = (parentId ? world.get(parentId) : undefined) ?? ORIGIN_TRANSFORM;
    world.set(joint.id, {
      pos: add3(parent.pos, rotateVec3ByQuat(local.position, parent.quat)),
      quat: mulQuat(parent.quat, local.rotation),
    });
  }
  return world;
};
