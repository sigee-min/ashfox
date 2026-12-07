import type { GltfAshfoxLodExtras } from '../contract';
import { compareText } from '@ashfox/internal-contracts';
import {
  CUBE_FACE_DIRECTIONS,
  PLANE_FACE_DIRECTIONS,
  cubeGeometryPivot,
  isExpressionVariantNode,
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
import type { GltfSceneCompileOptions } from '../graph';
import { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPlanePrimitiveData } from '../mesh/plane';
import { measureCustomPrimMetrics } from '../mesh/primMesh';
import type { Mat4 } from '../mesh/transform';
import { buildRestMaps, computeWorldMatrices } from '../scene';
import { subtractVec3 } from '../spatial';

export const SCALE = 1 / 16;
export const [LOD1_TRIS, LOD2_MAX_TRIS] = [0.55, 60];
const SMALL_VOL = 0.015;

interface ModelPartSize {
  readonly id: string;
  readonly kind: 'cube' | 'plane' | 'taper' | 'wedge' | 'cylinder';
  readonly volume: number;
  readonly triCount: number;
  /** Expression variant planes: always retained, their scale channels drive the face. */
  readonly pinned?: boolean;
  /** Collapsed to zero scale at rest, so a static (unskinned) proxy never shows it. */
  readonly restHidden?: boolean;
}
export interface ModelBoundsAnalysis {
  readonly totalPartVolume: number;
  readonly boundingBoxVolume: number;
  readonly sphere: GltfAshfoxLodExtras['sphere'];
  readonly bounds: { readonly min: Vec3; readonly max: Vec3 };
  readonly parts: ReadonlyMap<string, ModelPartSize>;
  readonly lod0TriCount: number;
}
export interface ModelLod2Mesh {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly colors: readonly number[];
  readonly indices: readonly number[];
  readonly partCount: number;
  readonly sphere: GltfAshfoxLodExtras['sphere'];
}
interface BoundsCtx {
  doc: ProjectDocument;
  kids: ReadonlyMap<string | null, readonly SceneNode[]>;
  worlds: ReadonlyMap<string, Mat4>;
  volumeScales: ReadonlyMap<string, number>;
  occ: CubeFaceOcclusion;
  parts: Map<string, ModelPartSize>;
  min: [number, number, number];
  max: [number, number, number];
  vol: number;
  tris: number;
}

/** Transforms one point by an affine world matrix. */
const transformPointMat4 = (m: Mat4, p: Vec3): Vec3 => [
  m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
  m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
  m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
];

/**
 * World matrices for visible nodes via the same rest maps and composition as
 * LOD0, plus each node's world volume scale. The volume scale is the product
 * of |rest scale| along the ancestor chain: exactly |det(world)| without the
 * float noise a rotated matrix carries, so equal parts keep equal volumes and
 * the selectCubes tie-break stays rotation independent.
 */
export const modelRestFrames = (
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
export const childrenOf = (doc: ProjectDocument, vis: ReadonlySet<string>) => {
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
  const lo = [0, 1, 2].map((i) => (b.from[i]! - p[i]! - node.inflate) * SCALE);
  const hi = [0, 1, 2].map((i) => (b.to[i]! - p[i]! + node.inflate) * SCALE);
  for (let m = 0; m < 8; m += 1) {
    const w = transformPointMat4(world, [
      m & 1 ? hi[0]! : lo[0]!,
      m & 2 ? hi[1]! : lo[1]!,
      m & 4 ? hi[2]! : lo[2]!,
    ]);
    for (let i = 0; i < 3; i += 1)
      [ctx.min[i], ctx.max[i]] = [Math.min(ctx.min[i]!, w[i]!), Math.max(ctx.max[i]!, w[i]!)];
  }
  const faces = CUBE_FACE_DIRECTIONS.filter(
    (d) => node.faces[d].enabled && !ctx.occ.get(node.id)?.has(d),
  ).length;
  const vol =
    ((hi[0]! - lo[0]!) * (hi[1]! - lo[1]!) * (hi[2]! - lo[2]!) * ctx.volumeScales.get(node.id)!) /
    SCALE ** 3;
  ctx.parts.set(node.id, { id: node.id, kind: 'cube', volume: vol, triCount: faces * 2 });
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
  for (const w of worldPts) {
    for (let i = 0; i < 3; i += 1) {
      [ctx.min[i], ctx.max[i]] = [Math.min(ctx.min[i]!, w[i]!), Math.max(ctx.max[i]!, w[i]!)];
    }
  }
  ctx.parts.set(node.id, { id: node.id, kind: node.kind, volume, triCount });
  ctx.vol += volume;
  ctx.tris += triCount;
};

/** Geometry-only compile options for LOD measurement and the untextured LOD2 proxy. */
export const lodGeometryOptions = (
  cubeFaceOcclusion?: CubeFaceOcclusion,
): GltfSceneCompileOptions => ({
  writer: new GltfBinaryWriter(),
  materialByTextureId: new Map(),
  singleSidedMaterialByTextureId: new Map(),
  unitScale: SCALE,
  ...(cubeFaceOcclusion ? { cubeFaceOcclusion } : {}),
});

/**
 * Planes are first-class LOD parts. Their importance is the volume of the cube
 * whose face has the plane's world area (area^1.5, source units), so faces,
 * tufts, wings and plane-only props compete with volumetric parts instead of
 * scoring zero.
 */
const measurePlaneNode = (ctx: BoundsCtx, node: PlaneNode, world: Mat4): void => {
  const prims = compileGltfPlanePrimitiveData(ctx.doc, node, lodGeometryOptions());
  const triCount = prims.reduce((sum, prim) => sum + prim.indices.length / 3, 0);
  const restHidden = (ctx.volumeScales.get(node.id) ?? 1) === 0;
  let area = 0;
  const front = prims[0];
  if (front && !restHidden) {
    const w = [0, 1, 2, 3].map((i) =>
      transformPointMat4(world, [
        front.positions[i * 3]!,
        front.positions[i * 3 + 1]!,
        front.positions[i * 3 + 2]!,
      ]),
    );
    for (const p of w)
      for (let i = 0; i < 3; i += 1)
        [ctx.min[i], ctx.max[i]] = [Math.min(ctx.min[i]!, p[i]!), Math.max(ctx.max[i]!, p[i]!)];
    const [u, v] = [subtractVec3(w[1]!, w[0]!), subtractVec3(w[3]!, w[0]!)];
    area =
      Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) /
      SCALE ** 2;
  }
  const volume = area ** 1.5;
  const pinned = isExpressionVariantNode(node);
  ctx.parts.set(node.id, { id: node.id, kind: 'plane', volume, triCount, pinned, restHidden });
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
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
    vol: 0,
    tris: 0,
  };
  for (const rid of document.scene.roots)
    if (document.scene.nodes[rid] && vis.has(rid)) walkBounds(ctx, document.scene.nodes[rid]!);
  const ok = Number.isFinite(ctx.min[0]);
  const [min, max]: [Vec3, Vec3] = ok
    ? [[...ctx.min], [...ctx.max]]
    : [
        [0, 0, 0],
        [0, 0, 0],
      ];
  const [dx, dy, dz] = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const sphere: [number, number, number, number] = [
    (min[0] + max[0]) * 0.5,
    (min[1] + max[1]) * 0.5,
    (min[2] + max[2]) * 0.5,
    Math.max(ok ? 0.1 : 0.5, Math.hypot(dx, dy, dz) * 0.5),
  ];
  return {
    totalPartVolume: ctx.vol,
    boundingBoxVolume: dx * dy * dz,
    sphere,
    bounds: { min, max },
    parts: ctx.parts,
    lod0TriCount: ctx.tris,
  };
};

/**
 * Selects retained LOD parts (volumetric and plane) up to a triangle budget. Pinned
 * expression planes are always kept. `staticPose` (the unskinned LOD2 proxy) drops
 * parts collapsed to zero scale at rest, such as inactive expression variants.
 */
export const selectCubes = (
  a: ModelBoundsAnalysis,
  maxTris = a.lod0TriCount * LOD1_TRIS,
  staticPose = false,
): ReadonlySet<string> => {
  const parts = [...a.parts.values()].filter((p) => !(staticPose && p.restHidden));
  const pinned = parts.filter((p) => p.pinned);
  const free = parts.filter((p) => !p.pinned);
  const kept = free.filter((p) => p.volume >= a.totalPartVolume * SMALL_VOL);
  const work = kept.length > 0 ? kept : free;
  const retained = new Set(pinned.map((p) => p.id));
  let tris = [...pinned, ...work].reduce((s, p) => s + p.triCount, 0);
  if (tris <= maxTris || work.length <= 2) {
    for (const p of work) retained.add(p.id);
    return retained;
  }
  const sorted = [...work].sort((x, y) => x.volume - y.volume || compareText(x.id, y.id));
  let head = 0;
  while (tris > maxTris && sorted.length - head > 2) tris -= sorted[head++]!.triCount;
  for (let i = head; i < sorted.length; i += 1) retained.add(sorted[i]!.id);
  return retained;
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
