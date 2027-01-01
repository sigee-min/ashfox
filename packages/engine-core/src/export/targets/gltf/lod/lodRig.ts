import * as model from '../../../../model';
import { isIdentityRotation, isIdentityScale, scale3, add3 } from '../../../../math/vec3';
import type { ModelBoundsAnalysis } from './modelLodShell';
import { compareText } from '@ashfox/internal-contracts';
import { type ModelAabb, partBounds } from '../../../../model/collider';
import { invertAffineMat4, transformPointMat4 } from '../../../../math/affine';
import { localCorners } from '../../../../model/measurement/geometry';

const BONE_DROP = 0.55;
export type LodPartNode =
  model.CubeNode | model.TaperNode | model.WedgeNode | model.CylinderNode | model.PlaneNode;
export const isLodPart = (node: model.SceneNode): node is LodPartNode =>
  node.kind === 'cube' ||
  node.kind === 'taper' ||
  node.kind === 'wedge' ||
  node.kind === 'cylinder' ||
  node.kind === 'plane';

const boneDepth = (id: string, nodes: Readonly<Record<string, model.SceneNode>>) => {
  let d = 0;
  for (let c = nodes[id]; c && c.parentId !== null; c = nodes[c.parentId]) d += 1;
  return d;
};
const isLeafBone = (
  b: model.BoneNode,
  nodes: Readonly<Record<string, model.SceneNode>>,
  kids: ReadonlyMap<string, number>,
) =>
  Boolean(
    b.parentId &&
    nodes[b.parentId]?.kind === 'bone' &&
    (kids.get(b.id) ?? 0) === 0 &&
    isIdentityRotation(b.transform.rotation) &&
    isIdentityScale(b.transform.scale),
  );
export const collectProtectedBones = (
  document: model.ProjectDocument,
  animated: ReadonlySet<string>,
): Set<string> => {
  const protectedBones = new Set<string>();
  for (const target of animated) {
    let currId: string | null = target;
    while (currId !== null && !protectedBones.has(currId)) {
      protectedBones.add(currId);
      currId = document.scene.nodes[currId]?.parentId ?? null;
    }
  }
  return protectedBones;
};
export const pickFlatBones = (
  nodes: Readonly<Record<string, model.SceneNode>>,
  vis: ReadonlySet<string>,
  kept: ReadonlySet<string>,
  a: ModelBoundsAnalysis,
  protectedBones: ReadonlySet<string>,
) => {
  const bones = Object.values(nodes).filter(
    (n): n is model.BoneNode => n.kind === 'bone' && vis.has(n.id),
  );
  if (bones.length <= 2) return new Map<string, string>();
  const [kids, vol] = [new Map<string, number>(), new Map<string, number>()];
  for (const b of bones) if (b.parentId) kids.set(b.parentId, (kids.get(b.parentId) ?? 0) + 1);
  for (const id of kept) {
    const pid = nodes[id]?.parentId;
    if (pid) vol.set(pid, (vol.get(pid) ?? 0) + (a.parts.get(id)?.volume ?? 0));
  }
  const target = Math.max(1, Math.round(bones.length * BONE_DROP));
  const cands = bones
    .filter((b) => !protectedBones.has(b.id) && isLeafBone(b, nodes, kids))
    .sort(
      (x, y) =>
        boneDepth(y.id, nodes) - boneDepth(x.id, nodes) ||
        (vol.get(x.id) ?? 0) - (vol.get(y.id) ?? 0) ||
        compareText(x.id, y.id),
    );
  return new Map(cands.slice(0, target).map((b) => [b.id, b.parentId!]));
};
export const remapNode = (
  node: model.SceneNode,
  kept: ReadonlySet<string>,
  flat: ReadonlyMap<string, string>,
): model.SceneNode | null => {
  if (isLodPart(node) && !kept.has(node.id)) return null;
  if (node.kind === 'bone') {
    if (flat.has(node.id)) return null;
    const t = node.transform;
    const copy: model.BoneNode = {
      ...node,
      transform: {
        position: [...t.position],
        rotation: [...t.rotation],
        scale: [...t.scale],
        pivot: [...t.pivot],
      },
    };
    model.sealCanonicalBoneFrame(copy);
    return copy;
  }
  // Flattening a translation preserves the absolute child origin. Only the parent changes.
  const fp = node.parentId ? flat.get(node.parentId) : undefined;
  return fp ? { ...node, parentId: fp } : node;
};

export interface Detail extends ModelAabb {
  node: LodPartNode;
  driver: string;
  binding?: string;
}
export interface Region extends Detail {
  joint: model.BoneNode;
  binding: string;
}
// Both tiers use the same bind-space geometry and joint ownership as the near mesh.
export type Patch = NonNullable<Extract<model.SceneNode, { kind: 'locator' }>['patch']>;

export const paintedParts = (doc: model.ProjectDocument) => {
  const patches = new Map<string, Patch[]>();
  for (const node of Object.values(doc.scene.nodes)) {
    if (node.kind !== 'locator' || !node.patch || !node.transform.scale[0]) continue;
    const { slot, second } = node.patch;
    const id = slot
      .split('/')
      .slice(0, second ? -2 : -1)
      .join('/');
    patches.set(id, [...(patches.get(id) ?? []), node.patch]);
  }
  return patches;
};

export const canResize = (node: LodPartNode): node is model.AxisCubeNode | model.TaperNode =>
  node.kind === 'taper' || (node.kind === 'cube' && node.geometryMode === 'axis-box');
export const texturedGroups = (groups: Detail[][], worlds: ModelBoundsAnalysis['worlds']) => {
  const selected = new Map<string, model.SceneNode>();
  for (const group of groups) {
    const { node } = group[0]!;
    if (group.length === 1 || !canResize(node)) {
      selected.set(node.id, node);
      continue;
    }
    // Fit all corners in the surviving part's frame, even for rotated neighbours.
    const inverse = invertAffineMat4(worlds.get(node.id)!);
    const points = group.flatMap(({ node: n }) =>
      localCorners(n).map((v) => {
        const world = transformPointMat4(worlds.get(n.id)!, scale3(v, 1 / 16));
        return add3(node.transform.pivot, scale3(transformPointMat4(inverse, world), 16));
      }),
    );
    const { min: from, max: to } = partBounds(points);
    selected.set(node.id, { ...node, bounds: { from, to }, inflate: [0, 0, 0] });
  }
  return selected;
};

export const retainedPartsDocument = (
  document: model.ProjectDocument,
  kept: ReadonlySet<string> | ReadonlyMap<string, model.SceneNode>,
): model.ProjectDocument => {
  const nodes: Record<string, model.SceneNode> = {};
  for (const node of Object.values(document.scene.nodes))
    if (!isLodPart(node) || kept.has(node.id))
      nodes[node.id] = 'get' in kept ? (kept.get(node.id) ?? node) : node;
  return { ...document, scene: { ...document.scene, nodes } };
};
export type Patches = ReturnType<typeof paintedParts>;
