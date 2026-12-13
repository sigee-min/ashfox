import { createPaintIndex, faceCoverage, type PaintIndex } from './eyeMasks';
import { planeCorner } from '../../model/planeCorner';
import { compareText } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../model/identity';
import {
  CUBE_FACE_DIRECTIONS,
  cubeGeometryRotation,
  cubeUnrotatedBounds,
  type CubeNode,
  type CylinderNode,
  type PlaneNode,
  type SceneGraph,
  type SceneNode,
  type TaperNode,
  type WedgeNode,
} from '../../model/scene';
import { expressionSlotPlacement, isExpressionVariantNode } from '../../model/expression';
import type { TextureAsset } from '../../model/texture';
import { effectivelyVisibleGraphNodeIds } from '../../sceneVisibility';
import { buildObbBroadPhase, type ObbBroadPhase } from './broadPhase';
import {
  buildObbFromBasisPoints,
  collectNodeFaces,
  customPrimObb,
  hasAngledRotation,
  primitivePointToModel,
  toModelSpace,
  type AuditFaceBinding,
  type AuditObb,
} from './primObb';

const boneChain = (
  nodes: Readonly<Record<string, SceneNode>>,
  node: SceneNode,
  cache: Map<string, readonly SceneNode[]>,
): readonly SceneNode[] => {
  const cached = cache.get(node.id);
  if (cached !== undefined) return cached;
  const chain: SceneNode[] = [node];
  const seen = new Set<string>([node.id]);
  let parentId = node.parentId;
  while (parentId !== null && chain.length < 128) {
    if (seen.has(parentId)) break;
    const parent = Object.prototype.hasOwnProperty.call(nodes, parentId)
      ? nodes[parentId]
      : undefined;
    if (!parent || parent.kind !== 'bone') break;
    seen.add(parentId);
    chain.push(parent);
    parentId = parent.parentId;
  }
  cache.set(node.id, chain);
  return chain;
};

const cubeObb = (
  node: CubeNode,
  chain: readonly SceneNode[],
  coverage: ReturnType<typeof faceCoverage>,
): AuditObb => {
  const b = cubeUnrotatedBounds(node);
  const f = [b.from[0] - node.inflate, b.from[1] - node.inflate, b.from[2] - node.inflate] as const;
  const t = [b.to[0] + node.inflate, b.to[1] + node.inflate, b.to[2] + node.inflate] as const;
  const mapPt = (pt: Vec3): Vec3 => primitivePointToModel(node, chain, pt);
  const angled =
    hasAngledRotation(cubeGeometryRotation(node)) ||
    chain.some((entry) => hasAngledRotation(entry.transform.rotation));
  const faces = CUBE_FACE_DIRECTIONS.map((dir) => coverage(node.faces[dir]));
  const opaque = faces.every((face) => face.opaque);
  const solidOccluder = faces.every((face) => face.solid);
  return {
    ...buildObbFromBasisPoints(
      node.id,
      node.parentId,
      mapPt([f[0], f[1], f[2]]),
      mapPt([t[0], f[1], f[2]]),
      mapPt([f[0], t[1], f[2]]),
      mapPt([f[0], f[1], t[2]]),
      angled,
      false,
      false,
      opaque,
      'cube',
    ),
    ...(solidOccluder ? { solidOccluder: true } : {}),
    ...(!opaque ? { eyeSurface: { node, from: f, to: t, chain } } : {}),
    primRotation: cubeGeometryRotation(node),
  };
};

const planeObb = (
  node: PlaneNode,
  chain: readonly SceneNode[],
  coverage: ReturnType<typeof faceCoverage>,
): AuditObb => {
  const mapPt = (u: 0 | 1, v: 0 | 1, n: number): Vec3 =>
    toModelSpace(planeCorner(node, u, v, n), chain);
  const expr = isExpressionVariantNode(node);
  return buildObbFromBasisPoints(
    node.id,
    node.parentId,
    mapPt(0, 0, -0.05),
    mapPt(1, 0, -0.05),
    mapPt(0, 1, -0.05),
    mapPt(0, 0, 0.05),
    true,
    true,
    !expr && !coverage(node.faces.front).cutout,
    false,
    'plane',
    expr,
    expr ? expressionSlotPlacement(node) : undefined,
  );
};

const boneStats = (
  nodes: readonly SceneNode[],
  visible: ReadonlySet<string>,
  sceneNodes: Readonly<Record<string, SceneNode>>,
  chainCache: Map<string, readonly SceneNode[]>,
) => {
  const bones = nodes.filter((n) => n.kind === 'bone' && visible.has(n.id));
  const usedAsParent = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  let maxBoneDepth = 0;
  for (const bone of bones) {
    const chain = boneChain(sceneNodes, bone, chainCache);
    if (chain.length > maxBoneDepth) maxBoneDepth = chain.length;
  }
  return {
    boneCount: bones.length,
    maxBoneDepth,
    hasOrphanEmptyBones: bones.some((b) => !usedAsParent.has(b.id)),
  };
};

export interface AuditSceneGeometry {
  readonly paint: PaintIndex;
  readonly visibleNodeIds: ReadonlySet<string>;
  readonly obbs: readonly AuditObb[];
  readonly broadPhase: ObbBroadPhase;
  readonly enabledFaces: readonly AuditFaceBinding[];
  readonly worldMin: Vec3;
  readonly worldMax: Vec3;
  readonly boneCount: number;
  readonly maxBoneDepth: number;
  readonly hasOrphanEmptyBones: boolean;
  readonly boneParents?: ReadonlyMap<string, string | null>;
}

const collectVisibleGeomNodes = (
  nodes: readonly SceneNode[],
  visible: ReadonlySet<string>,
): Array<CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode> =>
  nodes.filter(
    (n): n is CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode =>
      visible.has(n.id) &&
      n.kind !== 'bone' &&
      n.kind !== 'locator' &&
      !(isExpressionVariantNode(n) && n.transform.scale.some((s) => Math.abs(s) <= 1e-6)),
  );

const buildNodeObb = (
  node: CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode,
  chain: readonly SceneNode[],
  coverage: ReturnType<typeof faceCoverage>,
): AuditObb => {
  if (node.kind === 'cube') return cubeObb(node, chain, coverage);
  if (node.kind === 'plane') return planeObb(node, chain, coverage);
  return customPrimObb(node, chain, coverage);
};

const collectGeometryPairs = (
  nodes: readonly SceneNode[],
  visible: ReadonlySet<string>,
  sceneNodes: Readonly<Record<string, SceneNode>>,
  coverage: ReturnType<typeof faceCoverage>,
  chainCache: Map<string, readonly SceneNode[]>,
) => {
  const obbs: AuditObb[] = [];
  const pairs: Array<{
    readonly node: CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode;
    readonly obb: AuditObb;
  }> = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const node of collectVisibleGeomNodes(nodes, visible)) {
    const obb = buildNodeObb(node, boneChain(sceneNodes, node, chainCache), coverage);
    obbs.push(obb);
    pairs.push({ node, obb });
    for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k]!, obb.aabbMin[k]!);
      max[k] = Math.max(max[k]!, obb.aabbMax[k]!);
    }
  }
  return {
    obbs,
    pairs,
    min: obbs.length > 0 ? min : ([0, 0, 0] as Vec3),
    max: obbs.length > 0 ? max : ([0, 0, 0] as Vec3),
  };
};

export const analyzeSceneGeometry = (
  scene: SceneGraph,
  textures: Readonly<Record<string, TextureAsset>>,
): AuditSceneGeometry => {
  const visible = effectivelyVisibleGraphNodeIds(scene);
  const nodes = Object.values(scene.nodes).sort((a, b) => compareText(a.id, b.id));
  const paint = createPaintIndex();
  const coverage = faceCoverage(textures, paint);
  const chainCache = new Map<string, readonly SceneNode[]>();
  const { obbs, pairs, min, max } = collectGeometryPairs(
    nodes,
    visible,
    scene.nodes,
    coverage,
    chainCache,
  );
  const worldCenterY = obbs.length > 0 ? (min[1] + max[1]) * 0.5 : 0;
  const enabledFaces: AuditFaceBinding[] = [];
  for (const pair of pairs) collectNodeFaces(pair.node, pair.obb, worldCenterY, enabledFaces);
  const stats = boneStats(nodes, visible, scene.nodes, chainCache);
  const boneParents = new Map<string, string | null>();
  for (const node of nodes) {
    if (node.kind === 'bone' && visible.has(node.id)) boneParents.set(node.id, node.parentId);
  }
  return {
    paint,
    visibleNodeIds: visible,
    obbs,
    broadPhase: buildObbBroadPhase(obbs),
    enabledFaces,
    worldMin: min,
    worldMax: max,
    ...stats,
    boneParents,
  };
};
