import { compareText } from '@ashfox/internal-contracts';
import {
  cylinderLocalBounds,
  obbBasisFromPoints,
  transformPointByChain,
  type TransformLink,
} from '../../math/obb';
import { add3, cross3, dot3, length3, scale3, sub3 } from '../../math/vec3';
import type { Vec3 } from '../../model/identity';
import { planeCorner } from '../../model/planeCorner';
import {
  CUBE_FACE_DIRECTIONS,
  PLANE_FACE_DIRECTIONS,
  cubeGeometryPivot,
  cubeGeometryRotation,
  cubeUnrotatedBounds,
  type CubeFace,
  type CubeNode,
  type CylinderNode,
  type PlaneNode,
  type SceneGraph,
  type SceneNode,
  type TaperNode,
  type WedgeNode,
} from '../../model/scene';
import type { TextureAsset } from '../../model/texture';
import { canonicalRotatePoint } from '../../model/transform';
import { effectivelyVisibleGraphNodeIds } from '../../sceneVisibility';
import { regionIsOpaque } from '../../textures/faceOpacity';
import {
  rasterizeTextureSpec,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import { buildObbBroadPhase, type AuditObb, type ObbBroadPhase } from './broadPhase';

export type { AuditObb };

export interface AuditFaceBinding {
  readonly nodeId: string;
  readonly direction: string;
  readonly face: CubeFace;
  readonly worldArea: number;
  readonly isTop: boolean;
  readonly isBottom: boolean;
}

export interface AuditSceneGeometry {
  readonly visibleNodeIds: ReadonlySet<string>;
  readonly obbs: readonly AuditObb[];
  readonly broadPhase: ObbBroadPhase;
  readonly enabledFaces: readonly AuditFaceBinding[];
  readonly worldMin: Vec3;
  readonly worldMax: Vec3;
  readonly boneCount: number;
  readonly maxBoneDepth: number;
  readonly hasOrphanEmptyBones: boolean;
  readonly boneParents: ReadonlyMap<string, string | null>;
}

/** Return true when `boneId` equals or descends from `ownerId` in `boneParents`. */
export const boneIsOrDescendsFrom = (
  boneId: string | null,
  ownerId: string,
  boneParents: ReadonlyMap<string, string | null>,
): boolean => {
  const visited = new Set<string>();
  for (let cur = boneId; cur !== null; cur = boneParents.get(cur) ?? null) {
    if (cur === ownerId) return true;
    if (visited.has(cur)) break;
    visited.add(cur);
  }
  return false;
};

/** Return true when `boneId` equals or descends from any bone in `owners`. */
export const boneOwnedByAny = (
  boneId: string | null,
  owners: Iterable<string>,
  boneParents: ReadonlyMap<string, string | null>,
): boolean => {
  for (const id of owners) {
    if (boneIsOrDescendsFrom(boneId, id, boneParents)) return true;
  }
  return false;
};

type GeomNode = CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode;

interface TexCoverageCache {
  readonly detailsOpaque: boolean;
  raster: CanonicalTextureRaster | null;
  readonly chartOpaque: Map<string, boolean>;
}

const isChartOpaque = (
  tex: TextureAsset,
  entry: TexCoverageCache,
  uv: readonly [number, number, number, number],
): boolean => {
  const masks = tex.raster!.alphaMasks;
  if (!masks?.length && entry.detailsOpaque) return true;
  const x0 = Math.max(0, Math.floor(Math.min(uv[0], uv[2])));
  const y0 = Math.max(0, Math.floor(Math.min(uv[1], uv[3])));
  const x1 = Math.min(tex.width, Math.ceil(Math.max(uv[0], uv[2])));
  const y1 = Math.min(tex.height, Math.ceil(Math.max(uv[1], uv[3])));
  if (x1 <= x0 || y1 <= y0) return entry.detailsOpaque;
  const masked =
    masks?.some((m) => m.x < x1 && m.x + m.width > x0 && m.y < y1 && m.y + m.height > y0) ?? false;
  if (!masked && entry.detailsOpaque) return true;
  const key = `${x0},${y0},${x1},${y1}`;
  let opaque = entry.chartOpaque.get(key);
  if (opaque === undefined) {
    entry.raster ??= rasterizeTextureSpec(tex.width, tex.height, tex.raster!);
    opaque = regionIsOpaque(entry.raster, [x0, y0, x1, y1]);
    entry.chartOpaque.set(key, opaque);
  }
  return opaque;
};

const createFaceCoverage = (textures: Readonly<Record<string, TextureAsset>>) => {
  const cache = new Map<TextureAsset, TexCoverageCache>();
  const getCache = (tex: TextureAsset): TexCoverageCache => {
    let entry = cache.get(tex);
    if (!entry) {
      const r = tex.raster!;
      entry = {
        detailsOpaque: r.backgroundAlpha === 255 && r.canvasDetails.every((d) => d.alpha === 255),
        raster: null,
        chartOpaque: new Map(),
      };
      cache.set(tex, entry);
    }
    return entry;
  };
  return (face: CubeFace) => {
    const tex = face.textureId === null ? undefined : textures[face.textureId];
    if (!tex?.raster) return { cutout: false, solid: false, opaque: false };
    const entry = getCache(tex);
    const chartOpaque = face.uv ? isChartOpaque(tex, entry, face.uv) : entry.detailsOpaque;
    const cutout = !chartOpaque;
    const solid = face.enabled && tex.renderMode === 'default' && !cutout;
    return { cutout, solid, opaque: solid && chartOpaque };
  };
};

const toLinks = (chain: readonly SceneNode[]): readonly TransformLink[] =>
  chain.map((node) => ({
    origin: add3(node.transform.pivot, node.transform.position),
    rotation: node.transform.rotation,
    scale: node.transform.scale,
  }));

const primitivePointToModel = (
  node: CubeNode | TaperNode | CylinderNode | WedgeNode,
  links: readonly TransformLink[],
  point: Vec3,
): Vec3 => {
  if (node.kind !== 'cube') return transformPointByChain(sub3(point, node.transform.pivot), links);
  const pivot = cubeGeometryPivot(node);
  const rel = sub3(point, pivot);
  const local =
    node.geometryMode === 'oriented-box'
      ? add3(canonicalRotatePoint(rel, cubeGeometryRotation(node)), pivot)
      : rel;
  return transformPointByChain(local, links);
};

const hasAngledRotation = (rot: Vec3): boolean => rot.some((deg) => Math.abs(deg) >= 2.5);

const buildObbFromBasisPoints = (
  nodeId: string,
  parentId: string | null,
  p000: Vec3,
  p100: Vec3,
  p010: Vec3,
  p001: Vec3,
  angled: boolean,
  isPlane: boolean,
  solidPlane: boolean,
  opaque: boolean,
  primKind?: AuditObb['primKind'],
): AuditObb => ({
  nodeId,
  parentId,
  ...(primKind ? { primKind } : {}),
  ...obbBasisFromPoints(p000, p100, p010, p001),
  angled,
  isPlane,
  solidPlane,
  opaque,
});

const solidLocalBounds = (
  node: CubeNode | TaperNode | WedgeNode | CylinderNode,
): readonly [Vec3, Vec3] => {
  if (node.kind === 'cylinder') {
    return cylinderLocalBounds(node.origin, node.radius, node.radiusTop, node.height, node.axis);
  }
  const b = node.kind === 'cube' ? cubeUnrotatedBounds(node) : node.bounds;
  const inf = node.inflate;
  return [
    [b.from[0] - inf, b.from[1] - inf, b.from[2] - inf],
    [b.to[0] + inf, b.to[1] + inf, b.to[2] + inf],
  ];
};

const buildNodeObb = (
  node: GeomNode,
  chain: readonly SceneNode[],
  coverage: ReturnType<typeof createFaceCoverage>,
): AuditObb => {
  const links = toLinks(chain);
  if (node.kind === 'plane') {
    const mapPt = (u: 0 | 1, v: 0 | 1, n: number): Vec3 =>
      transformPointByChain(planeCorner(node, u, v, n), links);
    return buildObbFromBasisPoints(
      node.id,
      node.parentId,
      mapPt(0, 0, -0.05),
      mapPt(1, 0, -0.05),
      mapPt(0, 1, -0.05),
      mapPt(0, 0, 0.05),
      true,
      true,
      !coverage(node.faces.front).cutout,
      false,
      'plane',
    );
  }
  const [f, t] = solidLocalBounds(node);
  const mapPt = (pt: Vec3): Vec3 => primitivePointToModel(node, links, pt);
  const isCube = node.kind === 'cube';
  const primRotation = isCube ? cubeGeometryRotation(node) : node.transform.rotation;
  const angled =
    !isCube ||
    hasAngledRotation(primRotation) ||
    chain.some((entry) => hasAngledRotation(entry.transform.rotation));
  const faces =
    isCube || node.kind === 'taper'
      ? CUBE_FACE_DIRECTIONS.map((d) => coverage(node.faces[d]))
      : null;
  const opaque = faces ? faces.every((face) => face.opaque) : false;
  const solidOccluder = isCube && faces !== null && faces.every((face) => face.solid);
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
      node.kind,
    ),
    ...(solidOccluder ? { solidOccluder: true } : {}),
    primRotation,
  };
};

const obbFaceWorldArea = (obb: AuditObb, dir: string): number => {
  const vx = scale3(obb.ax, obb.half[0] * 2);
  const vy = scale3(obb.ay, obb.half[1] * 2);
  const vz = scale3(obb.az, obb.half[2] * 2);
  if (dir === 'front' || dir === 'back' || dir === 'north' || dir === 'south') {
    return length3(cross3(vx, vy));
  }
  if (dir === 'east' || dir === 'west') return length3(cross3(vz, vy));
  return length3(cross3(vx, vz));
};

const collectNodeFaces = (
  node: GeomNode,
  obb: AuditObb,
  worldCenterY: number,
  out: AuditFaceBinding[],
): void => {
  if (node.kind === 'plane') {
    const ny = Math.abs(dot3(obb.az, [0, 1, 0]));
    const worldArea = obbFaceWorldArea(obb, 'front');
    for (const dir of PLANE_FACE_DIRECTIONS) {
      const face = node.faces[dir];
      if (!face.enabled) continue;
      out.push({
        nodeId: node.id,
        direction: dir,
        face,
        worldArea,
        isTop: ny > 0.5 || obb.center[1] > worldCenterY,
        isBottom: obb.center[1] < worldCenterY,
      });
    }
    return;
  }
  for (const dir of CUBE_FACE_DIRECTIONS) {
    const face = node.faces[dir];
    if (!face.enabled) continue;
    out.push({
      nodeId: node.id,
      direction: dir,
      face,
      worldArea: obbFaceWorldArea(obb, dir),
      isTop: dir === 'up' || (dir !== 'down' && obb.center[1] > worldCenterY),
      isBottom: dir === 'down' || (dir !== 'up' && obb.center[1] < worldCenterY),
    });
  }
};

const boneChain = (
  nodes: Readonly<Record<string, SceneNode>>,
  node: SceneNode,
): readonly SceneNode[] => {
  const chain: SceneNode[] = [node];
  const seen = new Set<string>([node.id]);
  let parentId = node.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = Object.prototype.hasOwnProperty.call(nodes, parentId)
      ? nodes[parentId]
      : undefined;
    if (!parent || parent.kind !== 'bone') break;
    seen.add(parentId);
    chain.push(parent);
    parentId = parent.parentId;
  }
  return chain;
};

const boneStats = (nodes: readonly SceneNode[], parents: ReadonlyMap<string, string | null>) => {
  const usedAsParent = new Set(nodes.map((n) => n.parentId));
  const depthCache = new Map<string, number>();
  const depthOf = (start: string): number => {
    const cached = depthCache.get(start);
    if (cached !== undefined) return cached;
    const path: string[] = [];
    const seen = new Set<string>();
    let cur: string | null = start;
    while (cur !== null && !depthCache.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      path.push(cur);
      cur = parents.get(cur) ?? null;
    }
    let d = cur === null ? 0 : (depthCache.get(cur) ?? 0);
    for (let i = path.length - 1; i >= 0; i -= 1) depthCache.set(path[i]!, (d += 1));
    return d;
  };
  let maxBoneDepth = 0;
  let hasOrphanEmptyBones = false;
  for (const id of parents.keys()) {
    maxBoneDepth = Math.max(maxBoneDepth, depthOf(id));
    if (!usedAsParent.has(id)) hasOrphanEmptyBones = true;
  }
  return { boneCount: parents.size, maxBoneDepth, hasOrphanEmptyBones };
};

const isActiveGeomNode = (node: SceneNode): node is GeomNode =>
  node.kind !== 'bone' && node.kind !== 'locator';

export const analyzeSceneGeometry = (
  scene: SceneGraph,
  textures: Readonly<Record<string, TextureAsset>>,
): AuditSceneGeometry => {
  const visible = effectivelyVisibleGraphNodeIds(scene);
  const nodes = Object.values(scene.nodes).sort((a, b) => compareText(a.id, b.id));
  const coverage = createFaceCoverage(textures);
  const obbs: AuditObb[] = [];
  const pairs: Array<{ readonly node: GeomNode; readonly obb: AuditObb }> = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const boneParents = new Map<string, string | null>();
  for (const node of nodes) {
    if (!visible.has(node.id)) continue;
    if (node.kind === 'bone') {
      boneParents.set(node.id, node.parentId);
      continue;
    }
    if (!isActiveGeomNode(node)) continue;
    const chain = boneChain(scene.nodes, node);
    const owner = chain[1];
    const box = buildNodeObb(node, chain, coverage);
    const obb = owner?.kind === 'bone' && owner.role ? { ...box, jointRole: owner.role } : box;
    obbs.push(obb);
    pairs.push({ node, obb });
    min[0] = Math.min(min[0], obb.aabbMin[0]);
    min[1] = Math.min(min[1], obb.aabbMin[1]);
    min[2] = Math.min(min[2], obb.aabbMin[2]);
    max[0] = Math.max(max[0], obb.aabbMax[0]);
    max[1] = Math.max(max[1], obb.aabbMax[1]);
    max[2] = Math.max(max[2], obb.aabbMax[2]);
  }
  const worldMin: Vec3 = obbs.length > 0 ? min : [0, 0, 0];
  const worldMax: Vec3 = obbs.length > 0 ? max : [0, 0, 0];
  const worldCenterY = obbs.length > 0 ? (worldMin[1] + worldMax[1]) * 0.5 : 0;
  const enabledFaces: AuditFaceBinding[] = [];
  for (const pair of pairs) collectNodeFaces(pair.node, pair.obb, worldCenterY, enabledFaces);
  return {
    visibleNodeIds: visible,
    obbs,
    broadPhase: buildObbBroadPhase(obbs),
    enabledFaces,
    worldMin,
    worldMax,
    ...boneStats(nodes, boneParents),
    boneParents,
  };
};
