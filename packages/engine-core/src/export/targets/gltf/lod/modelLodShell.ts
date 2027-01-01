import type { TextureCanvasDetail } from '../../../../model/texture';
import { partBounds, type ModelAabb } from '../../../../model/collider';
import type { GltfAshfoxLodExtras } from '../contract';
import { compareText } from '@ashfox/internal-contracts';
import {
  CUBE_FACE_DIRECTIONS,
  PLANE_FACE_DIRECTIONS,
  cubeFaceCorners,
  cubeGeometryPivot,
  cubeUnrotatedBounds,
  type CubeNode,
  type CylinderNode,
  type PlaneNode,
  type ProjectDocument,
  type SceneNode,
  type TaperNode,
  type TextureAsset,
  type Vec3,
  type WedgeNode,
} from '../../../../model';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import { compileOpaqueCubeFaceOcclusion, type CubeFaceOcclusion } from '../../../occlusion/cube';
import type { GltfGeometryOptions } from '../mesh/binary';
import { compileGltfPlanePrimitiveData } from '../mesh/plane';
import { measureCustomPrimMetrics } from '../mesh/primMesh';
import { transformPointMat4, type Mat4 } from '../../../../math/affine';
import { buildRestMaps, computeWorldMatrices } from '../scene';
import { scale3, add3, cross3, length3, sub3 } from '../../../../math/vec3';

export const MODEL_LOD_DISTANCES = [0, 18, 45] as const;
const SCALE = 1 / 16;
export const VEHICLE_ENDPOINT_RATIO = 0.05;

interface ModelPartSize {
  readonly id: string;
  readonly box: ModelAabb;
  readonly surface?: ModelAabb;

  readonly volume: number;
  readonly triCount: number;
  readonly exposedTriangles?: number;
  /** Collapsed to zero scale at rest, so a static (unskinned) proxy never shows it. */
  readonly restHidden?: boolean;
}
export interface ModelBoundsAnalysis {
  readonly visibleNodeIds: ReadonlySet<string>;
  readonly totalPartVolume: number;
  readonly worlds: ReadonlyMap<string, Mat4>;
  readonly sphere: GltfAshfoxLodExtras['sphere'];

  readonly parts: ReadonlyMap<string, ModelPartSize>;
  readonly lod0TriCount: number;
}
export interface LodChart {
  start: number;
  texture: string;
  painted: boolean;
  uvs: readonly number[];
}
export interface ModelLod2Mesh {
  readonly charts: readonly LodChart[];
  readonly twoSided: boolean;
  readonly skin?: { jointIds: string[]; joints: number[] };
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly colors: readonly number[];
  readonly emission: readonly number[];
  /** Per vertex: the colour channel that paints it, if any. */
  readonly paint: readonly TextureCanvasDetail['paint'][];
  readonly indices: readonly number[];
}
interface BoundsCtx {
  doc: ProjectDocument;
  kids: ReadonlyMap<string | null, readonly SceneNode[]>;
  worlds: ReadonlyMap<string, Mat4>;
  volumeScales: ReadonlyMap<string, number>;
  occ: CubeFaceOcclusion;
  parts: Map<string, ModelPartSize>;
  vol: number;
  tris: number;
}

/**
 * World matrices for visible nodes via the same rest maps and composition as
 * LOD0, plus each node's world volume scale. The volume scale is the product
 * of |rest scale| along the ancestor chain: exactly |det(world)| without the
 * float noise a rotated matrix carries, so equal parts keep equal volumes and
 * the part tie-break stays rotation independent.
 */
const modelRestFrames = (
  doc: ProjectDocument,
  vis: ReadonlySet<string>,
): {
  readonly worlds: ReadonlyMap<string, Mat4>;
  readonly volumeScales: ReadonlyMap<string, number>;
} => {
  const ordered = Object.values(doc.scene.nodes)
    .filter((n) => vis.has(n.id))
    .sort((a, b) => compareText(a.id, b.id));
  const rest = buildRestMaps(ordered, doc, SCALE);
  const volumeScales = new Map<string, number>();
  const volumeScaleOf = (id: string): number => {
    const known = volumeScales.get(id);
    if (known !== undefined) return known;
    const s = rest.restScaleById.get(id) ?? [1, 1, 1];
    const parentId = doc.scene.nodes[id]?.parentId;
    const parent = parentId && rest.restScaleById.has(parentId) ? volumeScaleOf(parentId) : 1;
    const value = parent * Math.abs(s[0] * s[1] * s[2]);
    volumeScales.set(id, value);
    return value;
  };
  for (const n of ordered) volumeScaleOf(n.id);
  const worlds = computeWorldMatrices(
    ordered,
    rest.restTranslationById,
    rest.restRotationById,
    rest.restScaleById,
  );
  return { worlds, volumeScales };
};

/** Groups visible scene nodes by parentId in deterministic sorted order. */
const childrenOf = (doc: ProjectDocument, vis: ReadonlySet<string>) => {
  const map = new Map<string | null, SceneNode[]>();
  for (const n of Object.values(doc.scene.nodes)) {
    if (!vis.has(n.id)) continue;
    const list = map.get(n.parentId) ?? [];
    list.push(n);
    map.set(n.parentId, list);
  }
  for (const list of map.values()) list.sort((a, b) => compareText(a.id, b.id));
  return map;
};

const measureCubeNode = (ctx: BoundsCtx, node: CubeNode, world: Mat4): void => {
  const [b, p] = [cubeUnrotatedBounds(node), cubeGeometryPivot(node)];
  const lo = scale3(sub3(sub3(b.from, p), node.inflate), SCALE);
  const hi = scale3(add3(sub3(b.to, p), node.inflate), SCALE);
  const points: Vec3[] = [];
  for (let m = 0; m < 8; m += 1) {
    const w = transformPointMat4(world, [
      m & 1 ? hi[0]! : lo[0]!,
      m & 2 ? hi[1]! : lo[1]!,
      m & 4 ? hi[2]! : lo[2]!,
    ]);
    points.push(w);
  }
  const enabled = CUBE_FACE_DIRECTIONS.filter((d) => node.faces[d].enabled);
  const faces = enabled.filter((d) => !ctx.occ.get(node.id)?.has(d)).length;
  const surface =
    enabled.length === 1
      ? partBounds(cubeFaceCorners(enabled[0]!, lo, hi).map((p) => transformPointMat4(world, p)))
      : undefined;
  const vol =
    ((hi[0]! - lo[0]!) * (hi[1]! - lo[1]!) * (hi[2]! - lo[2]!) * ctx.volumeScales.get(node.id)!) /
    SCALE ** 3;
  ctx.parts.set(node.id, {
    id: node.id,
    surface,
    box: partBounds(points),
    volume: vol,
    triCount: faces * 2,
    exposedTriangles: enabled.length * 2,
  });
  ctx.vol += vol;
  ctx.tris += faces * 2;
};

const measureCustomPrimNode = (
  ctx: BoundsCtx,
  node: TaperNode | WedgeNode | CylinderNode,
  world: Mat4,
): void => {
  const { worldPts, volume, triCount } = measureCustomPrimMetrics(
    node,
    SCALE,
    ctx.volumeScales.get(node.id)!,
    (l) => transformPointMat4(world, l),
  );
  ctx.parts.set(node.id, {
    id: node.id,
    box: partBounds(worldPts),
    volume,
    triCount,
  });
  ctx.vol += volume;
  ctx.tris += triCount;
};

const EMPTY_LOD_GEOMETRY_OPTIONS: GltfGeometryOptions = {
  materialByTextureId: new Map(),
  singleSidedMaterialByTextureId: new Map(),
  unitScale: SCALE,
};

/** Geometry-only compile options for LOD measurement and the untextured LOD2 proxy. */
export const lodGeometryOptions = (cubeFaceOcclusion?: CubeFaceOcclusion): GltfGeometryOptions =>
  cubeFaceOcclusion
    ? { ...EMPTY_LOD_GEOMETRY_OPTIONS, cubeFaceOcclusion }
    : EMPTY_LOD_GEOMETRY_OPTIONS;

/**
 * Planes are first-class LOD parts. Their importance is the volume of the cube
 * whose face has the plane's world area (area^1.5, source units), so faces,
 * tufts, wings and plane-only props compete with volumetric parts instead of
 * scoring zero.
 */
const measurePlaneNode = (ctx: BoundsCtx, node: PlaneNode, world: Mat4): void => {
  const prims = compileGltfPlanePrimitiveData(ctx.doc, node, EMPTY_LOD_GEOMETRY_OPTIONS);
  const triCount = prims.reduce((sum, prim) => sum + prim.indices.length / 3, 0);
  const restHidden = (ctx.volumeScales.get(node.id) ?? 1) === 0;
  let area = 0;
  let box: ModelAabb | undefined;
  const front = prims[0];
  if (front && !restHidden) {
    const w = [0, 1, 2, 3].map((i) =>
      transformPointMat4(world, [
        front.positions[i * 3]!,
        front.positions[i * 3 + 1]!,
        front.positions[i * 3 + 2]!,
      ]),
    );
    box = partBounds(w);
    const [u, v] = [sub3(w[1]!, w[0]!), sub3(w[3]!, w[0]!)];
    area = length3(cross3(u, v)) / SCALE ** 2;
  }
  const volume = area ** 1.5;
  ctx.parts.set(node.id, {
    id: node.id,
    box: box ?? partBounds([]),
    volume,
    triCount,
    restHidden,
  });
  ctx.vol += volume;
  ctx.tris += triCount;
};

const walkBounds = (ctx: BoundsCtx, node: SceneNode): void => {
  const world = ctx.worlds.get(node.id)!;
  if (node.kind === 'cube') measureCubeNode(ctx, node, world);
  else if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
    measureCustomPrimNode(ctx, node, world);
  } else if (node.kind === 'plane') measurePlaneNode(ctx, node, world);
  for (const ch of ctx.kids.get(node.id) ?? []) walkBounds(ctx, ch);
};

/** Computes bounding box/sphere, part volumes, and LOD0 triangle counts for a ProjectDocument. */
export const computeModelBoundsAndPartSizes = (document: ProjectDocument): ModelBoundsAnalysis => {
  const vis = effectivelyVisibleSceneNodeIds(document);
  const frames = modelRestFrames(document, vis);
  const ctx: BoundsCtx = {
    doc: document,
    kids: childrenOf(document, vis),
    worlds: frames.worlds,
    volumeScales: frames.volumeScales,
    occ: compileOpaqueCubeFaceOcclusion(document),
    parts: new Map(),
    vol: 0,
    tris: 0,
  };
  for (const rid of document.scene.roots)
    if (document.scene.nodes[rid] && vis.has(rid)) walkBounds(ctx, document.scene.nodes[rid]!);
  const points = [...ctx.parts.values()].flatMap((p) =>
    p.restHidden ? [] : [p.box.min, p.box.max],
  );
  const ok = points.length > 0;
  const { min, max } = partBounds(points);
  const [dx, dy, dz] = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const sphere: [number, number, number, number] = [
    (min[0] + max[0]) * 0.5,
    (min[1] + max[1]) * 0.5,
    (min[2] + max[2]) * 0.5,
    Math.max(ok ? 0.1 : 0.5, Math.hypot(dx, dy, dz) * 0.5),
  ];
  return {
    visibleNodeIds: vis,
    totalPartVolume: ctx.vol,
    worlds: frames.worlds,
    sphere,
    parts: ctx.parts,
    lod0TriCount: ctx.tris,
  };
};

/** The ranked prefix is a starting selection. Only rebuilt indices measure the far mesh. */
export const retainedDetails = (a: ModelBoundsAnalysis, budget: number, staticPose = false) => {
  const parts = [...a.parts.values()].filter((p) => !staticPose || !p.restHidden);
  const significant = (p: ModelPartSize) => p.volume >= a.totalPartVolume * 0.015;
  const candidates = parts.filter(significant);
  const ranked = (candidates.length ? candidates : parts).sort(
    (x, y) => y.volume - x.volume || compareText(y.id, x.id),
  );
  let count = 0;
  for (const part of ranked) {
    if (count >= 2 && budget < part.triCount) break;
    budget -= part.triCount;
    count++;
  }
  return {
    kept: new Set(ranked.slice(0, count).map((p) => p.id)),
    omitted: ranked.slice(count).filter(significant),
  };
};

const nodeTextureIds = (node: SceneNode): readonly string[] => {
  if (node.kind === 'bone' || node.kind === 'locator') return [];
  const faces = node.kind === 'plane' ? PLANE_FACE_DIRECTIONS : CUBE_FACE_DIRECTIONS;
  return faces.flatMap((d) => {
    const tid = (node.faces as Record<string, { readonly textureId: string | null }>)[d]?.textureId;
    return tid ? [tid] : [];
  });
};

/** Collects textures referenced by retained LOD1 scene nodes, planes included. */
export const collectLodTextures = (
  doc: ProjectDocument,
  nodes: Readonly<Record<string, SceneNode>>,
): Record<string, TextureAsset> => {
  const textures: Record<string, TextureAsset> = {};
  for (const out of Object.values(nodes)) {
    for (const tid of nodeTextureIds(out)) {
      if (doc.textures[tid]) textures[tid] = doc.textures[tid]!;
    }
  }
  return textures;
};

/** Filters animation clips to channels targeting retained LOD1 nodes. */
export const filterLodAnims = (
  doc: ProjectDocument,
  nodes: Readonly<Record<string, SceneNode>>,
): Record<string, ProjectDocument['animations'][string]> => {
  const animations: Record<string, ProjectDocument['animations'][string]> = {};
  for (const [cid, clip] of Object.entries(doc.animations)) {
    const channels: Record<string, (typeof clip.channels)[string]> = {};
    for (const [chid, ch] of Object.entries(clip.channels)) {
      if (nodes[ch.targetNodeId]) channels[chid] = ch;
    }
    if (Object.keys(channels).length > 0) animations[cid] = { ...clip, channels };
  }
  return animations;
};
