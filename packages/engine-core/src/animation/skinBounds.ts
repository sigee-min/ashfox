import { add3, mul3, sub3 } from '../math/vec3';
import { isExpressionVariantNode } from '../model/expression';
import type { Vec3 } from '../model/identity';
import { primitiveLocalVertices } from '../model/primitives';
import {
  cubeGeometryPivot,
  cubeGeometryRotation,
  cubeUnrotatedBounds,
  type BoneNode,
  type CubeNode,
  type PlaneNode,
  type SceneNode,
} from '../model/scene';
import { canonicalRotatePoint } from '../model/transform';
import type { Quat, SkinBonePoints } from './contract';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  quatFromEulerXyzDeg,
  rotateVec3ByQuat,
} from './quat';

const EPS = 1e-6;

export interface WorldPose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

export const IDENTITY_WORLD: WorldPose = { pos: [0, 0, 0], quat: IDENTITY_QUAT, scale: [1, 1, 1] };

export const composeWorldPose = (
  p: WorldPose,
  lPos: Vec3,
  lQuat: Quat,
  lScale: Vec3,
): WorldPose => ({
  pos: add3(p.pos, rotateVec3ByQuat(mul3(lPos, p.scale), p.quat)),
  quat: mulQuat(p.quat, lQuat),
  scale: mul3(p.scale, lScale),
});

export const safeDivVec3 = (v: Vec3, s: Vec3): Vec3 => [
  Math.abs(s[0]) > EPS ? v[0] / s[0] : v[0],
  Math.abs(s[1]) > EPS ? v[1] / s[1] : v[1],
  Math.abs(s[2]) > EPS ? v[2] / s[2] : v[2],
];

export const nodeOrigin = (node: SceneNode): Vec3 =>
  add3(node.transform.pivot, node.transform.position);

const cubeLocalCorners = (node: CubeNode): readonly Vec3[] => {
  const b = cubeUnrotatedBounds(node);
  const pivot = cubeGeometryPivot(node);
  const rot = cubeGeometryRotation(node);
  const pts: Vec3[] = [];
  for (const x of [b.from[0] - node.inflate, b.to[0] + node.inflate])
    for (const y of [b.from[1] - node.inflate, b.to[1] + node.inflate])
      for (const z of [b.from[2] - node.inflate, b.to[2] + node.inflate]) {
        const rel = sub3([x, y, z], pivot);
        pts.push(
          node.geometryMode === 'oriented-box' ? add3(canonicalRotatePoint(rel, rot), pivot) : rel,
        );
      }
  return pts;
};

const planeLocalCorners = (node: PlaneNode): readonly Vec3[] => {
  const u = node.basis?.uAxis ?? [1, 0, 0];
  const v = node.basis?.vAxis ?? [0, 1, 0];
  const n = node.basis?.normal ?? [0, 0, 1];
  const p = node.transform.pivot;
  const pts: Vec3[] = [];
  for (const x of [0, node.size[0]])
    for (const y of [0, node.size[1]])
      pts.push([
        u[0] * (x - p[0]) + v[0] * (y - p[1]) - n[0] * p[2],
        u[1] * (x - p[0]) + v[1] * (y - p[1]) - n[1] * p[2],
        u[2] * (x - p[0]) + v[2] * (y - p[1]) - n[2] * p[2],
      ]);
  return pts;
};

const nodeLocalVertices = (node: SceneNode): readonly Vec3[] => {
  if (node.kind === 'cube') return cubeLocalCorners(node);
  if (node.kind === 'plane') return planeLocalCorners(node);
  if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
    return primitiveLocalVertices(node).map((pt) => sub3(pt, node.transform.pivot));
  }
  return [];
};

const nodeGeometryRotation = (node: SceneNode): Vec3 =>
  node.kind === 'plane' && node.basis !== undefined ? [0, 0, 0] : node.transform.rotation;

const toRestWorld = (localPt: Vec3, chain: readonly SceneNode[]): Vec3 => {
  let pt = localPt;
  for (let i = 0; i < chain.length; i += 1) {
    const owner = chain[i]!;
    const parent = chain[i + 1];
    const tr = sub3(nodeOrigin(owner), parent ? nodeOrigin(parent) : [0, 0, 0]);
    pt = add3(
      canonicalRotatePoint(mul3(pt, owner.transform.scale), nodeGeometryRotation(owner)),
      tr,
    );
  }
  return pt;
};

const resolveSceneBoneRest = (
  id: string,
  boneMap: ReadonlyMap<string, BoneNode>,
  out: Map<string, WorldPose>,
  visiting: Set<string>,
): WorldPose => {
  const cached = out.get(id);
  if (cached) return cached;
  const bone = boneMap.get(id);
  if (!bone || visiting.has(id)) return IDENTITY_WORLD;
  const parent = bone.parentId ? boneMap.get(bone.parentId) : undefined;
  const localPos = parent ? sub3(nodeOrigin(bone), nodeOrigin(parent)) : nodeOrigin(bone);
  const localQuat = quatFromEulerXyzDeg(bone.transform.rotation);
  if (!parent) {
    const val: WorldPose = { pos: localPos, quat: localQuat, scale: bone.transform.scale };
    out.set(id, val);
    return val;
  }
  visiting.add(id);
  const p = resolveSceneBoneRest(parent.id, boneMap, out, visiting);
  visiting.delete(id);
  const val = composeWorldPose(p, localPos, localQuat, bone.transform.scale);
  out.set(id, val);
  return val;
};

const findOwningBoneChain = (
  node: SceneNode,
  nodeMap: ReadonlyMap<string, SceneNode>,
  boneMap: ReadonlyMap<string, BoneNode>,
): { readonly bone: BoneNode; readonly chain: readonly SceneNode[] } | undefined => {
  const chain: SceneNode[] = [node];
  let currId = node.parentId;
  let ownerBone: BoneNode | undefined;
  while (currId && chain.length < 128) {
    const p = nodeMap.get(currId);
    if (!p) break;
    chain.push(p);
    if (!ownerBone) ownerBone = boneMap.get(p.id);
    currId = p.parentId;
  }
  return ownerBone ? { bone: ownerBone, chain } : undefined;
};

const appendNodeBounds = (
  node: SceneNode,
  nodeMap: ReadonlyMap<string, SceneNode>,
  boneMap: ReadonlyMap<string, BoneNode>,
  restWorld: ReadonlyMap<string, WorldPose>,
  byBone: Map<string, Vec3[]>,
): void => {
  if (node.kind === 'bone' || !node.visible || !node.parentId || isExpressionVariantNode(node))
    return;
  const owned = findOwningBoneChain(node, nodeMap, boneMap);
  const rw = owned ? restWorld.get(owned.bone.id) : undefined;
  if (!owned || !rw) return;
  const list = byBone.get(owned.bone.id) ?? [];
  for (const lv of nodeLocalVertices(node)) {
    const pt = toRestWorld(lv, owned.chain);
    list.push(safeDivVec3(rotateVec3ByQuat(sub3(pt, rw.pos), conjugateQuat(rw.quat)), rw.scale));
  }
  if (list.length > 0) byBone.set(owned.bone.id, list);
};

/** Extract bone-local mesh vertices from lowered scene bones and geometry nodes. */
export const collectSceneSkinBounds = (
  bones: readonly BoneNode[],
  geomNodes: readonly SceneNode[],
): readonly SkinBonePoints[] => {
  const nodeMap = new Map<string, SceneNode>();
  const boneMap = new Map<string, BoneNode>();
  for (const n of [...geomNodes, ...bones]) {
    nodeMap.set(n.id, n);
    if (n.kind === 'bone') boneMap.set(n.id, n);
  }
  const restWorld = new Map<string, WorldPose>();
  for (const b of boneMap.values()) resolveSceneBoneRest(b.id, boneMap, restWorld, new Set());
  const byBone = new Map<string, Vec3[]>();
  for (const node of geomNodes) appendNodeBounds(node, nodeMap, boneMap, restWorld, byBone);
  return [...byBone.entries()].map(([boneId, localPoints]) => ({ boneId, localPoints }));
};
