import type { ResolvedCamera } from '../../../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../../../packages/library/sdk/spec/look';
import { analyzeProjectAnimationCapabilities } from '../../../../animation/capability/project';
import { canonicalJsonString } from '../../../../canonicalJson';
import { structureFaceSampler } from '../../../../compiler/structure/mesh/lighting';
import type {
  StructureBakedBatch,
  StructureProduct,
} from '../../../../compiler/structure/contract';
import {
  prepareStructureLightBake,
  type StructureBatchLight,
} from '../../../../compiler/structure/mesh/lightBake';
import type { ProjectDocument } from '../../../../model';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset } from '../../../../model/texture';
import type { AssetBuildIdentity } from '../../../../project/asset';
import { createProjectDocument } from '../../../../project/create';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  type Sha256Digest,
} from '../../../../project/workspace';
import { computeEntryBuildKey } from '../../../../project/workspace/hash';
import { sha256Digest } from '../../../../provenance/digest';
import { compareText } from '@ashfox/internal-contracts';
import { adaptProjectForExport } from '../../../adapter';
import { assertExportBundleMatchesPreset } from '../../../targetPlan';
import type { BlobResolver, ExportBundle } from '../../../contract';
import {
  canonicalTextureBytes,
  createCompactJsonExportFile,
  createExportBundle,
} from '../../../bundle';
import { gltfValidationTarget, validateExportTarget } from '../../../targetValidate';
import { computePositionsBounds, GltfBinaryWriter, type PositionBounds } from '../mesh/binary';
import { glbBundleContent, withCameraExtras, withLookExtras } from '../gltfDocument';
import { bindMaterialImages } from '../material/textureCompile';
import { exportValidatedGltf } from '../exporter';
import type {
  BoundGltf,
  CompiledGltf,
  GltfImage,
  GltfMesh,
  GltfNode,
  GltfSampler,
  GltfTexture,
} from '../contract';
import { appendHooksToGltfDocument } from '../hooksEmit';
import { attachStructureLods } from '../lod/lodEmit';
import { encodeOrderedGltfTextures as encodeGltfTextures } from '../lod/lodMat';
import { finalizeGlbSync } from '../mesh/glb';
import { compressGltfWithMeshopt, waitForMeshoptEncoder } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
import { collapseStructureBatches, type BakedStaticPropPrimitive } from './structureAtlas';
import {
  collectUsedTextures,
  createMaterialRegistry,
  getFoliageMaterialIndex,
  getLayerMaterialIndex,
  type MaterialRegistry,
} from './structureMat';
import { appendCustomInstances, partitionStructureProps } from './structureProps';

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
    const light = ctx.sampleLight(batch);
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
      light.st,
      pomBounds,
      faces?.faceEdge,
      faces?.faceSt,
      1,
      light.lamps,
    );
  });
  return { mesh: { name: foliage ? `${id}_leaves` : `${id}_voxels`, primitives }, bounds };
};

interface BuiltStructureGltf {
  readonly compiled: BoundGltf;
  readonly textures: Readonly<Record<string, TextureAsset>>;
}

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
  const base = ctx.writer.assembleDocument({
    name: product.id,
    nodes,
    meshes,
    ...(ordered.length > 0
      ? { images, samplers, textures: gltfTextures, materials: ctx.matReg.materials }
      : {}),
    usesTextureTransform: ctx.matReg.usesTextureTransform,
    usesGpuInstancing: ctx.usesGpuInstancing,
  });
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
  const passes: readonly [boolean, string, GltfNode['extras']][] = [
    [
      false,
      `${id}_mesh`,
      shell
        ? { ashfoxRole: 'structure_shell' as const, ashfoxCastShadow: true }
        : { ashfoxCastShadow: false },
    ],
    [true, `${id}_leaves`, { ashfoxRole: 'leaf_block' as const, ashfoxCastShadow: true }],
  ];
  for (const [foliage, name, extras] of passes) {
    const compiled = compileBakedVoxelMesh(
      id,
      batches.filter((b) => Boolean(b.isFoliage) === foliage),
      ctx,
      foliage,
    );
    if (!compiled) continue;
    const mesh = meshes.push({ ...compiled.mesh, extras }) - 1;
    children.push(
      nodes.push({
        name,
        mesh,
        translation: [...compiled.bounds.center],
        scale: [...compiled.bounds.halfExtent],
        extras,
      }) - 1,
    );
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

type StructureExportScope = 'full' | 'exterior' | 'interior';

const hasActiveBatches = (batches: readonly StructureBakedBatch[]): boolean =>
  batches.some((b) => b.indices.length > 0 && b.positions.length > 0);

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
  scope: StructureExportScope,
) => {
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [
    scope === 'exterior'
      ? { name: productId, extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true } }
      : { name: productId },
  ];
  const children: number[] = [];
  if (scope !== 'interior') {
    emitStaticMesh(productId, shellBatches, ctx, meshes, nodes, children, true);
  }
  let customBounds: ReadonlyMap<string, PositionBounds> = new Map();
  if (scope !== 'exterior') {
    const propChildren: number[] = [];
    emitStaticMesh(productId + '_interior', interiorBatches, ctx, meshes, nodes, propChildren);
    emitStaticMesh(productId + '_furniture', furnitureBatches, ctx, meshes, nodes, propChildren);
    const props = appendCustomInstances(
      propGroups,
      modelTexRemap,
      ctx,
      meshes,
      nodes,
      propChildren,
    );
    attachInteriorPropsNode(productId, nodes, children, propChildren);
    ctx.usesGpuInstancing = props.usesGpuInstancing;
    customBounds = props.customBounds;
  }
  if (children.length > 0) nodes[0]!.children = children;
  return { meshes, nodes, customBounds };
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

const prepareStructureRenderData = (product: StructureProduct, includeLods: boolean) => {
  const { textures: rawTextures, modelTexRemap } = collectUsedTextures(product);
  const partition = partitionStructureProps(product, modelTexRemap, rawTextures, includeLods);
  const collapsed = collapseStructureShellAndInterior(product, rawTextures, partition);
  return { modelTexRemap, partition, collapsed };
};

const emitStructurePart = (
  product: StructureProduct,
  prepared: ReturnType<typeof prepareStructureRenderData>,
  scope: StructureExportScope,
  includeLods: boolean,
): BuiltStructureGltf | null => {
  const { modelTexRemap, partition, collapsed } = prepared;
  const includeExterior = scope !== 'interior';
  const includeInterior = scope !== 'exterior';
  const propGroups = includeInterior ? partition.propGroups : [];
  if (
    scope === 'interior' &&
    !hasActiveBatches(collapsed.interiorBatches) &&
    !hasActiveBatches(collapsed.furnitureBatches) &&
    propGroups.length === 0
  ) {
    return null;
  }
  const batches = [
    ...(includeExterior ? collapsed.shellBatches : []),
    ...(includeInterior ? collapsed.interiorBatches : []),
    ...(includeInterior ? collapsed.furnitureBatches : []),
  ];
  const writer = new GltfBinaryWriter({ deferVertexCache: true });
  const ordered = collectOrderedStructureTextures(
    batches,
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
  const scene = emitStructureSceneGraph(
    product.id,
    collapsed,
    propGroups,
    modelTexRemap,
    ctx,
    scope,
  );
  if (scope === 'interior' && !scene.nodes[0]?.children?.length) return null;
  const compiledResult =
    scope === 'interior'
      ? {
          ...ctx.writer.assembleDocument({
            name: product.id,
            nodes: scene.nodes,
            meshes: scene.meshes,
            ...(ordered.length > 0
              ? {
                  images: enc.images,
                  samplers: enc.samplers,
                  textures: enc.gltfTextures,
                  materials: ctx.matReg.materials,
                }
              : {}),
            usesTextureTransform: ctx.matReg.usesTextureTransform,
            usesGpuInstancing: ctx.usesGpuInstancing,
          }),
          additionalTextures: new Map<number, TextureAsset>(),
        }
      : finalizeBuiltStructureGltf(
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
          partition.bakedLod1Prims,
          collectLod1PropTex(partition.bakedLod1Prims),
        );
  const { additionalTextures, ...compiled } = compiledResult;
  const { groups } = ctx.sampleLight;
  const root = compiled.document.nodes[compiled.document.scenes[0]!.nodes![0]!]!;
  if (groups.length > 0) root.extras = { ...root.extras, ashfoxLamps: groups };
  const sources = new Map(additionalTextures);
  for (const texture of ordered) sources.set(enc.texIndexById.get(texture.id)!, texture);
  return bindStructureTextures(compiled, sources);
};

/** Builds a glTF document, binary buffer, and texture map for a compiled structure product. */
const buildStructureGltf = (
  product: StructureProduct,
  options: { readonly includeLods?: boolean } = {},
): BuiltStructureGltf => {
  const includeLods = options.includeLods !== false;
  return emitStructurePart(
    product,
    prepareStructureRenderData(product, includeLods),
    'full',
    includeLods,
  )!;
};

interface StructureGltfOptions {
  readonly includeLods?: boolean;
  readonly camera?: ResolvedCamera;
  readonly look?: ResolvedLook;
}

export interface StructureGlbParts {
  readonly exterior: Uint8Array;
  readonly interior?: Uint8Array;
}

/** Source identity of one structure entry; the engine derives the rest of its lineage. */
export interface StructureBuildSource {
  readonly packageName: string;
  readonly entryName: string;
  readonly path: string;
  readonly closureHash: Sha256Digest;
}

const finalizeBuiltPart = (
  compiled: CompiledGltf,
  options: StructureGltfOptions,
  withExtras: boolean,
): Uint8Array =>
  finalizeGlbSync({
    ...compiled,
    document: withExtras
      ? withLookExtras(withCameraExtras(compiled.document, options.camera), options.look)
      : compiled.document,
  });

export const buildStructureGlbBytes = (
  product: StructureProduct,
  options: StructureGltfOptions = {},
): Uint8Array => {
  const { compiled } = buildStructureGltf(product, { includeLods: options.includeLods });
  return finalizeBuiltPart(compiled, options, true);
};

/** Emits keyed exterior and optional interior GLBs directly from typed nodes before serialization. */
export const buildStructureGlbParts = (
  product: StructureProduct,
  options: StructureGltfOptions = {},
): StructureGlbParts => {
  const includeLods = options.includeLods !== false;
  const prepared = prepareStructureRenderData(product, includeLods);
  const exterior = emitStructurePart(product, prepared, 'exterior', includeLods)!;
  const interior = emitStructurePart(product, prepared, 'interior', false);
  return {
    exterior: finalizeBuiltPart(exterior.compiled, options, true),
    ...(interior ? { interior: finalizeBuiltPart(interior.compiled, options, false) } : {}),
  };
};

/** Emits meshopt-compressed exterior and optional interior GLBs directly from typed nodes. */
export const exportStructureGlbParts = async (
  product: StructureProduct,
  options: StructureGltfOptions = {},
): Promise<StructureGlbParts> => {
  await waitForMeshoptEncoder();
  const includeLods = options.includeLods !== false;
  const prepared = prepareStructureRenderData(product, includeLods);
  const exterior = emitStructurePart(product, prepared, 'exterior', includeLods)!;
  const interior = emitStructurePart(product, prepared, 'interior', false);
  return {
    exterior: finalizeBuiltPart(await compressGltfWithMeshopt(exterior.compiled), options, true),
    ...(interior
      ? {
          interior: finalizeBuiltPart(
            await compressGltfWithMeshopt(interior.compiled),
            options,
            false,
          ),
        }
      : {}),
  };
};

const assertMatchingAliases = (
  document: ProjectDocument,
  group: readonly [TextureAsset, ...TextureAsset[]],
  bytes: Uint8Array,
  bucket: string,
  key: string,
): void => {
  for (let i = 1; i < group.length; i += 1) {
    const other = canonicalTextureBytes(document, group[i]!);
    if (bytes.length !== other.length || bytes.some((b, off) => b !== other[off])) {
      throw new Error(
        `Conflicting structure textures "${group[0].id}" and "${group[i]!.id}" at ${bucket}/${key}.`,
      );
    }
  }
};

const structureBlobResolver = (document: ProjectDocument): BlobResolver => {
  const buckets = new Map<string, Map<string, [TextureAsset, ...TextureAsset[]]>>();
  for (const texture of Object.values(document.textures)) {
    const { bucket, key } = texture.source;
    const entries = buckets.get(bucket) ?? new Map<string, [TextureAsset, ...TextureAsset[]]>();
    buckets.set(bucket, entries);
    const group = entries.get(key);
    if (group) group.push(texture);
    else entries.set(key, [texture]);
  }
  const shared = new Map<TextureAsset, Uint8Array>();
  return async ({ bucket, key }) => {
    const group = buckets.get(bucket)?.get(key);
    if (!group) return null;
    const first = group[0];
    const cached = shared.get(first);
    if (cached) return { bytes: cached, contentType: 'image/png' };
    const bytes = canonicalTextureBytes(document, first);
    assertMatchingAliases(document, group, bytes, bucket, key);
    if (group.length > 1) shared.set(first, bytes);
    return { bytes, contentType: 'image/png' };
  };
};

export async function exportStructureGltfResolved(
  input: StructureProduct | ProjectDocument,
  modelPath: string,
  source: StructureBuildSource,
  options: StructureGltfOptions = {},
): Promise<ExportBundle> {
  const { packageName, entryName, path, closureHash } = source;
  if (typeof closureHash !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(closureHash)) {
    throw new Error(`Structure closureHash must be a sha256 digest: ${closureHash}`);
  }
  const identity: Omit<AssetBuildIdentity, 'productHash'> = {
    packageName,
    entryName,
    path,
    workspaceHash: closureHash,
    closureHash,
    buildKey: computeEntryBuildKey(closureHash),
    compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  };
  if ('bakedMesh' in input && 'playableMeta' in input) {
    await waitForMeshoptEncoder();
    const { camera, look } = structuredClone({ camera: options.camera, look: options.look });
    const { compiled, textures } = buildStructureGltf(input, { includeLods: options.includeLods });
    const docStub = createProjectDocument({
      id: input.id,
      name: input.id,
      revision: input.document.revision,
      createdAt: input.document.createdAt,
    });
    const adapted = adaptProjectForExport(
      { ...docStub, settings: input.document.settings, textures },
      { target: 'glb', modelPath },
    );
    const metaFile = createCompactJsonExportFile(
      'manifest',
      `${modelPath}.structure.json`,
      input.playableMeta,
    );
    const finalGltf = await compressGltfWithMeshopt(compiled);
    const content = glbBundleContent(
      modelPath,
      {
        document: withLookExtras(withCameraExtras(finalGltf.document, camera), look),
        binary: finalGltf.binary,
        imageBindings: compiled.imageBindings,
        materialByTextureId: compiled.materialByTextureId,
      },
      [metaFile],
    );
    const bundle = createExportBundle(
      adapted,
      { ...identity, productHash: content.files[0].digest() as Sha256Digest },
      [],
      content,
      analyzeProjectAnimationCapabilities(adapted, adapted.formatProfile.id),
    );
    assertExportBundleMatchesPreset('glb', bundle);
    return bundle;
  }
  const { canonical, validation } = validateExportTarget(
    input,
    { target: 'glb', modelPath },
    {
      ...gltfValidationTarget,
      snapshot: { path: 'structure.document', errorMessage: 'Structure document snapshot failed.' },
    },
  );
  return exportValidatedGltf(
    validation,
    { ...identity, productHash: sha256Digest(canonicalJsonString(canonical)) as Sha256Digest },
    {
      includeLods: options.includeLods,
      camera: options.camera,
      look: options.look,
      resolveBlob: structureBlobResolver(canonical),
    },
  );
}
