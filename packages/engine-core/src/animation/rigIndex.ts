import type { Vec3 } from '../model/identity';
import type {
  CombatOps,
  CueEvent,
  IkLimbSpec,
  LayerSpec,
  MotionPose,
  MotionSource,
  Quat,
  RigJoint,
  SecondarySpec,
} from './contract';
import { IDENTITY_WORLD, composeWorldPose, worldPoseFromTrs, type WorldPose } from './worldPose';

interface IndexedRigJoint {
  readonly joint: RigJoint;
  readonly parentId: string | null;
}

export interface RigJointIndex {
  readonly masks: NonNullable<RigJoint['masks']>;
  readonly byId: ReadonlyMap<string, RigJoint>;
  readonly childrenByParent: ReadonlyMap<string, readonly RigJoint[]>;
  readonly order: readonly IndexedRigJoint[];
}

export interface RigSpec extends RigJointIndex {
  readonly joints: readonly RigJoint[];
  readonly chains: Readonly<Record<string, { readonly joints: readonly string[] }>>;
  readonly restWorld: ReadonlyMap<string, WorldPose>;
}

export interface ClipSpec {
  readonly source?: MotionSource;
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  readonly fps: number;
  readonly loop: 'once' | 'loop';
  readonly rig: RigSpec;
  readonly ikLimbs: readonly IkLimbSpec[];
  readonly layers: readonly LayerSpec[];
  readonly poses?: readonly MotionPose[];
  readonly secondaries?: readonly SecondarySpec[];
  readonly combat?: CombatOps;
  readonly cues?: readonly CueEvent[];
}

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
    masks: joints.flatMap((j) => j.masks ?? []),
    order: buildTopologicalOrder(joints, byId),
  };
};

interface LocalJointTrs {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
}

/**
 * Evaluate parent-first TRS world poses into a caller-supplied map in O(N), avoiding per-frame
 * Map allocation in bake/IK hot loops.
 */
export const writeWorldTransforms = (
  rigIndex: RigJointIndex,
  localPose: Readonly<Record<string, LocalJointTrs>>,
  out: Map<string, WorldPose>,
): Map<string, WorldPose> => {
  out.clear();
  for (const { joint, parentId } of rigIndex.order) {
    const local = localPose[joint.id];
    if (!local) continue;
    if (!joint.parentId) {
      out.set(joint.id, worldPoseFromTrs(local.position, local.rotation, local.scale));
      continue;
    }
    const parent = (parentId ? out.get(parentId) : undefined) ?? IDENTITY_WORLD;
    out.set(joint.id, composeWorldPose(parent, local.position, local.rotation, local.scale));
  }
  return out;
};

/**
 * Evaluate parent-first TRS world poses for a sampled local pose in O(N) using a precomputed
 * RigJointIndex. Parent rotation and accumulated scale both apply to child offsets, so bake
 * FK consumers (IK, secondary forcing) share the rendered/exported world space.
 */
export const computeWorldTransforms = (
  rigIndex: RigJointIndex,
  localPose: Readonly<Record<string, LocalJointTrs>>,
): Map<string, WorldPose> =>
  writeWorldTransforms(rigIndex, localPose, new Map<string, WorldPose>());

/** Evaluate parent-first rest-pose TRS world transforms in O(N) without allocating a pose map. */
export const computeRestWorldTransforms = (rigIndex: RigJointIndex): Map<string, WorldPose> => {
  const out = new Map<string, WorldPose>();
  for (const { joint, parentId } of rigIndex.order) {
    if (!joint.parentId) {
      out.set(joint.id, worldPoseFromTrs(joint.restPosition, joint.restRotation, joint.restScale));
      continue;
    }
    const parent = (parentId ? out.get(parentId) : undefined) ?? IDENTITY_WORLD;
    out.set(
      joint.id,
      composeWorldPose(parent, joint.restPosition, joint.restRotation, joint.restScale),
    );
  }
  return out;
};
