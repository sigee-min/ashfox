import { compareText } from '@ashfox/internal-contracts';
import { add3, cross3, dot3, length3, mul3, normalize3, scale3, sub3 } from '../../math/vec3';
import {
  expressionSlotPlacement,
  isExpressionVariantNode,
  type ExpressionPlacement,
} from '../../model/expression';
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
  readonly boneParents?: ReadonlyMap<string, string | null>;
}

type GeomNode = CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode;

interface TexCoverageCache {
  readonly detailsOpaque: boolean;
  raster: CanonicalTextureRaster | null;
  readonly chartOpaque: Map<string, boolean>;
}

const regionAllOpaque = (
  raster: CanonicalTextureRaster,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean => {
  const { width, rgba } = raster;
  for (let y = y0; y < y1; y += 1) {
    let offset = (y * width + x0) * 4 + 3;
    for (let x = x0; x < x1; x += 1, offset += 4) {
      if (rgba.at(offset)! !== 255) return false;
    }
  }
  return true;
};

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
    opaque = regionAllOpaque(entry.raster, x0, y0, x1, y1);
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

const origin = (node: SceneNode): Vec3 => add3(node.transform.pivot, node.transform.position);

const toModelSpace = (localPoint: Vec3, chain: readonly SceneNode[]): Vec3 => {
  let point = localPoint;
  for (let i = 0; i < chain.length; i += 1) {
    const owner = chain[i]!;
    const parent = chain[i + 1];
    const translation = sub3(origin(owner), parent ? origin(parent) : [0, 0, 0]);
    point = add3(
      canonicalRotatePoint(mul3(point, owner.transform.scale), owner.transform.rotation),
      translation,
    );
  }
  return point;
};

const primitivePointToModel = (
  node: CubeNode | TaperNode | CylinderNode | WedgeNode,
  chain: readonly SceneNode[],
  point: Vec3,
): Vec3 => {
  if (node.kind !== 'cube') return toModelSpace(sub3(point, node.transform.pivot), chain);
  const pivot = cubeGeometryPivot(node);
  const rel = sub3(point, pivot);
  const local =
    node.geometryMode === 'oriented-box'
      ? add3(canonicalRotatePoint(rel, cubeGeometryRotation(node)), pivot)
      : rel;
  return toModelSpace(local, chain);
};

const hasAngledRotation = (rot: Vec3): boolean => rot.some((deg) => Math.abs(deg) >= 2.5);

/** Corners and axis-aligned bounds of the box spanned from `p000` by edge vectors `vx`, `vy`, `vz`. */
export const obbCornersAndBounds = (p000: Vec3, vx: Vec3, vy: Vec3, vz: Vec3) => {
  const corners: Vec3[] = [];
  const aabbMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const aabbMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i += 1) {
    const sx = (i >> 2) & 1;
    const sy = (i >> 1) & 1;
    const sz = i & 1;
    const c: Vec3 = [
      p000[0] + sx * vx[0] + sy * vy[0] + sz * vz[0],
      p000[1] + sx * vx[1] + sy * vy[1] + sz * vz[1],
      p000[2] + sx * vx[2] + sy * vy[2] + sz * vz[2],
    ];
    corners.push(c);
    aabbMin[0] = Math.min(aabbMin[0], c[0]);
    aabbMin[1] = Math.min(aabbMin[1], c[1]);
    aabbMin[2] = Math.min(aabbMin[2], c[2]);
    aabbMax[0] = Math.max(aabbMax[0], c[0]);
    aabbMax[1] = Math.max(aabbMax[1], c[1]);
    aabbMax[2] = Math.max(aabbMax[2], c[2]);
  }
  return { corners, aabbMin, aabbMax };
};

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
  isExpression?: boolean,
  expressionPlacement?: ExpressionPlacement,
): AuditObb => {
  const vx = sub3(p100, p000);
  const vy = sub3(p010, p000);
  const vz = sub3(p001, p000);
  const half: Vec3 = [length3(vx) * 0.5, length3(vy) * 0.5, length3(vz) * 0.5];
  const center: Vec3 = [
    p000[0] + (vx[0] + vy[0] + vz[0]) * 0.5,
    p000[1] + (vx[1] + vy[1] + vz[1]) * 0.5,
    p000[2] + (vx[2] + vy[2] + vz[2]) * 0.5,
  ];
  const { corners, aabbMin, aabbMax } = obbCornersAndBounds(p000, vx, vy, vz);
  return {
    nodeId,
    parentId,
    ...(primKind ? { primKind } : {}),
    center,
    half,
    ax: normalize3(vx),
    ay: normalize3(vy),
    az: normalize3(vz),
    corners,
    aabbMin,
    aabbMax,
    volume: Math.max(0, half[0] * half[1] * half[2] * 8),
    angled,
    isPlane,
    solidPlane,
    opaque,
    ...(isExpression ? { isExpression } : {}),
    ...(expressionPlacement ? { expressionPlacement } : {}),
  };
};

const solidLocalBounds = (
  node: CubeNode | TaperNode | WedgeNode | CylinderNode,
): readonly [Vec3, Vec3] => {
  if (node.kind === 'cylinder') {
    const r = Math.max(node.radius, node.radiusTop);
    const o = node.origin;
    if (node.axis === 'y')
      return [
        [o[0] - r, o[1], o[2] - r],
        [o[0] + r, o[1] + node.height, o[2] + r],
      ];
    if (node.axis === 'x')
      return [
        [o[0], o[1] - r, o[2] - r],
        [o[0] + node.height, o[1] + r, o[2] + r],
      ];
    return [
      [o[0] - r, o[1] - r, o[2]],
      [o[0] + r, o[1] + r, o[2] + node.height],
    ];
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
  if (node.kind === 'plane') {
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
  }
  const [f, t] = solidLocalBounds(node);
  const mapPt = (pt: Vec3): Vec3 => primitivePointToModel(node, chain, pt);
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
  node.kind !== 'bone' &&
  node.kind !== 'locator' &&
  !(isExpressionVariantNode(node) && node.transform.scale.some((s) => Math.abs(s) <= 1e-6));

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
