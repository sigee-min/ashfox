import { compareText } from '@ashfox/internal-contracts';
import {
  CUBE_FACE_DIRECTIONS,
  buildPrimitivePolygons,
  sealCanonicalBoneFrame,
  type BoneNode,
  type CubeFaceDirection,
  type CubeNode,
  type CylinderNode,
  type PlaneNode,
  type ProjectDocument,
  type SceneNode,
  type TaperNode,
  type WedgeNode,
} from '../../../../model';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import { contributesToHitZone } from '../../../../model/collider';
import type { CanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import { compileGltfCubePrimitiveData } from '../mesh/cube';
import { compileGltfPlanePrimitiveData } from '../mesh/plane';
import type { GltfPrimitiveData } from '../contract';
import type { GltfSceneCompileOptions } from '../scene';
import type { LinearRgb } from '../../../../textures/colorSpace';
import { resolveLod2FaceColor } from './lodMat';
import {
  LOD1_TRIS,
  LOD2_MAX_TRIS,
  childrenOf,
  collectLodTextures,
  computeModelBoundsAndPartSizes,
  filterLodAnims,
  lodGeometryOptions,
  modelRestFrames,
  selectCubes,
  type ModelBoundsAnalysis,
  type ModelLod2Mesh,
} from './modelLodShell';
import { compileGltfCustomPrimitiveData } from '../mesh/primMesh';
import type { Mat4 } from '../../../../math/affine';
import { transformPrimitiveByWorldMat4 } from '../mesh/transform';
import { isIdentityRotation, isIdentityScale } from '../../../../math/vec3';

const BONE_DROP = 0.55;

interface Lod2Ctx {
  doc: ProjectDocument;
  kids: ReadonlyMap<string | null, readonly SceneNode[]>;
  worlds: ReadonlyMap<string, Mat4>;
  kept: ReadonlySet<string>;
  opts: GltfSceneCompileOptions;
  rasters: Map<string, CanonicalTextureRaster | null>;
  colorsCache: Map<string, LinearRgb>;
  positions: number[];
  normals: number[];
  colors: number[];
  indices: number[];
  partCount: number;
}

type LodPartNode = CubeNode | TaperNode | WedgeNode | CylinderNode | PlaneNode;

const isLodPart = (node: SceneNode): node is LodPartNode =>
  node.kind === 'cube' ||
  node.kind === 'taper' ||
  node.kind === 'wedge' ||
  node.kind === 'cylinder' ||
  node.kind === 'plane';

const boneDepth = (id: string, nodes: Readonly<Record<string, SceneNode>>) => {
  let d = 0;
  for (let c = nodes[id]; c && c.parentId !== null; c = nodes[c.parentId]) d += 1;
  return d;
};

const isLeafBone = (
  b: BoneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  kids: ReadonlyMap<string, number>,
) =>
  Boolean(
    b.parentId &&
    nodes[b.parentId]?.kind === 'bone' &&
    (kids.get(b.id) ?? 0) === 0 &&
    isIdentityRotation(b.transform.rotation) &&
    isIdentityScale(b.transform.scale),
  );

const collectProtectedBones = (document: ProjectDocument): Set<string> => {
  const protectedBones = new Set<string>();
  const channels = Object.values(document.animations).flatMap((a) => Object.values(a.channels));
  for (const ch of channels) {
    let currId: string | null = ch.targetNodeId;
    while (currId !== null && !protectedBones.has(currId)) {
      protectedBones.add(currId);
      currId = document.scene.nodes[currId]?.parentId ?? null;
    }
  }
  return protectedBones;
};

const pickFlatBones = (
  nodes: Readonly<Record<string, SceneNode>>,
  vis: ReadonlySet<string>,
  kept: ReadonlySet<string>,
  a: ModelBoundsAnalysis,
  protectedBones: ReadonlySet<string>,
) => {
  const bones = Object.values(nodes).filter(
    (n): n is BoneNode => n.kind === 'bone' && vis.has(n.id),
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

const remapNode = (
  node: SceneNode,
  kept: ReadonlySet<string>,
  flat: ReadonlyMap<string, string>,
): SceneNode | null => {
  if (isLodPart(node) && !kept.has(node.id)) return null;
  if (node.kind === 'bone') {
    if (flat.has(node.id)) return null;
    const t = node.transform;
    const copy: BoneNode = {
      ...node,
      transform: {
        position: [...t.position],
        rotation: [...t.rotation],
        scale: [...t.scale],
        pivot: [...t.pivot],
      },
    };
    sealCanonicalBoneFrame(copy);
    return copy;
  }
  // A flattened bone is a pure translation (isLeafBone), and child translations are
  // origin - parentOrigin with absolute origins, so composing the rest matrices
  // (grandparent * bone * child) leaves the child's position unchanged: only re-parent.
  const fp = node.parentId ? flat.get(node.parentId) : undefined;
  return fp ? { ...node, parentId: fp } : node;
};

/** Reserve the surfaces addressed by paint tracks before spending the remaining triangle budget. */
const texturedParts = (document: ProjectDocument, analysis: ModelBoundsAnalysis) => {
  const owners = new Set<string>();
  const joints = new Set<string>();
  for (const node of Object.values(document.scene.nodes)) {
    if (node.kind !== 'locator' || !node.patch) continue;
    if (node.parentId) joints.add(node.parentId);
    // Patch slots append the stamp ID and, for a second layer, its namespace to the part ID.
    const { slot, second } = node.patch;
    owners.add(
      slot
        .split('/')
        .slice(0, second ? -2 : -1)
        .join('/'),
    );
  }
  if (!owners.size) return selectCubes(analysis);
  const parts = new Map(analysis.parts);
  // Decorative relief on a painted joint must not raise the small-part cutoff for the rest
  // of the model. It still competes for triangles at its actual size.
  let totalPartVolume = analysis.totalPartVolume;
  for (const { id, volume } of parts.values()) {
    const node = document.scene.nodes[id]!;
    if (node.parentId && joints.has(node.parentId) && !contributesToHitZone(node))
      totalPartVolume -= volume;
  }
  let budget = analysis.lod0TriCount * LOD1_TRIS;
  for (const id of owners) {
    budget -= parts.get(id)?.triCount ?? 0;
    parts.delete(id);
  }
  return new Set([...owners, ...selectCubes({ ...analysis, parts, totalPartVolume }, budget)]);
};

/** Produces a simplified LOD1 ProjectDocument by pruning small parts and flattening leaf bones. */
export const buildModelLod1Document = (document: ProjectDocument): ProjectDocument => {
  const vis = effectivelyVisibleSceneNodeIds(document);
  const analysis = computeModelBoundsAndPartSizes(document);
  const kept = texturedParts(document, analysis);
  const protectedBones = collectProtectedBones(document);
  const flat = pickFlatBones(document.scene.nodes, vis, kept, analysis, protectedBones);
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes)) {
    const out = vis.has(node.id) ? remapNode(node, kept, flat) : null;
    if (out) nodes[node.id] = out;
  }
  return {
    ...document,
    scene: { roots: document.scene.roots.filter((id) => Boolean(nodes[id])), nodes },
    textures: collectLodTextures(document, nodes),
    animations: filterLodAnims(document, nodes),
  };
};

const faceColor = (
  ctx: Lod2Ctx,
  tid: string | null,
  uv?: readonly [number, number, number, number],
) => resolveLod2FaceColor(ctx.doc, ctx.rasters, ctx.colorsCache, tid, uv);

const lod2PartPrims = (
  ctx: Lod2Ctx,
  node: LodPartNode,
): { prims: GltfPrimitiveData[]; rgbs: LinearRgb[] } => {
  if (node.kind === 'plane') {
    const prims = compileGltfPlanePrimitiveData(ctx.doc, node, ctx.opts);
    const faces = (['front', 'back'] as const).filter(
      (d) => d === 'front' || node.sidedness === 'double',
    );
    const enabled = faces.filter((d) => node.faces[d].enabled);
    const rgbs = enabled.map((d) => {
      const face = node.faces[d];
      return faceColor(ctx, face.textureId, face.uv);
    });
    return { prims, rgbs };
  }
  const prims =
    node.kind === 'cube'
      ? compileGltfCubePrimitiveData(ctx.doc, node, ctx.opts)
      : compileGltfCustomPrimitiveData(ctx.doc, node, ctx.opts);
  const dirs: readonly CubeFaceDirection[] =
    node.kind === 'cube'
      ? CUBE_FACE_DIRECTIONS.filter(
          (d) => node.faces[d].enabled && !ctx.opts.cubeFaceOcclusion?.get(node.id)?.has(d),
        )
      : buildPrimitivePolygons(node)
          .filter((p) => node.faces[p.direction].enabled && p.vertices.length >= 3)
          .map((p) => p.direction);
  const rgbs = dirs.map((d) => faceColor(ctx, node.faces[d].textureId, node.faces[d].uv));
  return { prims, rgbs };
};

const appendLod2Prims = (ctx: Lod2Ctx, node: LodPartNode, world: Mat4): void => {
  const { prims, rgbs } = lod2PartPrims(ctx, node);
  for (let pIdx = 0; pIdx < prims.length; pIdx += 1) {
    const prim = transformPrimitiveByWorldMat4(prims[pIdx]!, world, null);
    const rgb = rgbs[pIdx]!;
    const base = ctx.positions.length / 3;
    for (let i = 0; i < prim.positions.length; i += 3) {
      ctx.positions.push(prim.positions[i]!, prim.positions[i + 1]!, prim.positions[i + 2]!);
      ctx.normals.push(prim.normals[i]!, prim.normals[i + 1]!, prim.normals[i + 2]!);
      ctx.colors.push(rgb[0]!, rgb[1]!, rgb[2]!);
    }
    for (let i = 0; i < prim.indices.length; i += 1) ctx.indices.push(base + prim.indices[i]!);
  }
};

const walkLod2 = (ctx: Lod2Ctx, node: SceneNode): void => {
  if (isLodPart(node) && ctx.kept.has(node.id)) {
    appendLod2Prims(ctx, node, ctx.worlds.get(node.id)!);
    ctx.partCount += 1;
  }
  for (const ch of ctx.kids.get(node.id) ?? []) walkLod2(ctx, ch);
};

const retainedPartsDocument = (
  document: ProjectDocument,
  kept: ReadonlySet<string>,
): ProjectDocument => {
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes))
    if (!isLodPart(node) || kept.has(node.id)) nodes[node.id] = node;
  return { ...document, scene: { ...document.scene, nodes } };
};

/** Builds a baked vertex-colored LOD2 silhouette mesh for a ProjectDocument. */
export const buildModelLod2Mesh = (document: ProjectDocument): ModelLod2Mesh => {
  const vis = effectivelyVisibleSceneNodeIds(document);
  const a = computeModelBoundsAndPartSizes(document);
  const kept = selectCubes(a, Math.min(a.lod0TriCount * LOD1_TRIS, LOD2_MAX_TRIS), true);
  // Occlusion runs on the retained part set: a face hidden only by a pruned part stays.
  const opts = lodGeometryOptions(
    compileOpaqueCubeFaceOcclusion(retainedPartsDocument(document, kept)),
  );
  const ctx: Lod2Ctx = {
    doc: document,
    kids: childrenOf(document, vis),
    worlds: modelRestFrames(document, vis).worlds,
    kept,
    opts,
    rasters: new Map(),
    colorsCache: new Map(),
    positions: [],
    normals: [],
    colors: [],
    indices: [],
    partCount: 0,
  };
  for (const rid of document.scene.roots)
    if (document.scene.nodes[rid] && vis.has(rid)) walkLod2(ctx, document.scene.nodes[rid]!);
  return {
    positions: ctx.positions,
    normals: ctx.normals,
    colors: ctx.colors,
    indices: ctx.indices,
    partCount: ctx.partCount,
    sphere: a.sphere,
  };
};
