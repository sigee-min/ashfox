import type {
  StructureBakedBatch,
  StructureProduct,
} from '../../../../compiler/structure/contract';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset } from '../../../../model/texture';
import { compareText } from '@ashfox/internal-contracts';
import { GltfBinaryWriter } from '../mesh/binary';
import type { CompiledGltf } from '../build';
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
  getLayerMaterialIndex,
  type MaterialRegistry,
} from './structureMat';
import { appendCustomInstances, partitionStructureProps } from './structureProps';
import { computePositionsBounds, type PositionBounds } from '../mesh/vertexLayout';

interface GltfBuildCtx {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly matReg: MaterialRegistry;
  readonly writer: GltfBinaryWriter;
  usesGpuInstancing: boolean;
}

const compileBakedVoxelMesh = (
  id: string,
  batches: readonly StructureBakedBatch[],
  ctx: GltfBuildCtx,
): { readonly mesh: GltfMesh; readonly bounds: PositionBounds } | null => {
  const active = batches.filter((b) => b.indices.length > 0 && b.positions.length > 0);
  if (active.length === 0) return null;
  const bounds = computePositionsBounds(active.map((b) => b.positions));
  const primitives = active.map((batch) => {
    const tex = ctx.textures[batch.textureId];
    return compileQuantizedGltfPrimitive(
      ctx.writer,
      batch.positions,
      batch.normals,
      batch.uvs,
      batch.indices,
      bounds,
      (uvTx) => (tex ? getLayerMaterialIndex(ctx.matReg, tex, batch.layer, uvTx) : undefined),
      optionalLinearVertexColors(batch.colors, 3),
      (matIdx) => matIdx !== undefined && ctx.matReg.materials[matIdx]?.normalTexture !== undefined,
    );
  });
  return { mesh: { name: `${id}_voxels`, primitives }, bounds };
};

interface BuiltStructureGltf {
  readonly compiled: CompiledGltf;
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
  texIndexById: ReadonlyMap<string, number>,
  mrTexIndexById: ReadonlyMap<string, number>,
  normalTexIndexById: ReadonlyMap<string, number>,
  writer: GltfBinaryWriter,
): GltfBuildCtx => ({
  textures,
  matReg: createMaterialRegistry(texIndexById, mrTexIndexById, normalTexIndexById),
  writer,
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
): CompiledGltf => {
  const document = assembleStructureGltfDocument(
    product.id,
    ctx,
    ctx.writer.toUint8Array(),
    nodes,
    meshes,
    ordered,
    images,
    samplers,
    gltfTextures,
  );
  const base: CompiledGltf = { document, binary: ctx.writer.toUint8Array() };
  const withLod =
    includeLods && product.lodLevels
      ? attachStructureLods(base, product, {
          customBounds,
          bakedLod1Prims,
          propTextures,
          deferVertexCache: ctx.writer.deferVertexCache,
        })
      : base;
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

const emitVoxelStaticMeshNode = (
  productId: string,
  batches: readonly StructureBakedBatch[],
  ctx: GltfBuildCtx,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
): void => {
  const voxel = compileBakedVoxelMesh(productId, batches, ctx);
  if (!voxel) return;
  meshes.push({
    ...voxel.mesh,
    extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
  });
  children.push(nodes.length);
  nodes.push({
    name: `${productId}_mesh`,
    mesh: 0,
    translation: [voxel.bounds.center[0], voxel.bounds.center[1], voxel.bounds.center[2]],
    scale: [voxel.bounds.halfExtent[0], voxel.bounds.halfExtent[1], voxel.bounds.halfExtent[2]],
    extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
  });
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
        cullDistanceM: 28,
        castShadowInWorld: false,
      },
    }) - 1,
  );
};

/** Builds a glTF document, binary buffer, and texture map for a compiled structure product. */
export const buildStructureGltf = (
  product: StructureProduct,
  options: { readonly includeLods?: boolean } = {},
): BuiltStructureGltf => {
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
  const { textures: rawTextures, modelTexRemap } = collectUsedTextures(product);
  const { bakedStaticPrims, bakedLod1Prims, propGroups } = partitionStructureProps(
    product,
    modelTexRemap,
    rawTextures,
    true,
  );
  const collapsed = collapseStructureBatches(
    product.bakedMesh.batches,
    rawTextures,
    bakedStaticPrims,
    `${product.id}_atlas`,
  );
  const ordered = collectOrderedStructureTextures(
    collapsed.batches,
    collapsed.textures,
    propGroups,
    modelTexRemap,
  );
  const enc = encodeGltfTextures(ordered, writer, collapsed.preEncoded);
  const ctx = createGltfBuildCtx(
    collapsed.textures,
    enc.texIndexById,
    enc.mrTexIndexById,
    enc.normalTexIndexById,
    writer,
  );
  const [meshes, nodes, children] = [
    [] as GltfMesh[],
    [{ name: product.id }] as GltfNode[],
    [] as number[],
  ];
  emitVoxelStaticMeshNode(product.id, collapsed.batches, ctx, meshes, nodes, children);
  const propChildren: number[] = [];
  const props = appendCustomInstances(propGroups, modelTexRemap, ctx, meshes, nodes, propChildren);
  attachInteriorPropsNode(product.id, nodes, children, propChildren);
  ctx.usesGpuInstancing = props.usesGpuInstancing;
  if (children.length > 0) nodes[0]!.children = children;
  const compiled = finalizeBuiltStructureGltf(
    product,
    ctx,
    nodes,
    meshes,
    ordered,
    enc.images,
    enc.samplers,
    enc.gltfTextures,
    props.customBounds,
    options.includeLods !== false,
    bakedLod1Prims,
    collectLod1PropTex(bakedLod1Prims),
  );
  return { compiled, textures: collapsed.textures };
};
