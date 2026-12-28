import {
  IDENTITY_MAT3,
  applyAffine3,
  cofactors3x3,
  linearFromQuatScale,
  mulMat3,
  mulMat3Vec3,
  type Mat3,
} from '../math/affine';
import { addScaled3, dot3, length3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { AnimationClip, TransformChannel } from '../model/motion';
import { nodeOrigin, type SceneNode } from '../model/scene';
import type { BakedChannel, Quat, RigJoint } from './contract';
import {
  prepareComposedNumericTransformChannel,
  prepareComposedQuaternionChannel,
  type PreparedBakedChannels,
} from './numericChannel';
import { IDENTITY_QUAT, mulQuat, quatFromEulerXyzDeg } from './quat';

export { mulMat3Vec3, type Mat3 };

const REL_SINGULAR_EPS = 1e-9;

/**
 * Exact affine parent-first TRS world pose: `world(p) = pos + linear * p`.
 * This is the single animation/model pose authority shared by bake FK (IK, secondary),
 * skin bounds, death pinning and motion audits, matching glTF node matrix composition
 * for all uniform, non-uniform and sheared hierarchies.
 */
export interface WorldPose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly linear: Mat3;
}

export const IDENTITY_WORLD: WorldPose = {
  pos: [0, 0, 0],
  quat: IDENTITY_QUAT,
  linear: IDENTITY_MAT3,
};

/** Invert a column-major 3x3 matrix using a scale-relative singularity test; `null` when singular. */
export const invertMat3 = (m: Mat3): Mat3 | null => {
  const n0 = Math.hypot(m[0], m[1], m[2]);
  const n1 = Math.hypot(m[3], m[4], m[5]);
  const n2 = Math.hypot(m[6], m[7], m[8]);
  const maxN = Math.max(n0, n1, n2);
  if (
    !(maxN > 0) ||
    n0 <= REL_SINGULAR_EPS * maxN ||
    n1 <= REL_SINGULAR_EPS * maxN ||
    n2 <= REL_SINGULAR_EPS * maxN
  ) {
    return null;
  }
  const { cof, det } = cofactors3x3(m);
  if (!(Math.abs(det) > REL_SINGULAR_EPS * (n0 * n1 * n2)) || !Number.isFinite(1 / det)) {
    return null;
  }
  const d = 1 / det;
  const inv: Mat3 = [
    cof[0] * d,
    cof[3] * d,
    cof[6] * d,
    cof[1] * d,
    cof[4] * d,
    cof[7] * d,
    cof[2] * d,
    cof[5] * d,
    cof[8] * d,
  ];
  return inv.every(Number.isFinite) ? inv : null;
};

const JACOBI_PAIRS: readonly (readonly [0 | 1 | 2, 0 | 1 | 2])[] = [
  [0, 1],
  [0, 2],
  [1, 2],
];

type MatrixColumns = [Vec3, Vec3, Vec3];

const maxAbsMat3 = (m: Mat3): number => {
  let maxAbs = 0;
  for (let i = 0; i < 9; i += 1) {
    const a = Math.abs(m[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs;
};

const scaledColumns = (m: Mat3, invScale: number): MatrixColumns => [
  scale3([m[0], m[1], m[2]], invScale),
  scale3([m[3], m[4], m[5]], invScale),
  scale3([m[6], m[7], m[8]], invScale),
];

const rotateColumns = (
  cols: MatrixColumns,
  p: 0 | 1 | 2,
  q: 0 | 1 | 2,
  c: number,
  s: number,
): void => {
  const u = cols[p];
  const v = cols[q];
  cols[p] = addScaled3(scale3(u, c), v, -s);
  cols[q] = addScaled3(scale3(v, c), u, s);
};

const orthogonalizePair = (
  cols: MatrixColumns,
  right: MatrixColumns,
  p: 0 | 1 | 2,
  q: 0 | 1 | 2,
): boolean => {
  const pp = dot3(cols[p], cols[p]);
  const qq = dot3(cols[q], cols[q]);
  const pq = dot3(cols[p], cols[q]);
  if (Math.abs(pq) <= Number.EPSILON * Math.sqrt(pp) * Math.sqrt(qq)) return false;
  const tau = (qq - pp) / (2 * pq);
  const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.hypot(1, tau));
  const c = 1 / Math.hypot(1, t);
  const s = t * c;
  rotateColumns(cols, p, q, c, s);
  rotateColumns(right, p, q, c, s);
  return true;
};

/** One-sided Jacobi SVD: orthogonalize M directly, without squaring its condition number. */
const jacobiRightVectors = (cols: MatrixColumns): MatrixColumns => {
  const right: MatrixColumns = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let sweep = 0; sweep < 12; sweep += 1) {
    let changed = false;
    for (const [p, q] of JACOBI_PAIRS) {
      if (orthogonalizePair(cols, right, p, q)) changed = true;
    }
    if (!changed) break;
  }
  return right;
};

/**
 * Moore-Penrose pseudoinverse action `M^+ v` for singular 3x3 matrices, preserving exact
 * inverse scaling on every surviving axis and zeroing collapsed directions.
 */
const pseudoinverseMat3Vec3 = (m: Mat3, v: Vec3): Vec3 => {
  const maxAbs = maxAbsMat3(m);
  if (!(maxAbs > 0) || !Number.isFinite(1 / maxAbs)) return [0, 0, 0];
  const invScale = 1 / maxAbs;
  const cols = scaledColumns(m, invScale);
  const right = jacobiRightVectors(cols);
  const norms = cols.map(length3);
  // Test singular values directly. A collapsed column has only roundoff-sized
  // residual length, even when its corresponding Gram eigenvalue would not be zero.
  const cutoff = REL_SINGULAR_EPS * Math.max(...norms);
  let result: Vec3 = [0, 0, 0];
  for (let k = 0; k < 3; k += 1) {
    const norm = norms[k]!;
    if (norm <= cutoff) continue;
    result = addScaled3(result, right[k]!, dot3(cols[k]!, v) / (norm * norm));
  }
  const out = scale3(result, invScale);
  return out.every(Number.isFinite) ? out : [0, 0, 0];
};

/** Build a root world pose from its local TRS. */
export const worldPoseFromTrs = (pos: Vec3, quat: Quat, scale: Vec3): WorldPose => ({
  pos,
  quat,
  linear: linearFromQuatScale(quat, scale),
});

/** Map a point from a pose's local space into world space. */
export const worldPointOf = (pose: WorldPose, pt: Vec3): Vec3 => applyAffine3(pose, pt);

/** Compose a child's local TRS under its parent's exact affine world pose. */
export const composeWorldPose = (
  p: WorldPose,
  lPos: Vec3,
  lQuat: Quat,
  lScale: Vec3,
): WorldPose => ({
  pos: worldPointOf(p, lPos),
  quat: mulQuat(p.quat, lQuat),
  linear: mulMat3(p.linear, linearFromQuatScale(lQuat, lScale)),
});

/**
 * Map a world-space direction/offset into a pose's local space via its inverse linear matrix,
 * falling back to the Moore-Penrose pseudoinverse on singular transforms so surviving axes
 * retain their exact inverse scale.
 */
export const localVectorOf = (pose: WorldPose, v: Vec3): Vec3 => {
  const inv = invertMat3(pose.linear);
  return inv ? mulMat3Vec3(inv, v) : pseudoinverseMat3Vec3(pose.linear, v);
};

type LocalPoseSampler = (time: number) => {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
};

const prepareLocalPose = (
  node: SceneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  channels: ReadonlyMap<string, TransformChannel>,
): LocalPoseSampler => {
  const parentNode = node.parentId ? nodes[node.parentId] : undefined;
  const restPos = parentNode ? sub3(nodeOrigin(node), nodeOrigin(parentNode)) : nodeOrigin(node);
  const restScale = node.transform.scale;
  const restQuat = quatFromEulerXyzDeg(node.transform.rotation);
  const posCh = channels.get(`${node.id}:position`);
  const rotCh = channels.get(`${node.id}:rotation`);
  const scaleCh = channels.get(`${node.id}:scale`);
  const pos = posCh && prepareComposedNumericTransformChannel(posCh, { restValue: restPos });
  const quat = rotCh && prepareComposedQuaternionChannel(rotCh, node.transform.rotation);
  const scale =
    scaleCh && prepareComposedNumericTransformChannel(scaleCh, { restValue: restScale });
  return (time) => ({
    pos: pos?.(time) ?? restPos,
    quat: quat?.(time) ?? restQuat,
    scale: scale?.(time) ?? restScale,
  });
};

/** Index animation channels by `"<nodeId>:<property>"`. */
export const buildChannelLookup = (
  clip: AnimationClip | null,
): ReadonlyMap<string, TransformChannel> => {
  const map = new Map<string, TransformChannel>();
  if (!clip) return map;
  for (const ch of Object.values(clip.channels)) {
    map.set(`${ch.targetNodeId}:${ch.property}`, ch);
  }
  return map;
};

const resolveBoneWorld = (
  id: string,
  nodes: Readonly<Record<string, SceneNode>>,
  samplers: ReadonlyMap<string, LocalPoseSampler>,
  t: number,
  world: Map<string, WorldPose>,
  visiting: Set<string>,
): WorldPose => {
  const cached = world.get(id);
  if (cached) return cached;
  const node = nodes[id];
  if (visiting.has(id) || !node || node.kind !== 'bone') return IDENTITY_WORLD;
  visiting.add(id);
  const parentNode = node.parentId ? nodes[node.parentId] : undefined;
  const p = parentNode
    ? resolveBoneWorld(parentNode.id, nodes, samplers, t, world, visiting)
    : null;
  const { pos: lPos, quat: lQuat, scale: lScale } = samplers.get(id)!(t);
  const out = p ? composeWorldPose(p, lPos, lQuat, lScale) : worldPoseFromTrs(lPos, lQuat, lScale);
  visiting.delete(id);
  world.set(id, out);
  return out;
};

export type BonePoseSampler = (time: number) => ReadonlyMap<string, WorldPose>;

/** Prepare local channels once before repeated world-space pose queries. */
export const prepareBonePoseSampler = (
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
): BonePoseSampler => {
  const bones = Object.values(nodes).filter((n) => n.kind === 'bone');
  const samplers = new Map(bones.map((n) => [n.id, prepareLocalPose(n, nodes, chMap)]));
  return (time) => {
    const world = new Map<string, WorldPose>();
    const visiting = new Set<string>();
    for (const n of bones) resolveBoneWorld(n.id, nodes, samplers, time, world, visiting);
    return world;
  };
};

/** Compute world-space transforms for all bone nodes at a single clip time. */
export const poseBonesAt = (
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
  t: number,
): ReadonlyMap<string, WorldPose> => prepareBonePoseSampler(nodes, chMap)(t);

const resolveBakedJointWorld = (
  id: string,
  jointMap: ReadonlyMap<string, RigJoint>,
  chMap: ReadonlyMap<string, BakedChannel>,
  time: number,
  world: Map<string, WorldPose>,
  visiting: Set<string>,
  samplers: PreparedBakedChannels,
): WorldPose => {
  const cached = world.get(id);
  if (cached) return cached;
  const joint = jointMap.get(id);
  if (!joint || visiting.has(id)) return IDENTITY_WORLD;
  const lPos = samplers.sampleVec3(chMap.get(`${id}:position`), time, joint.restPosition);
  const lQuat = samplers.sampleQuat(chMap.get(`${id}:rotation`), time, joint.restRotation);
  const lScale = samplers.sampleVec3(chMap.get(`${id}:scale`), time, joint.restScale);
  if (!joint.parentId) {
    const val = worldPoseFromTrs(lPos, lQuat, lScale);
    world.set(id, val);
    return val;
  }
  visiting.add(id);
  const p = resolveBakedJointWorld(
    joint.parentId,
    jointMap,
    chMap,
    time,
    world,
    visiting,
    samplers,
  );
  visiting.delete(id);
  const val = composeWorldPose(p, lPos, lQuat, lScale);
  world.set(id, val);
  return val;
};

export type BakedWorldSampler = (
  time: number,
  jointIds?: readonly string[],
) => ReadonlyMap<string, WorldPose>;

/** Prepare the joint and channel indexes once for a sequence of world-pose queries. */
export const prepareBakedWorldSampler = (
  joints: readonly RigJoint[],
  channels: readonly BakedChannel[],
  samplers: PreparedBakedChannels,
): BakedWorldSampler => {
  const jointMap = new Map(joints.map((j) => [j.id, j]));
  const allJointIds = joints.map((j) => j.id);
  const chMap = new Map(channels.map((c) => [`${c.jointId}:${c.property}`, c]));
  return (time, jointIds = allJointIds) => {
    const world = new Map<string, WorldPose>();
    const visiting = new Set<string>();
    for (const id of jointIds) {
      resolveBakedJointWorld(id, jointMap, chMap, time, world, visiting, samplers);
    }
    return world;
  };
};
