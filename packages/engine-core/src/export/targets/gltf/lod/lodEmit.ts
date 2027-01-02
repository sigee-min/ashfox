import {
  describeLodMandatory,
  lod1Allowance,
  MODEL_LOD,
  type LodMandatory,
  type ModelBudget,
} from '../../../../model/compiled';
import { structureBounds, structureIndices } from '../structure/structureGeometry';
import { structureFaceSampler } from '../../../../compiler/structure/mesh/lighting';
import { collectLodStats, structurePerformanceBudget } from '../../../../audit/model/performance';
import { countMultiQuadSavings } from '../../../../compiler/structure/mesh/atlasDemote';
import type {
  StructureBakedBatch,
  StructureProduct,
} from '../../../../compiler/structure/contract';
import type { StructureBatchLight } from '../../../../compiler/structure/mesh/lightBake';
import type { ProjectDocument, Vec3 } from '../../../../model';
import { partBounds, type ModelAabb } from '../../../../model/collider';
import { scale3 } from '../../../../math/vec3';
import { transformPointMat4, trsMat4 } from '../../../../math/affine';
import {
  IDENTITY_WORLD,
  buildChannelLookup,
  prepareBonePoseSampler,
  type WorldPose,
} from '../../../../animation/worldPose';
import type { TextureAsset } from '../../../../model/texture';
import type {
  BoundGltf,
  CompiledGltf,
  GltfDocument,
  GltfPrimitive,
  GltfMaterial,
  GltfNode,
  GltfSkin,
} from '../contract';
import { compileGltfPrimitive, compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { CHANNEL_TONES, type ChannelLayout } from '../../../../../../library/sdk/spec/channels';
import { linearToSrgbByte } from '../../../../textures/colorSpace';
import { resolvePackedAtlasFilter } from '../../../../model/textureFilter';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { bindMaterialImages } from '../material/textureCompile';
import {
  encodeAtlasPng,
  ensureGltfSampler,
  pushGltfImageTexture,
  remapUvsByRect,
} from '../material/atlasPack';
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
import {
  type ModelBoundsAnalysis,
  type ModelLod2Mesh,
  VEHICLE_ENDPOINT_RATIO,
  MODEL_LOD_DISTANCES,
} from './modelLodShell';
import {
  analyzeModelLod,
  buildModelLod1Document,
  modelLod2Candidates,
  type LodAnalysis,
  pixelsPerMeter,
} from './modelLod';

const DEFAULT_STRUCTURE_LOD_DISTANCES: readonly [number, number, number] = [0, 28, 75];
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

// Reuse the authored atlas and its patch selectors. The dominant chart
// of each wall supplies the same UV orientation as its source face.
const wallPaint = (
  st: LodEmitState,
  model: ModelLod2Mesh,
  atlas: NonNullable<BoundGltf['atlasMeta']>,
) => {
  const first = model.charts.find((c) => c.painted);
  if (!first) return;
  const material = st.materials[atlas.materialByTextureId.get(first.texture)!]!;
  const colors = model.colors.slice();
  const textured = new Set<number>();
  const uvs = new Array<number>((model.positions.length / 3) * 2).fill(0);
  for (const chart of model.charts) {
    const source = st.materials[atlas.materialByTextureId.get(chart.texture)!]!;
    if (
      source.pbrMetallicRoughness.baseColorTexture?.index !==
      material.pbrMetallicRoughness.baseColorTexture?.index
    )
      continue;
    const mapped = remapUvsByRect(chart.uvs, atlas.uvRectByTextureId?.get(chart.texture))!;
    uvs.splice(2 * chart.start, 8, ...mapped);
    colors.fill(1, chart.start * 3, (chart.start + 4) * 3);
    // These corners read the atlas, which has its own index image.
    for (let i = 0; i < 4; i += 1) textured.add(chart.start + i);
  }
  return { material, uvs, colors, textured };
};

/** The layout entry of each far corner, or nothing when no corner takes a runtime colour. */
const channelEntries = (
  layout: ChannelLayout | undefined,
  { paint }: ModelLod2Mesh,
  textured: ReadonlySet<number> | undefined,
) => {
  if (!layout) return;
  const first = new Map(layout.channels.map((c, i) => [c.name, 1 + i * CHANNEL_TONES]));
  const entries = paint.map((p, i) =>
    p && !textured?.has(i) ? first.get(p.channel)! + p.tone : 0,
  );
  return entries.some(Boolean) ? entries : undefined;
};

// A black swatch prevents ordinary walls from emitting in the same draw.
const emissionPalette = (st: LodEmitState, name: string, { colors, emission }: ModelLod2Mesh) => {
  if (!emission.length) return;
  const palette = new Map<number, number>([[0, 0]]);
  const indices = new Uint16Array(colors.length / 3);
  for (const vertex of emission) {
    const [r, g, b] = colors.slice(vertex * 3, vertex * 3 + 3).map(linearToSrgbByte);
    const rgb = r! * 65536 + g! * 256 + b!;
    if (!palette.has(rgb)) palette.set(rgb, palette.size);
    indices[vertex] = palette.get(rgb)!;
  }
  const bytes = Uint8Array.from(
    [...palette.keys()].flatMap((rgb) => [rgb >> 16, rgb >> 8, rgb, 255]),
  );
  const index = pushGltfImageTexture(
    encodeAtlasPng(palette.size, 1, bytes),
    name,
    ensureGltfSampler(st.samplers, resolvePackedAtlasFilter('nearest')),
    st.writer,
    { images: st.images, gltfTextures: st.textures },
  );
  return { index, uvs: Array.from(indices).flatMap((i) => [(i + 0.5) / palette.size, 0.5]) };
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
  twoSided = false,
  model?: ModelLod2Mesh,
  atlas?: BoundGltf['atlasMeta'],
  channels?: ChannelLayout,
): QMesh | undefined => {
  if (idx.length === 0 || p.length === 0) return undefined;
  const paint = model && atlas ? wallPaint(st, model, atlas) : undefined;
  const glow = model && emissionPalette(st, matName, model);
  const entries = model && channelEntries(channels, model, paint?.textured);
  const mid = dedupGltfMaterial(st.materials, buildLod1BaseMatMap(st.materials), {
    pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.88 },
    ...paint?.material,
    ...(glow
      ? {
          emissiveTexture: { index: glow.index, ...(paint ? { texCoord: 1 } : {}) },
          emissiveFactor: [1, 1, 1] as [number, number, number],
        }
      : {}),
    name: matName,
    ...(twoSided ? { doubleSided: true } : {}),
  });
  const bounds = model ? computePositionsBounds([p]) : structureBounds([p]);
  const prim = compileGltfPrimitive(
    st.writer,
    normalizePositionsWithBounds(p, bounds),
    n,
    paint?.uvs ?? glow?.uvs,
    joints,
    mid,
    { indices: idx, entries },
    optionalLinearVertexColors(paint?.colors ?? col, 3),
    paint?.material.normalTexture ? computeOrthogonalTangents(p, n, paint.uvs, idx) : undefined,
    paint ? glow?.uvs : undefined,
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
  const bounds = structureBounds(leafBatches.map((b) => b.positions));
  const prims = leafBatches.map((b) =>
    compileQuantizedGltfPrimitive(
      st.writer,
      b.positions,
      b.normals,
      b.uvs,
      structureIndices(b),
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
  const indices = [...structureIndices(leafBatch)];
  if (b2 && b2.indices.length > 0 && b2.positions.length > 0) {
    // Closed backing follows all folded wings. Sample the final quad,
    // so unused atlas slots cannot punch holes in the trunk.
    const at = uvs.length - 8;
    const su = (uvs[at]! + uvs[at + 4]!) * 0.5;
    const sv = (uvs[at + 1]! + uvs[at + 5]!) * 0.5;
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
  const bounds = structureBounds([positions]);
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
  const bounds = structureBounds(collapsed.batches.map((b) => b.positions));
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
      extras: {
        ashfoxTier: 1,
        ashfoxRole: 'structure_shell',
        ashfoxCastShadow: true,
      },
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
): CompiledGltfWithLod & {
  readonly additionalTextures: ReadonlyMap<number, TextureAsset>;
} => {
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
  const budget = structurePerformanceBudget(product.grid.auditProfile);
  const target = lod1Allowance(base, budget);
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

const appendModelTier = (
  { document: doc, clip }: ReturnType<typeof buildModelLod1Document>,
  st: LodEmitState,
  baseById: ReadonlyMap<string, number>,
  atlasMeta: NonNullable<BoundGltf['atlasMeta']>,
  sprigTier?: 1 | 2,
): GltfNode[] => {
  const normalMaterialIndices = new Set<number>();
  st.materials.forEach((m, idx) => {
    if (m.normalTexture !== undefined) normalMaterialIndices.add(idx);
  });
  const l1 = compileGltfScene(doc, {
    sprigTier,
    clip,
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

// Read the rigid mesh streams after welding, index remapping and quantization.
// The inverse bind matrices include the position dequantization transform.
const meshStreams = (compiled: CompiledGltf) => {
  const { document: doc, binary } = compiled;
  const bytes = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const stream = (index: number) => {
    const accessor = doc.accessors![index]!;
    const view = doc.bufferViews![accessor.bufferView]!;
    const offset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    return { accessor, offset, stride: view.byteStride };
  };
  const bindings = (node: GltfNode) => {
    const skin = node.skin === undefined ? undefined : doc.skins![node.skin]!;
    const matrices = skin ? stream(skin.inverseBindMatrices!).offset : 0;
    return (
      skin?.joints.map((joint, i) => ({
        id: doc.nodes[joint]!.extras!.ashfoxId!,
        matrix: Array.from({ length: 16 }, (_, j) =>
          bytes.getFloat32(matrices + 64 * i + 4 * j, true),
        ),
      })) ?? [
        {
          id: '',
          matrix: trsMat4(node.translation!, [0, 0, 0, 1], node.scale!),
        },
      ]
    );
  };
  const referenced = (index: number) => {
    const { accessor, offset } = stream(index);
    const used = new Set<number>();
    for (let j = 0; j < accessor.count; j++)
      used.add(
        accessor.componentType === 5125
          ? bytes.getUint32(offset + j * 4, true)
          : accessor.componentType === 5123
            ? bytes.getUint16(offset + j * 2, true)
            : bytes.getUint8(offset + j),
      );
    return used;
  };
  return { bindings, bytes, stream, referenced };
};

// Within a rigid frame an affine pose preserves line segments. Only their
// endpoints can change a projected bound, even after rotation or scaling.
const projectedEndpoints = (points: Vec3[]) => {
  for (const axis of [0, 1, 2] as const) {
    const lines = new Map<string, [Vec3, Vec3]>();
    for (const point of points) {
      const key = point[(axis + 1) % 3] + ',' + point[(axis + 2) % 3];
      const ends = lines.get(key);
      if (!ends) lines.set(key, [point, point]);
      else if (point[axis] < ends[0][axis]) ends[0] = point;
      else if (point[axis] > ends[1][axis]) ends[1] = point;
    }
    points = [];
    for (const [lo, hi] of lines.values()) {
      points.push(lo);
      if (lo !== hi) points.push(hi);
    }
  }
  return Float64Array.from(points.flat());
};

const meshVertices = (compiled: CompiledGltf, ...roots: number[]) => {
  const doc = compiled.document;
  const { bindings, bytes, stream, referenced } = meshStreams(compiled);
  const groups = new Map<string, Vec3[]>();
  const append = ({ attributes, indices }: GltfPrimitive, binds: ReturnType<typeof bindings>) => {
    const pos = stream(attributes.POSITION);
    const joints = attributes.JOINTS_0 === undefined ? undefined : stream(attributes.JOINTS_0);
    const used = referenced(indices!);
    for (const i of used) {
      const start = pos.offset + i * pos.stride!;
      const coordinate = (j: number) =>
        pos.accessor.componentType === 5122
          ? Math.max(-1, bytes.getInt16(start + 2 * j, true) / 32767)
          : bytes.getFloat32(start + 4 * j, true);
      const joint = joints ? joints.offset + i * joints.stride! : 0;
      const index = !joints
        ? 0
        : joints.accessor.componentType === 5121
          ? bytes.getUint8(joint)
          : bytes.getUint16(joint, true);
      const bind = binds[index]!;
      const vertices = groups.get(bind.id) ?? [];
      vertices.push(
        scale3(transformPointMat4(bind.matrix, [coordinate(0), coordinate(1), coordinate(2)]), 16),
      );
      groups.set(bind.id, vertices);
    }
  };
  const queue = roots;
  for (const id of queue) {
    const node = doc.nodes[id]!;
    queue.push(...(node.children ?? []));
    if (node.mesh === undefined) continue;
    const binds = bindings(node);
    for (const primitive of doc.meshes![node.mesh]!.primitives) append(primitive, binds);
  }
  return new Map([...groups].map(([id, vs]) => [id, projectedEndpoints(vs)]));
};

// Project indexed joint-local endpoints onto the three rows of the sampled
// affine pose. Translation moves both ends equally, so apply it just once.
const posedBox = (vertices: Float64Array, pose: WorldPose): ModelAabb => {
  const min: [number, number, number] = [0, 0, 0],
    max: [number, number, number] = [0, 0, 0];
  const { linear, pos } = pose;
  for (const i of [0, 1, 2] as const) {
    const x = linear[i],
      y = linear[i + 3]!,
      z = linear[i + 6]!;
    let lo = Infinity,
      hi = -Infinity;
    for (let j = 0; j < vertices.length; j += 3) {
      const p = x * vertices[j]! + y * vertices[j + 1]! + z * vertices[j + 2]!;
      lo = Math.min(lo, p);
      hi = Math.max(hi, p);
    }
    min[i] = lo + pos[i];
    max[i] = hi + pos[i];
  }
  return { min, max };
};

const posedBounds = (
  groups: Map<string, Float64Array>,
  poses: ReadonlyMap<string, WorldPose>,
  chains?: ReadonlyMap<string, { driver: string }>,
) => {
  const points = new Map<string, Vec3[]>();
  for (const [id, vertices] of groups) {
    const pose = poses.get(id);
    const key = chains ? (chains.get(id)?.driver ?? id) : 'vehicle';
    const list = points.get(key) ?? [];
    const box = posedBox(vertices, pose ?? IDENTITY_WORLD);
    list.push(box.min, box.max);
    points.set(key, list);
  }
  return new Map([...points].map(([id, p]) => [id, partBounds(p)]));
};

// An unkeyed child may be welded into its moving ancestor. Compare
// occupied motion frames, while posing the actual indexed bindings below.
const detailFrames = (analysis: LodAnalysis) =>
  new Map(analysis.details.map((p) => [p.binding!, { driver: p.driver }]));
const missingFrame = (
  source: Map<string, Float64Array>,
  proxy: Map<string, Float64Array>,
  analysis: LodAnalysis,
) => {
  const chains = detailFrames(analysis);
  const frame = (id: string) => chains.get(id)?.driver ?? id;
  const used = new Set([...proxy.keys()].map(frame));
  return [...source.keys()].find((id) => !used.has(frame(id)));
};

const checkProjection = (
  compiled: CompiledGltf,
  doc: ProjectDocument,
  near: number,
  middle: number,
  far: number,
  budget: ModelBudget | undefined,
  analysis: LodAnalysis,
  projection: ReturnType<typeof outlineProjection> | undefined,
  mandatory: LodMandatory | undefined,
) => {
  const { regions } = analysis;
  if (!budget || !('enforceLods' in budget) || (budget.kind !== 'vehicle' && !regions)) return;
  const source = meshVertices(compiled, near);
  const proxies = [middle, far].map((root) => meshVertices(compiled, root));
  const chains = regions?.chains;
  const stats = collectLodStats(compiled.document);
  const limits = [lod1Allowance(stats.triangles[0]!, budget, mandatory), budget.maxLod2Triangles];
  const basis = [describeLodMandatory(mandatory)];
  const problem = (tier: number, part: string) =>
    new Error(
      `Model "${doc.name}" LOD${tier + 1} ${part} (${budget.kind} budget of ${limits[tier]} triangles).${basis[tier] ?? ''}`,
    );
  for (const [tier, proxy] of proxies.entries()) {
    const missing = chains ? undefined : missingFrame(source, proxy, analysis);
    if (missing !== undefined) throw problem(tier, `lost driver "${missing}"`);
    if (regions && stats.triangles[tier + 1]! > limits[tier]!)
      throw problem(
        tier,
        `cannot fit coverage for ${[...new Set(regions.parts.map((p) => p.driver))].join(', ')} in ${stats.triangles[tier + 1]} triangles`,
      );
  }
  const tiers = chains ? ([1, 2] as const) : [];
  const samples =
    projection?.samples ??
    Array.from(samplePoses(doc), ([poses, label]) => ({
      poses,
      label,
      original: posedBounds(source, poses, chains),
    }));
  for (const { poses, label, original: bounds } of samples) {
    const original = chains ? bounds : posedBounds(source, poses, chains);
    for (const [tier, proxy] of proxies.entries()) {
      const reduced = posedBounds(proxy, poses, chains);
      const loss = projectionLoss(original, reduced, tiers[tier]);
      if (!loss) continue;
      const error = problem(tier, loss + ' at ' + label);
      if (tier === 0) throw error;
      return error;
    }
  }
};

// Figures may grow outwards. Vehicles constrain both directions of travel.
const endpointError = (a: ModelAabb, b: ModelAabb, i: number, tier?: 1 | 2) => {
  const span = a.max[i]! - a.min[i]!;
  if (span <= 1e-6) return;
  const lo = b.min[i]! - a.min[i]!,
    hi = a.max[i]! - b.max[i]!;
  const limit = tier ? 16 / pixelsPerMeter(tier) : span * VEHICLE_ENDPOINT_RATIO;
  return { span, limit, lo: tier ? lo : Math.abs(lo), hi: tier ? hi : Math.abs(hi) };
};

const projectionLoss = (
  original: ReturnType<typeof posedBounds>,
  reduced: ReturnType<typeof posedBounds>,
  tier?: 1 | 2,
) => {
  for (const [id, a] of original) {
    const b = reduced.get(id);
    if (!b) return `lost driver "${id}"`;
    for (let i = 0; i < 3; i++) {
      const axis = endpointError(a, b, i, tier);
      if (!axis) continue;
      const { span, limit, lo, hi } = axis;
      const error = Math.max(lo, hi);
      if (error > limit)
        return `${id} ${'XYZ'[i]} endpoint error ${((100 * error) / span).toFixed(2)}%`;
    }
  }
};

const projectFrames = (
  sequence: { near: ModelAabb; pose: WorldPose; offset: number }[],
  points: Float64Array,
  tier: 1 | 2,
  figure: boolean,
) => {
  const covered: number[] = [];
  const ppm = pixelsPerMeter(tier);
  const figureTier = figure ? tier : undefined;
  let score = 0;
  for (const { near, pose, offset } of sequence) {
    const box = posedBox(points, pose);
    if (tier === 2) {
      const x = ((box.max[0] - box.min[0]) * ppm) / 16;
      const y = ((box.max[1] - box.min[1]) * ppm) / 16;
      const z = ((box.max[2] - box.min[2]) * ppm) / 16;
      score = Math.max(score, x * y + y * z + z * x);
    }
    for (let i = 0; i < 3; i++) {
      const axis = endpointError(near, box, i, figureTier);
      if (!axis) continue;
      const { lo, hi, limit } = axis;
      if (lo <= limit) covered.push(offset + 2 * i);
      if (hi <= limit) covered.push(offset + 2 * i + 1);
    }
  }
  return { ends: covered, score };
};

// Score pre-weld parts against the indexed near mesh. A rigid attachment
// moves with its own joint even when several joints share one silhouette.
const outlineProjection = (compiled: BoundGltf, doc: ProjectDocument, analysis: LodAnalysis) => {
  const roots = compiled.document.scenes[0]!.nodes.filter(
    (i) => compiled.document.nodes[i]!.mesh !== undefined,
  );
  const source = meshVertices(compiled, ...roots);
  const chains = analysis.regions?.chains ?? detailFrames(analysis);
  const samples = Array.from(samplePoses(doc), ([poses, label]) => ({
    poses,
    label,
    original: posedBounds(source, poses, chains),
  }));
  const drivers = [...new Set([...chains.values()].map((c) => c.driver))];
  // Every part on a joint sees the same sequence of near bounds and
  // transforms. Index it once, retaining original sample offsets.
  const framesFor = (joint: string) => {
    const driver = chains.get(joint)?.driver ?? joint;
    const start = drivers.indexOf(driver) * samples.length;
    return samples.flatMap(({ poses, original }, index) => {
      const near = original.get(driver);
      return near
        ? [{ near, pose: poses.get(joint) ?? IDENTITY_WORLD, offset: 6 * (start + index) }]
        : [];
    });
  };
  const frames = new Map<string, ReturnType<typeof framesFor>>();
  const projections = new Map<string, { ends: number[]; score: number }>();
  const project = (joint: string, vertices: Vec3[], tier: 1 | 2 = 1) => {
    const points = projectedEndpoints(vertices);
    // The same wall may be reserved, ranked and cut in successive fits.
    const key = JSON.stringify([joint, tier, ...points]);
    const cached = projections.get(key);
    if (cached) return cached;
    const sequence = frames.get(joint) ?? framesFor(joint);
    frames.set(joint, sequence);
    const result = projectFrames(sequence, points, tier, !!analysis.regions);
    projections.set(key, result);
    return result;
  };
  return { project, samples, capacity: 6 * drivers.length * samples.length };
};

function* samplePoses(doc: ProjectDocument) {
  yield [prepareBonePoseSampler(doc.scene.nodes, new Map())(0), 'rest'] as const;
  for (const clip of Object.values(doc.animations)) {
    const sample = prepareBonePoseSampler(doc.scene.nodes, buildChannelLookup(clip));
    const times = [
      ...new Set(Object.values(clip.channels).flatMap((ch) => ch.keys.map((k) => k.timeSeconds))),
    ].sort((a, b) => a - b);
    for (const [index, t] of times.entries()) {
      const next = times[index + 1];
      yield [sample(t), `${clip.name} ${t}s`] as const;
      if (next !== undefined)
        yield [sample((t + next) / 2), `${clip.name} ${(t + next) / 2}s`] as const;
    }
  }
}

/** Attach LOD0, LOD1, and LOD2 nodes directly in scene roots with canonical `ashfoxTier`/`ashfoxLod` extras. */
export const attachModelLods = (
  compiled: BoundGltf,
  sourceDocument: ProjectDocument,
  options: AttachLodOptions & {
    readonly budget?: ModelBudget;
  } = {},
): CompiledGltfWithLod => {
  const lod = options.budget ?? MODEL_LOD;
  const analysis = analyzeModelLod(sourceDocument, lod);
  const { regions } = analysis;
  const projection =
    regions || ('kind' in lod && lod.kind === 'vehicle' && !sourceDocument.states)
      ? outlineProjection(compiled, sourceDocument, analysis)
      : undefined;
  const plant =
    !sourceDocument.states &&
    !Object.keys(sourceDocument.animations).length &&
    Object.values(sourceDocument.scene.nodes).some(
      (node) => node.kind === 'plane' && node.leafCluster,
    );
  const candidates =
    sourceDocument.states || plant
      ? [undefined]
      : modelLod2Candidates(sourceDocument, lod, analysis, projection);
  let middle: ReturnType<typeof buildModelLod1Document> | undefined;
  let loss: Error | undefined;
  for (const l2 of candidates) {
    if (l2 && 'required' in l2) {
      if ('enforceLods' in lod || analysis.anchors.size)
        throw new Error(
          `Model "${sourceDocument.name}" LOD2 requires ${l2.required} triangles for ${l2.missing ?? 'all groups'}, exceeding the ${options.budget?.kind ?? 'model'} budget of ${l2.budget}.`,
        );
      return compiled;
    }
    middle ??= buildModelLod1Document(sourceDocument, lod, analysis, projection);
    const { assembled, l0Idx, l1Idx, l2Idx } = assembleModelLods(
      compiled,
      sourceDocument,
      options,
      analysis,
      middle,
      l2,
      plant,
    );
    loss = checkProjection(
      assembled,
      sourceDocument,
      l0Idx,
      l1Idx,
      l2Idx,
      options.budget,
      analysis,
      projection,
      middle.mandatory,
    );
    if (!loss)
      return {
        ...assembled,
        ...bindMaterialImages(assembled.document, compiled.materialByTextureId),
      };
  }
  throw loss;
};

const assembleModelLods = (
  compiled: BoundGltf,
  sourceDocument: ProjectDocument,
  options: AttachLodOptions & { readonly budget?: ModelBudget },
  analysis: ModelBoundsAnalysis,
  middle: ReturnType<typeof buildModelLod1Document>,
  l2: ModelLod2Mesh | undefined,
  plant: boolean,
) => {
  const st = initLodState(compiled, options);
  const baseById = new Map<string, number>();
  st.nodes.forEach((n, i) => n.extras?.ashfoxId && baseById.set(n.extras.ashfoxId, i));
  const tier = (level?: 1 | 2) => appendModelTier(middle, st, baseById, compiled.atlasMeta!, level);
  const l1Meshes = tier(plant ? 1 : undefined);
  const l1Idx =
    l1Meshes.length <= 1
      ? st.nodes.push({ ...l1Meshes[0], name: `${sourceDocument.id}_LOD1` }) - 1
      : st.nodes.push({
          name: `${sourceDocument.id}_LOD1`,
          children: l1Meshes.map((m) => st.nodes.push({ ...m }) - 1),
        }) - 1;
  st.nodes[l1Idx]!.extras = {
    ...st.nodes[l1Idx]!.extras,
    ashfoxTier: 1,
    ...(middle.mandatory && { ashfoxMandatory: middle.mandatory }),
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
        l2.twoSided,
        l2,
        compiled.atlasMeta,
        compiled.document.extras?.ashfox?.channels,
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
      ...(sourceDocument.states || plant
        ? { children: (plant ? tier(2) : l1Meshes).map((m) => st.nodes.push({ ...m }) - 1) }
        : l2Res
          ? {
              mesh: l2Res.meshIdx,
              ...(farSkin === undefined ? lodTransformProps(l2Res.bounds) : { skin: farSkin }),
            }
          : {}),
      extras: { ashfoxTier: 2, ashfoxCastShadow: false },
    }) - 1;
  const meta = buildLodDocumentMetadata(
    plant ? DEFAULT_STRUCTURE_LOD_DISTANCES : MODEL_LOD_DISTANCES,
    analysis.sphere,
  );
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
    extras: { ...prev.extras, ashfoxTier: 0, ...(!plant && { ashfoxLod: meta }) },
  };
  const levels = [l0Idx, l1Idx, l2Idx];
  const visible = plant
    ? [
        st.nodes.push({
          name: sourceDocument.name,
          children: levels,
          extras: { ashfoxLod: meta },
        }) - 1,
      ]
    : levels;
  const assembled = finalizeLodGltf(compiled, st, [...boneRoots, ...visible]);
  return { assembled, l0Idx, l1Idx, l2Idx };
};
