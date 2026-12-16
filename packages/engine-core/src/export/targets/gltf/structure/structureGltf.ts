import { structureFaceSampler } from '../../../../compiler/structure/mesh/surfaceFaces';
import type {
  StructureBakedBatch,
  StructureProduct,
} from '../../../../compiler/structure/contract';
import {
  prepareStructureLightBake,
  type StructureBatchLight,
} from '../../../../compiler/structure/mesh/lightBake';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset } from '../../../../model/texture';
import { compareText } from '@ashfox/internal-contracts';
import { GltfBinaryWriter } from '../mesh/binary';
import { bindMaterialImages } from '../bindings';
import type { BoundGltf, CompiledGltf } from '../build';
import type {
  GltfDocument,
  GltfExtensionName,
  GltfImage,
  GltfMesh,
  GltfNode,
  GltfSampler,
  GltfTexture,
} from '../contract';
import { appendHooksToGltfDocument } from '../hooksEmit';
import { attachStructureLods } from '../lod/lodEmit';
import { encodeOrderedGltfTextures as encodeGltfTextures } from '../lod/lodMat';
import { isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
import type { BakedStaticPropPrimitive } from './atlasSlice';
import { collapseStructureBatches } from './structureAtlas';
import {
  collectUsedTextures,
  createMaterialRegistry,
  getFoliageMaterialIndex,
  getLayerMaterialIndex,
  type MaterialRegistry,
} from './structureMat';
import { appendCustomInstances, partitionStructureProps } from './structureProps';
import { computePositionsBounds, type PositionBounds } from '../mesh/vertexLayout';

interface GltfBuildCtx {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly matReg: MaterialRegistry;
  readonly writer: GltfBinaryWriter;
  readonly sampleLight: StructureBatchLight;
  sampleFaces: ReturnType<typeof structureFaceSampler>;
  usesGpuInstancing: boolean;
}

const resolveBatchMaterial = (
  ctx: GltfBuildCtx,
  tex: TextureAsset | undefined,
  layer: StructureBakedBatch['layer'],
  foliage: boolean,
  uvTx: Parameters<typeof getLayerMaterialIndex>[3],
): number | undefined => {
  if (!tex) return undefined;
  return foliage
    ? getFoliageMaterialIndex(ctx.matReg, tex)
    : getLayerMaterialIndex(ctx.matReg, tex, layer, uvTx);
};

const compileBakedVoxelMesh = (
  id: string,
  batches: readonly StructureBakedBatch[],
  ctx: GltfBuildCtx,
  foliage = false,
): { readonly mesh: GltfMesh; readonly bounds: PositionBounds } | null => {
  const active = batches.filter((b) => b.indices.length > 0 && b.positions.length > 0);
  if (active.length === 0) return null;
  const bounds = computePositionsBounds(active.map((b) => b.positions));
  const primitives = active.map((batch) => {
    const tex = ctx.textures[batch.textureId];
    const faces = !foliage && tex?.surfaceTiles?.length ? ctx.sampleFaces(batch) : undefined;
    const pomBounds =
      !foliage && tex?.pbr?.pomDepthM && batch.pomBounds.length ? batch.pomBounds : undefined;
    return compileQuantizedGltfPrimitive(
      ctx.writer,
      batch.positions,
      batch.normals,
      batch.uvs,
      batch.indices,
      bounds,
      (uvTx) => resolveBatchMaterial(ctx, tex, batch.layer, foliage, uvTx),
      optionalLinearVertexColors(batch.colors, 3),
      (matIdx) => matIdx !== undefined && ctx.matReg.materials[matIdx]?.normalTexture !== undefined,
      foliage ? batch.uv1 : undefined,
      undefined,
      faces?.exposure,
      ctx.sampleLight(batch),
      pomBounds,
      faces?.faceEdge,
      faces?.faceSt,
    );
  });
  return { mesh: { name: foliage ? `${id}_leaves` : `${id}_voxels`, primitives }, bounds };
};

interface BuiltStructureGltf {
  readonly compiled: BoundGltf;
  readonly textures: Readonly<Record<string, TextureAsset>>;
}

const collectStructureExtensions = (ctx: GltfBuildCtx) => {
  const used: GltfExtensionName[] = [];
  const required: GltfExtensionName[] = [];
  if (ctx.writer.state.usesMeshQuantization) {
    used.push('KHR_mesh_quantization');
    required.push('KHR_mesh_quantization');
  }
  if (ctx.matReg.usesTextureTransform) used.push('KHR_texture_transform');
  if (ctx.matReg.materials.some((m) => m.extensions?.KHR_materials_unlit !== undefined)) {
    used.push('KHR_materials_unlit');
  }
  if (ctx.usesGpuInstancing) used.push('EXT_mesh_gpu_instancing');
  return {
    ...(used.length > 0 ? { extensionsUsed: used } : {}),
    ...(required.length > 0 ? { extensionsRequired: required } : {}),
  };
};

const assembleStructureGltfDocument = (
  id: string,
  ctx: GltfBuildCtx,
  binary: Uint8Array,
  nodes: GltfNode[],
  meshes: GltfMesh[],
  ordered: readonly TextureAsset[],
  images: GltfImage[],
  samplers: GltfSampler[],
  gltfTextures: GltfTexture[],
): GltfDocument => ({
  asset: { version: '2.0', generator: 'ashfox engine core' },
  ...collectStructureExtensions(ctx),
  scene: 0,
  scenes: [{ name: id, nodes: [0] }],
  nodes,
  ...(binary.byteLength > 0
    ? {
        buffers: [{ byteLength: binary.byteLength }],
        bufferViews: ctx.writer.state.bufferViews,
        accessors: ctx.writer.state.accessors,
      }
    : {}),
  ...(meshes.length > 0 ? { meshes } : {}),
  ...(ordered.length > 0
    ? {
        images,
        samplers,
        textures: gltfTextures,
        materials: ctx.matReg.materials,
      }
    : {}),
});

const createGltfBuildCtx = (
  textures: Readonly<Record<string, TextureAsset>>,
  enc: ReturnType<typeof encodeGltfTextures>,
  writer: GltfBinaryWriter,
  sampleLight: StructureBatchLight,
  sampleFaces: ReturnType<typeof structureFaceSampler>,
): GltfBuildCtx => ({
  textures,
  matReg: createMaterialRegistry(
    enc.texIndexById,
    enc.mrTexIndexById,
    enc.normalTexIndexById,
    enc.emissionTexIndexById,
  ),
  writer,
  sampleLight,
  sampleFaces,
  usesGpuInstancing: false,
});

const finalizeBuiltStructureGltf = (
  product: StructureProduct,
  ctx: GltfBuildCtx,
  nodes: GltfNode[],
  meshes: GltfMesh[],
  ordered: readonly TextureAsset[],
  images: GltfImage[],
  samplers: GltfSampler[],
  gltfTextures: GltfTexture[],
  customBounds: ReadonlyMap<string, PositionBounds>,
  includeLods: boolean,
  bakedLod1Prims: readonly BakedStaticPropPrimitive[],
  propTextures: Readonly<Record<string, TextureAsset>>,
) => {
  const binary = ctx.writer.toUint8Array();
  const document = assembleStructureGltfDocument(
    product.id,
    ctx,
    binary,
    nodes,
    meshes,
    ordered,
    images,
    samplers,
    gltfTextures,
  );
  const base: CompiledGltf = { document, binary };
  const withLod =
    includeLods && product.lodLevels
      ? attachStructureLods(base, product, {
          customBounds,
          sampleLight: ctx.sampleLight,
          bakedLod1Prims,
          propTextures,
          deferVertexCache: ctx.writer.deferVertexCache,
        })
      : { ...base, additionalTextures: new Map<number, TextureAsset>() };
  return {
    ...withLod,
    // Structure hooks are already in the centred structure frame (compiler/structure/meta/frame).
    document: appendHooksToGltfDocument(withLod.document, product.hooks, { unitScale: 1 }),
  };
};

const collectOrderedStructureTextures = (
  batches: readonly StructureProduct['bakedMesh']['batches'][number][],
  textures: Readonly<Record<string, TextureAsset>>,
  propGroups: readonly { readonly model: CompiledModel }[],
  modelTexRemap: ReadonlyMap<CompiledModel, ReadonlyMap<string, string>>,
): TextureAsset[] => {
  const usedIds = new Set<string>(batches.map((b) => b.textureId));
  for (const g of propGroups) {
    const remap = modelTexRemap.get(g.model);
    if (remap) for (const id of remap.values()) usedIds.add(id);
  }
  return Object.values(textures)
    .filter((t) => usedIds.has(t.id))
    .sort((a, b) => compareText(a.id, b.id));
};

const emitStaticMesh = (
  id: string,
  batches: readonly StructureBakedBatch[],
  ctx: GltfBuildCtx,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  shell = false,
): void => {
  const solidBatches = batches.filter((b) => !b.isFoliage);
  const leafBatches = batches.filter((b) => b.isFoliage);
  const voxel = compileBakedVoxelMesh(id, solidBatches, ctx, false);
  if (voxel) {
    const extras = shell
      ? { ashfoxRole: 'structure_shell' as const, ashfoxCastShadow: true }
      : { ashfoxCastShadow: false };
    const mesh = meshes.push({ ...voxel.mesh, extras }) - 1;
    children.push(nodes.length);
    nodes.push({
      name: id + '_mesh',
      mesh,
      translation: [...voxel.bounds.center],
      scale: [...voxel.bounds.halfExtent],
      extras,
    });
  }
  const leaves = compileBakedVoxelMesh(id, leafBatches, ctx, true);
  if (leaves) {
    const extras = { ashfoxRole: 'leaf_shell' as const, ashfoxCastShadow: true };
    const mesh = meshes.push({ ...leaves.mesh, extras }) - 1;
    children.push(nodes.length);
    nodes.push({
      name: id + '_leaves',
      mesh,
      translation: [...leaves.bounds.center],
      scale: [...leaves.bounds.halfExtent],
      extras,
    });
  }
};

const collectLod1PropTex = (
  prims: readonly BakedStaticPropPrimitive[],
): Record<string, TextureAsset> =>
  Object.fromEntries(prims.flatMap((p) => (p.texture ? [[p.texture.id, p.texture]] : [])));

const attachInteriorPropsNode = (
  productId: string,
  nodes: GltfNode[],
  children: number[],
  propChildren: readonly number[],
): void => {
  if (propChildren.length === 0) return;
  children.push(
    nodes.push({
      name: `${productId}_interior_props`,
      children: [...propChildren],
      extras: {
        ashfoxRole: 'interior_props',
        ashfoxCastShadow: false,
        cullDistanceM: 64,
        castShadowInWorld: false,
      },
    }) - 1,
  );
};

const collapseStructureShellAndInterior = (
  product: StructureProduct,
  rawTextures: Readonly<Record<string, TextureAsset>>,
  { bakedStaticPrims, furniturePrims }: ReturnType<typeof partitionStructureProps>,
) => {
  const shellRaw = product.bakedMesh.batches.filter((b) => b.role !== 'interior');
  const interiorRaw = product.bakedMesh.batches.filter((b) => b.role === 'interior');
  const combine = furniturePrims.length > 0;
  const shell = collapseStructureBatches(
    shellRaw,
    rawTextures,
    [],
    product.id + '_atlas',
    undefined,
    combine,
  );
  const furniture = collapseStructureBatches(
    [],
    rawTextures,
    furniturePrims,
    product.id + '_furniture_atlas',
    undefined,
    combine,
  );
  const interior = collapseStructureBatches(
    interiorRaw,
    rawTextures,
    bakedStaticPrims,
    `${product.id}_interior_atlas`,
    undefined,
    combine,
  );
  return {
    furnitureBatches: furniture.batches,
    shellBatches: shell.batches,
    interiorBatches: interior.batches,
    textures: { ...shell.textures, ...interior.textures, ...furniture.textures },
    preEncoded: new Map([...shell.preEncoded, ...interior.preEncoded, ...furniture.preEncoded]),
  };
};

const emitStructureSceneGraph = (
  productId: string,
  {
    shellBatches,
    interiorBatches,
    furnitureBatches,
  }: ReturnType<typeof collapseStructureShellAndInterior>,
  propGroups: ReturnType<typeof partitionStructureProps>['propGroups'],
  modelTexRemap: ReadonlyMap<CompiledModel, ReadonlyMap<string, string>>,
  ctx: GltfBuildCtx,
) => {
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [{ name: productId }];
  const children: number[] = [];
  emitStaticMesh(productId, shellBatches, ctx, meshes, nodes, children, true);
  const propChildren: number[] = [];
  emitStaticMesh(productId + '_interior', interiorBatches, ctx, meshes, nodes, propChildren);
  emitStaticMesh(productId + '_furniture', furnitureBatches, ctx, meshes, nodes, propChildren);
  const props = appendCustomInstances(propGroups, modelTexRemap, ctx, meshes, nodes, propChildren);
  attachInteriorPropsNode(productId, nodes, children, propChildren);
  ctx.usesGpuInstancing = props.usesGpuInstancing;
  if (children.length > 0) nodes[0]!.children = children;
  return { meshes, nodes, customBounds: props.customBounds };
};

const bindStructureTextures = (
  compiled: CompiledGltf,
  sources: ReadonlyMap<number, TextureAsset>,
): BuiltStructureGltf => {
  const materialByTextureId = new Map<string, number>();
  const textures = new Map<string, TextureAsset>();
  for (const [i, material] of (compiled.document.materials ?? []).entries()) {
    const base = material.pbrMetallicRoughness.baseColorTexture;
    if (!base) continue;
    const texture = sources.get(base.index);
    if (!texture) throw new TypeError('Missing structure base texture');
    if (textures.has(texture.id) && textures.get(texture.id) !== texture)
      throw new TypeError(`Duplicate structure texture ${texture.id}`);
    textures.set(texture.id, texture);
    materialByTextureId.set(texture.id, i);
  }
  return {
    compiled: { ...compiled, ...bindMaterialImages(compiled.document, materialByTextureId) },
    textures: Object.fromEntries(textures),
  };
};

/** Builds a glTF document, binary buffer, and texture map for a compiled structure product. */
export const buildStructureGltf = (
  product: StructureProduct,
  options: { readonly includeLods?: boolean } = {},
): BuiltStructureGltf => {
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
  const { textures: rawTextures, modelTexRemap } = collectUsedTextures(product);
  const includeLods = options.includeLods !== false;
  const partition = partitionStructureProps(product, modelTexRemap, rawTextures, includeLods);
  const { bakedLod1Prims, propGroups } = partition;
  const collapsed = collapseStructureShellAndInterior(product, rawTextures, partition);
  const ordered = collectOrderedStructureTextures(
    [...collapsed.shellBatches, ...collapsed.interiorBatches, ...collapsed.furnitureBatches],
    collapsed.textures,
    propGroups,
    modelTexRemap,
  );
  const enc = encodeGltfTextures(ordered, writer, collapsed.preEncoded);
  const ctx = createGltfBuildCtx(
    collapsed.textures,
    enc,
    writer,
    prepareStructureLightBake(product),
    structureFaceSampler(product),
  );
  const scene = emitStructureSceneGraph(product.id, collapsed, propGroups, modelTexRemap, ctx);
  const { additionalTextures, ...compiled } = finalizeBuiltStructureGltf(
    product,
    ctx,
    scene.nodes,
    scene.meshes,
    ordered,
    enc.images,
    enc.samplers,
    enc.gltfTextures,
    scene.customBounds,
    includeLods,
    bakedLod1Prims,
    collectLod1PropTex(bakedLod1Prims),
  );
  const sources = new Map(additionalTextures);
  for (const texture of ordered) sources.set(enc.texIndexById.get(texture.id)!, texture);
  return bindStructureTextures(compiled, sources);
};
