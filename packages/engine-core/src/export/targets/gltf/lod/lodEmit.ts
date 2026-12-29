import { MODEL_LOD, type ModelBudget } from '../../../../model/compiled';
import { structureFaceSampler } from '../../../../compiler/structure/mesh/lighting';
import {
  collectLodStats,
  lod1TriangleTarget,
  structurePerformanceBudget,
} from '../../../../audit/model/performance';
import { countMultiQuadSavings } from '../../../../compiler/structure/mesh/atlasDemote';
import type {
  StructureBakedBatch,
  StructureProduct,
} from '../../../../compiler/structure/contract';
import type { StructureBatchLight } from '../../../../compiler/structure/mesh/lightBake';
import type { ProjectDocument } from '../../../../model';
import type { TextureAsset } from '../../../../model/texture';
import type {
  BoundGltf,
  CompiledGltf,
  GltfDocument,
  GltfMaterial,
  GltfNode,
  GltfSkin,
} from '../contract';
import { compileGltfPrimitive, compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
import { buildSkinForMesh } from '../mesh/rigid';
import {
  normalizePositionsWithBounds,
  computePositionsBounds,
  GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { compileGltfScene } from '../scene';
import { dedupGltfMaterial } from '../structure/structureMat';
import { emitLod1PropNodes } from '../structure/propNode';
import {
  collapseStructureBatches,
  type BakedStaticPropPrimitive,
} from '../structure/structureAtlas';
import {
  buildLod1BaseMatMap,
  resolveLodFoliageMaterial,
  resolveLodMaterial as resolveMat,
} from './lodMat';
import { computeModelBoundsAndPartSizes, type ModelBoundsAnalysis } from './modelLodShell';
import { buildModelLod1Document, buildModelLod2Mesh } from './modelLod';

const DEFAULT_STRUCTURE_LOD_DISTANCES: readonly [number, number, number] = [0, 28, 75];
const DEFAULT_MODEL_LOD_DISTANCES: readonly [number, number, number] = [0, 18, 45];
const DEFAULT_LOD_HYSTERESIS = 0.15;

interface AshfoxLodMetadata {
  readonly distances: readonly number[];
  readonly sphere: readonly [number, number, number, number];
  readonly hysteresis: number;
}

interface CompiledGltfWithLod {
  readonly document: GltfDocument;
  readonly binary: Uint8Array;
}

interface AttachLodOptions {
  readonly customBounds?: ReadonlyMap<string, PositionBounds>;
  readonly bakedLod1Prims?: readonly BakedStaticPropPrimitive[];
  readonly propTextures?: Readonly<Record<string, TextureAsset>>;
  readonly deferVertexCache?: boolean;
}

interface QMesh {
  meshIdx: number;
  bounds: PositionBounds;
}

type LodEmitState = {
  writer: GltfBinaryWriter;
  nodes: GltfNode[];
  meshes: NonNullable<GltfDocument['meshes']>;
  images: NonNullable<GltfDocument['images']>;
  samplers: NonNullable<GltfDocument['samplers']>;
  textures: NonNullable<GltfDocument['textures']>;
  materials: GltfMaterial[];
  skins: GltfSkin[];
  usesTextureTransform: boolean;
  usesGpuInstancing: boolean;
  bakedLod1Prims: readonly BakedStaticPropPrimitive[];
  propTextures: Readonly<Record<string, TextureAsset>>;
};

interface StructureLodState extends LodEmitState {
  readonly baseTextures: ReadonlyMap<string, TextureAsset>;
  readonly additionalTextures: Map<number, TextureAsset>;
}

const initLodState = (c: CompiledGltf, opts: AttachLodOptions): LodEmitState => {
  const d = c.document;
  return {
    writer: GltfBinaryWriter.fromCompiled(c, { deferVertexCache: opts.deferVertexCache }),
    nodes: d.nodes.map((n) => ({ ...n })),
    meshes: [...(d.meshes ?? [])],
    images: [...(d.images ?? [])],
    samplers: [...(d.samplers ?? [])],
    textures: [...(d.textures ?? [])],
    materials: [...(d.materials ?? [])],
    skins: [...(d.skins ?? [])],
    usesTextureTransform: d.extensionsUsed?.includes('KHR_texture_transform') ?? false,
    usesGpuInstancing: d.extensionsUsed?.includes('EXT_mesh_gpu_instancing') ?? false,
    bakedLod1Prims: opts.bakedLod1Prims ?? [],
    propTextures: opts.propTextures ?? {},
  };
};

/** Build canonical Ashfox LOD metadata attached to the root node extras. */
const buildLodDocumentMetadata = (
  distances: readonly [number, number, number],
  sphere: readonly [number, number, number, number],
): AshfoxLodMetadata => ({
  distances: [...distances],
  sphere: [...sphere],
  hysteresis: DEFAULT_LOD_HYSTERESIS,
});

const lodTransformProps = (b: PositionBounds) => ({
  translation: [...b.center] as [number, number, number],
  scale: [...b.halfExtent] as [number, number, number],
});

const finalizeLodGltf = (
  c: CompiledGltf,
  st: LodEmitState,
  rootNodes: number[],
): CompiledGltfWithLod => {
  const assembled = st.writer.assembleDocument({
    name: c.document.scenes[0]?.name ?? '',
    version: c.document.asset.version,
    generator: c.document.asset.generator,
    copyright: c.document.asset.copyright,
    rootNodes,
    nodes: st.nodes,
    meshes: st.meshes,
    skins: st.skins,
    images: st.images,
    samplers: st.samplers,
    textures: st.textures,
    materials: st.materials,
    animations: c.document.animations,
    usesTextureTransform: st.usesTextureTransform,
    requireTextureTransform: c.document.extensionsRequired?.includes('KHR_texture_transform'),
    usesGpuInstancing: st.usesGpuInstancing,
    extras: c.document.extras,
  });
  if (c.document.scenes[0]?.name === undefined) delete assembled.document.scenes[0]!.name;
  return assembled;
};

const buildColorLodMesh = (
  st: LodEmitState,
  name: string,
  matName: string,
  p: readonly number[],
  n: readonly number[],
  idx: readonly number[],
  col?: readonly number[],
  lightBake?: readonly number[],
  joints?: readonly number[],
): QMesh | undefined => {
  if (idx.length === 0 || p.length === 0) return undefined;
  const mid = dedupGltfMaterial(st.materials, buildLod1BaseMatMap(st.materials), {
    name: matName,
    pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.88 },
  });
  const bounds = computePositionsBounds([p]);
  const prim = compileGltfPrimitive(
    st.writer,
    normalizePositionsWithBounds(p, bounds),
    n,
    undefined,
    joints,
    mid,
    idx,
    optionalLinearVertexColors(col, 3),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    lightBake,
  );
  return { meshIdx: st.meshes.push({ name, primitives: [prim] }) - 1, bounds };
};

const resolveLod1Texture = (
  product: StructureProduct,
  st: StructureLodState,
  collapsedTex: Readonly<Record<string, TextureAsset>>,
  texId: string,
): TextureAsset | undefined => {
  const t = collapsedTex[texId];
  if (!t) return undefined;
  if (!st.textures.some((existing) => existing.name === t.name)) return t;
  if (st.baseTextures.get(t.name)?.source.contentHash === t.source.contentHash) return t;
  if (t.id !== t.name) return { ...t, name: t.id };
  const prefix = `${product.id}_lod1_`;
  return { ...t, id: prefix + t.id, name: prefix + t.name };
};

const recordLodTexture = (
  st: StructureLodState,
  initialCount: number,
  texture: TextureAsset | undefined,
  material: number | undefined,
): void => {
  if (!texture || material === undefined) return;
  // A pane shows no map of its texture.
  const index = st.materials[material]!.pbrMetallicRoughness.baseColorTexture?.index;
  if (index !== undefined && index >= initialCount) st.additionalTextures.set(index, texture);
};

const hasNormalTex = (st: LodEmitState) => (matIdx: number | undefined) =>
  matIdx !== undefined && st.materials[matIdx]?.normalTexture !== undefined;

const resolveAndRecordFoliage = (
  st: StructureLodState,
  texture: TextureAsset | undefined,
  mats: Map<string, number>,
): number | undefined => {
  const initialCount = st.textures.length;
  const material = resolveLodFoliageMaterial(st, texture, mats);
  recordLodTexture(st, initialCount, texture, material);
  return material;
};

const isActiveBatch = (b: StructureProduct['bakedMesh']['batches'][number], foliage: boolean) =>
  Boolean(b.isFoliage) === foliage && b.indices.length > 0 && b.positions.length > 0;

const buildStructLod1Foliage = (
  product: StructureProduct,
  st: StructureLodState,
  batches: readonly StructureProduct['bakedMesh']['batches'][number][],
  textures: Readonly<Record<string, TextureAsset>>,
): QMesh | undefined => {
  const leafBatches = batches.filter((b) => isActiveBatch(b, true));
  if (leafBatches.length === 0) return undefined;
  const mats = buildLod1BaseMatMap(st.materials);
  const bounds = computePositionsBounds(leafBatches.map((b) => b.positions));
  const prims = leafBatches.map((b) =>
    compileQuantizedGltfPrimitive(
      st.writer,
      b.positions,
      b.normals,
      b.uvs,
      b.indices,
      bounds,
      () =>
        resolveAndRecordFoliage(st, resolveLod1Texture(product, st, textures, b.textureId), mats),
      optionalLinearVertexColors(b.colors, 3),
      hasNormalTex(st),
      b.uv1,
    ),
  );
  return {
    meshIdx:
      st.meshes.push({
        name: `${product.id}_lod1_leaves`,
        primitives: prims,
        extras: { ashfoxRole: 'leaf_block', ashfoxCastShadow: true },
      }) - 1,
    bounds,
  };
};

const pushOrFill = (
  dst: number[],
  src: ArrayLike<number> | undefined,
  fillCount: number,
  fillVal: number,
): void => {
  if (src) for (let i = 0; i < src.length; i += 1) dst.push(src[i]!);
  else for (let i = 0; i < fillCount; i += 1) dst.push(fillVal);
};

const buildStructLod2Combined = (
  product: StructureProduct,
  st: StructureLodState,
  sampleLight: StructureBatchLight,
  b2: StructureProduct['bakedMesh']['batches'][number] | undefined,
  leafBatch: StructureProduct['bakedMesh']['batches'][number],
  textures: Readonly<Record<string, TextureAsset>>,
): QMesh => {
  const mats = buildLod1BaseMatMap(st.materials);
  const texture = resolveLod1Texture(product, st, textures, leafBatch.textureId);
  const leafVerts = leafBatch.positions.length / 3;
  const leafColors = optionalLinearVertexColors(leafBatch.colors, 3);
  const positions = [...leafBatch.positions];
  const normals = [...leafBatch.normals];
  const uvs = [...leafBatch.uvs];
  const uv1 = [...(leafBatch.uv1 ?? new Array<number>(leafVerts * 2).fill(0))];
  const colors = leafColors
    ? Array.from(leafColors.values)
    : new Array<number>(leafVerts * 3).fill(1);
  const lightBake = b2 ? new Array<number>(leafVerts * 4).fill(0) : undefined;
  const indices = [...leafBatch.indices];
  if (b2 && b2.indices.length > 0 && b2.positions.length > 0) {
    const [su, sv] = texture ? [1 - 64 / texture.width, 1 - 64 / texture.height] : [0.75, 0.75];
    const verts = b2.positions.length / 3;
    pushOrFill(positions, b2.positions, 0, 0);
    pushOrFill(normals, b2.normals, 0, 0);
    for (let i = 0; i < verts; i += 1) {
      uvs.push(su, sv);
      uv1.push(0, 0);
    }
    pushOrFill(colors, optionalLinearVertexColors(b2.colors, 3)?.values, verts * 3, 1);
    if (lightBake) pushOrFill(lightBake, sampleLight(b2), verts * 4, 0);
    for (let i = 0; i < b2.indices.length; i += 1) indices.push(b2.indices[i]! + leafVerts);
  }
  const bounds = computePositionsBounds([positions]);
  const prim = compileQuantizedGltfPrimitive(
    st.writer,
    positions,
    normals,
    uvs,
    indices,
    bounds,
    () => resolveAndRecordFoliage(st, texture, mats),
    optionalLinearVertexColors(colors, 3),
    hasNormalTex(st),
    uv1,
    undefined,
    undefined,
    lightBake,
  );
  return {
    meshIdx:
      st.meshes.push({
        name: `${product.id}_lod2`,
        primitives: [prim],
        extras: { ashfoxRole: 'leaf_block', ashfoxCastShadow: false },
      }) - 1,
    bounds,
  };
};

// Packing a repeating tile into an atlas splits each run at tile boundaries.
// Preserve native repeats when the actual packed index streams exceed the budget.
function packLod1(
  st: StructureLodState,
  batches: readonly StructureBakedBatch[],
  textures: Readonly<Record<string, TextureAsset>>,
  prefix: string,
  target: number,
) {
  const pack = (sources: readonly StructureBakedBatch[]) =>
    collapseStructureBatches(sources, textures, st.bakedLod1Prims, prefix, new Set(['opaque']));
  const packed = pack(batches);
  const cost = packed.batches.reduce((sum, b) => sum + b.indices.length / 3, 0);
  if (cost <= target) return packed;
  const repeats = batches.filter((b) => b.layer === 'opaque' && countMultiQuadSavings(b.uvs) > 0);
  if (!repeats.length) return packed;
  const standalone = collapseStructureBatches(repeats, textures, [], prefix, new Set());
  const rest = pack(batches.filter((b) => !repeats.includes(b)));
  return { ...rest, batches: [...rest.batches, ...standalone.batches] };
}

const buildStructLod1 = (
  product: StructureProduct,
  st: StructureLodState,
  sampleLight: StructureBatchLight,
  target: number,
): QMesh | undefined => {
  const lod1 = product.lodLevels?.lod1;
  const rawActive = lod1?.batches.filter((b) => isActiveBatch(b, false)) ?? [];
  if (!lod1 || (rawActive.length === 0 && st.bakedLod1Prims.length === 0)) return undefined;
  const collapsed = packLod1(
    st,
    rawActive,
    { ...st.propTextures, ...lod1.textures },
    `${product.id}_lod1_atlas`,
    target,
  );
  const mats = buildLod1BaseMatMap(st.materials);
  const bounds = computePositionsBounds(collapsed.batches.map((b) => b.positions));
  const sampleFaces = structureFaceSampler(product);
  const prims = collapsed.batches.map((b) => {
    const tiles = collapsed.textures[b.textureId]?.surfaceTiles;
    const faces = tiles?.length ? sampleFaces(b) : undefined;
    return compileQuantizedGltfPrimitive(
      st.writer,
      b.positions,
      b.normals,
      b.uvs.length ? b.uvs : undefined,
      b.indices,
      bounds,
      (uvTx) => {
        const texture = resolveLod1Texture(product, st, collapsed.textures, b.textureId);
        const initialCount = st.textures.length;
        const material = resolveMat(st, texture, b.layer, mats, uvTx, collapsed.preEncoded);
        recordLodTexture(st, initialCount, texture, material);
        return material;
      },
      optionalLinearVertexColors(b.colors, 3),
      hasNormalTex(st),
      undefined,
      faces?.access,
      faces?.exposure,
      sampleLight(b),
      collapsed.textures[b.textureId]?.pbr?.pomDepthM && b.pomBounds.length
        ? b.pomBounds
        : undefined,
      faces?.faceEdge,
      faces?.faceSt,
    );
  });
  return {
    meshIdx:
      st.meshes.push({
        name: `${product.id}_lod1`,
        primitives: prims,
        extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
      }) - 1,
    bounds,
  };
};

const assembleStructureHierarchy = (
  compiled: CompiledGltf,
  st: LodEmitState,
  product: StructureProduct,
  l1Kids: number[],
  l2Mesh: QMesh | undefined,
  l2Role: 'structure_shell' | 'leaf_block',
  meta: AshfoxLodMetadata,
): CompiledGltfWithLod => {
  const l0Children = [...(st.nodes[0]!.children ?? [])];
  const l0Idx =
    st.nodes.push({
      name: `${product.id}_LOD0`,
      ...(l0Children.length ? { children: l0Children } : {}),
      extras: { ashfoxTier: 0, ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
    }) - 1;
  const l1Idx =
    st.nodes.push({
      name: `${product.id}_LOD1`,
      ...(l1Kids.length ? { children: l1Kids } : {}),
      extras: { ashfoxTier: 1, ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
    }) - 1;
  const l2Idx =
    st.nodes.push({
      name: `${product.id}_LOD2`,
      ...(l2Mesh ? { mesh: l2Mesh.meshIdx, ...lodTransformProps(l2Mesh.bounds) } : {}),
      extras: { ashfoxTier: 2, ashfoxRole: l2Role, ashfoxCastShadow: false },
    }) - 1;
  st.nodes[0] = {
    ...st.nodes[0]!,
    children: [l0Idx, l1Idx, l2Idx],
    extras: { ...(st.nodes[0]!.extras ?? {}), ashfoxLod: meta },
  };
  return finalizeLodGltf(compiled, st, compiled.document.scenes[0]!.nodes);
};

/** Attach `[LOD0, LOD1, LOD2]` directly as children of root `nodes[0]` with `ashfoxLod` extras. */
export const attachStructureLods = (
  compiled: CompiledGltf,
  product: StructureProduct,
  options: AttachLodOptions & { readonly sampleLight: StructureBatchLight },
): CompiledGltfWithLod & { readonly additionalTextures: ReadonlyMap<number, TextureAsset> } => {
  const additionalTextures = new Map<number, TextureAsset>();
  const lods = product.lodLevels!;
  const baseTextures = new Map(
    Object.values(product.bakedMesh.textures).map((texture) => [texture.name, texture] as const),
  );
  const st = Object.assign(initLodState(compiled, options), { additionalTextures, baseTextures });
  const { sampleLight } = options;
  const propRes = emitLod1PropNodes(st.nodes, st.meshes, st.writer, product, options.customBounds);
  if (propRes.usesGpuInstancing) st.usesGpuInstancing = true;
  const l1Kids = [...propRes.props];
  const l1Leaves = buildStructLod1Foliage(product, st, lods.lod1.batches, lods.lod1.textures);
  if (l1Leaves) {
    l1Kids.unshift(
      st.nodes.push({
        name: `${product.id}_lod1_leaves`,
        mesh: l1Leaves.meshIdx,
        ...lodTransformProps(l1Leaves.bounds),
        extras: { ashfoxRole: 'leaf_block', ashfoxCastShadow: true },
      }) - 1,
    );
  }
  const base = collectLodStats(compiled.document).triangles[0]!;
  const fixed = collectLodStats({
    nodes: st.nodes,
    meshes: st.meshes,
    accessors: st.writer.state.accessors,
    scenes: [{ nodes: l1Kids }],
  }).triangles[0]!;
  const target = lod1TriangleTarget(base, structurePerformanceBudget(product.grid.auditProfile));
  const l1Voxel = buildStructLod1(product, st, sampleLight, target - fixed);
  if (l1Voxel) {
    l1Kids.unshift(
      st.nodes.push({
        name: `${product.id}_lod1_voxels`,
        mesh: l1Voxel.meshIdx,
        ...lodTransformProps(l1Voxel.bounds),
        extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
      }) - 1,
    );
  }
  const b2 = lods.lod2.batches.find((b) => isActiveBatch(b, false));
  const l2LeafBatch = lods.lod2.batches.find((b) => isActiveBatch(b, true));
  const l2Mesh = l2LeafBatch
    ? buildStructLod2Combined(product, st, sampleLight, b2, l2LeafBatch, lods.lod2.textures)
    : b2
      ? buildColorLodMesh(
          st,
          `${product.id}_lod2`,
          `${product.id}_lod2_horizon`,
          b2.positions,
          b2.normals,
          b2.indices,
          b2.colors,
          sampleLight(b2),
        )
      : undefined;
  const l2Role: 'structure_shell' | 'leaf_block' = l2LeafBatch ? 'leaf_block' : 'structure_shell';
  if (l2Mesh && !l2LeafBatch) {
    st.meshes[l2Mesh.meshIdx]!.extras = { ashfoxRole: 'structure_shell', ashfoxCastShadow: false };
  }
  const [w, h, d] = product.grid.size;
  const meta = buildLodDocumentMetadata(DEFAULT_STRUCTURE_LOD_DISTANCES, [
    0,
    h * 0.5,
    0,
    Math.hypot(w, h, d) * 0.5,
  ]);
  return {
    ...assembleStructureHierarchy(compiled, st, product, l1Kids, l2Mesh, l2Role, meta),
    additionalTextures,
  };
};

const appendLod1Model = (
  doc: ProjectDocument,
  st: LodEmitState,
  baseById: ReadonlyMap<string, number>,
  lod: typeof MODEL_LOD,
  analysis: ModelBoundsAnalysis,
  atlasMeta: NonNullable<BoundGltf['atlasMeta']>,
): GltfNode[] => {
  const normalMaterialIndices = new Set<number>();
  st.materials.forEach((m, idx) => {
    if (m.normalTexture !== undefined) normalMaterialIndices.add(idx);
  });
  const l1 = compileGltfScene(buildModelLod1Document(doc, lod, analysis), {
    writer: st.writer,
    materialByTextureId: atlasMeta.materialByTextureId,
    singleSidedMaterialByTextureId: atlasMeta.singleSidedMaterialByTextureId,
    normalMaterialIndices,
    uvRectByTextureId: atlasMeta.uvRectByTextureId,
    unitScale: 1 / 16,
  });
  const [mOff, sOff] = [st.meshes.length, st.skins.length];
  st.meshes.push(...l1.meshes);
  const mapJoint = (j: number) => baseById.get(l1.nodes[j]?.extras?.ashfoxId ?? '') ?? j;
  for (const s of l1.skins) {
    const c: GltfSkin = { ...s, joints: s.joints.map(mapJoint) };
    if (c.skeleton !== undefined) c.skeleton = mapJoint(c.skeleton);
    st.skins.push(c);
  }
  return l1.nodes
    .filter((n) => n.mesh !== undefined)
    .map((n) => ({
      ...n,
      mesh: n.mesh! + mOff,
      ...(n.skin !== undefined ? { skin: n.skin + sOff } : {}),
    }));
};

/** Attach LOD0, LOD1, and LOD2 nodes directly in scene roots with canonical `ashfoxTier`/`ashfoxLod` extras. */
export const attachModelLods = (
  compiled: BoundGltf,
  sourceDocument: ProjectDocument,
  options: AttachLodOptions & {
    readonly budget?: ModelBudget;
  } = {},
): CompiledGltfWithLod => {
  const lod = options.budget ?? MODEL_LOD;
  const analysis = computeModelBoundsAndPartSizes(sourceDocument);
  const l2 = sourceDocument.states ? undefined : buildModelLod2Mesh(sourceDocument, lod, analysis);
  // More isolated islands than the budget can represent. Keep the original geometry.
  if (!sourceDocument.states && !l2) {
    if (options.budget && 'enforceLods' in options.budget)
      throw new Error(
        `${options.budget.kind} cannot represent all groups within ${lod.maxLod2Triangles} LOD2 triangles.`,
      );
    return compiled;
  }
  const st = initLodState(compiled, options);
  const baseById = new Map<string, number>();
  st.nodes.forEach((n, i) => n.extras?.ashfoxId && baseById.set(n.extras.ashfoxId, i));
  const l1Meshes = appendLod1Model(
    sourceDocument,
    st,
    baseById,
    lod,
    analysis,
    compiled.atlasMeta!,
  );
  const l1Idx =
    l1Meshes.length <= 1
      ? st.nodes.push({ ...(l1Meshes[0] ?? {}), name: `${sourceDocument.id}_LOD1` }) - 1
      : st.nodes.push({
          name: `${sourceDocument.id}_LOD1`,
          children: l1Meshes.map((m) => st.nodes.push({ ...m }) - 1),
        }) - 1;
  st.nodes[l1Idx]!.extras = {
    ...(st.nodes[l1Idx]!.extras ?? {}),
    ashfoxTier: 1,
  };
  // Rigid poses share LOD1 meshes and joint indices at distance. A static proxy would reset the pose.
  const l2Res = !l2
    ? undefined
    : buildColorLodMesh(
        st,
        `${sourceDocument.id}_lod2`,
        `${sourceDocument.id}_lod2_proxy`,
        l2.positions,
        l2.normals,
        l2.indices,
        l2.colors,
        undefined,
        l2.skin?.joints,
      );
  const farSkin =
    l2Res && l2?.skin
      ? st.skins.push(
          buildSkinForMesh(
            sourceDocument,
            l2.skin.jointIds,
            baseById,
            analysis.worlds,
            l2Res.bounds,
            st.writer,
          ),
        ) - 1
      : undefined;
  const l2Idx =
    st.nodes.push({
      name: `${sourceDocument.id}_LOD2`,
      ...(sourceDocument.states
        ? { children: l1Meshes.map((m) => st.nodes.push({ ...m }) - 1) }
        : l2Res
          ? {
              mesh: l2Res.meshIdx,
              ...(farSkin === undefined ? lodTransformProps(l2Res.bounds) : { skin: farSkin }),
            }
          : {}),
      extras: { ashfoxTier: 2, ashfoxCastShadow: false },
    }) - 1;
  const meta = buildLodDocumentMetadata(DEFAULT_MODEL_LOD_DISTANCES, analysis.sphere);
  const roots = [...(compiled.document.scenes[0]?.nodes ?? [])];
  const meshRoots = roots.filter((idx) => st.nodes[idx]?.mesh !== undefined);
  const boneRoots = roots.filter((idx) => st.nodes[idx]?.mesh === undefined);
  const l0Idx =
    meshRoots.length === 1
      ? meshRoots[0]!
      : st.nodes.push({
          name: `${sourceDocument.id}_LOD0`,
          ...(meshRoots.length > 0 ? { children: meshRoots } : {}),
        }) - 1;
  const prev = st.nodes[l0Idx]!;
  st.nodes[l0Idx] = {
    ...prev,
    name: `${sourceDocument.id}_LOD0`,
    extras: { ...(prev.extras ?? {}), ashfoxTier: 0, ashfoxLod: meta },
  };
  return finalizeLodGltf(compiled, st, [...boneRoots, l0Idx, l1Idx, l2Idx]);
};
