import { propFaceBounds } from '../../../../compiler/structure/mesh/atlasTiles';
import type { StructureProduct } from '../../../../compiler/structure/contract';
import type { ProjectDocument, SceneNode } from '../../../../model';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset } from '../../../../model/texture';
import { compiledModelToProjectDocument } from '../../../../project/create';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import { compareText } from '@ashfox/internal-contracts';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMesh, GltfNode } from '../contract';
import type { GltfPrimitiveData } from '../contract';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { buildPropNode } from './propNode';
import { multiplyMat4, trsMat4 } from '../../../../math/affine';
import {
  gltfNodeGeometryRotation,
  primitiveDataForGltfNode,
  transformPrimitiveByWorldMat4,
} from '../mesh/transform';
import { computeWorldMatrices, restTranslation } from '../scene';
import { canonicalQuaternionFromEuler } from '../../../../model/transform';
import type { BakedStaticPropPrimitive } from './structureAtlas';
import { getModelMaterialIndex, type MaterialRegistry } from './structureMat';
import { computePositionsBounds, type PositionBounds } from '../mesh/binary';

const GLTF_UNIT_SCALE = 1 / 16;

interface StructurePropContext {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly matReg: MaterialRegistry;
  readonly writer: GltfBinaryWriter;
}

interface TexMeta {
  readonly tex: TextureAsset;
  readonly masked: boolean;
}

type TaggedPrimitive = GltfPrimitiveData & { readonly texMeta?: TexMeta };

const mergeMaterialGroup = (matKey: number, list: readonly TaggedPrimitive[]) => {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const hasUvs = list.every((p) => p.uvs !== undefined);
  for (const p of list) {
    const base = positions.length / 3;
    for (let i = 0; i < p.positions.length; i += 1) positions.push(p.positions[i]!);
    for (let i = 0; i < p.normals.length; i += 1) normals.push(p.normals[i]!);
    if (hasUvs && p.uvs) for (let i = 0; i < p.uvs.length; i += 1) uvs.push(p.uvs[i]!);
    for (let i = 0; i < p.indices.length; i += 1) indices.push(base + p.indices[i]!);
  }
  return {
    material: matKey >= 0 ? matKey : undefined,
    texMeta: list[0]?.texMeta,
    positions,
    normals,
    uvs: hasUvs ? uvs : undefined,
    indices,
  };
};

const mergeCustomByMaterial = (prims: readonly TaggedPrimitive[]) => {
  const byMat = new Map<number, TaggedPrimitive[]>();
  for (const p of prims) {
    const key = p.material ?? -1;
    const list = byMat.get(key) ?? [];
    list.push(p);
    byMat.set(key, list);
  }
  return [...byMat.entries()]
    .sort(([a], [b]) => a - b)
    .map(([matKey, list]) => mergeMaterialGroup(matKey, list));
};

const buildCustomMaterialMaps = (
  texRemap: ReadonlyMap<string, string>,
  ctx: StructurePropContext,
) => {
  const materialByTextureId = new Map<string, number>();
  const singleSidedMaterialByTextureId = new Map<string, number>();
  const texMetaByMat = new Map<number, TexMeta>();
  for (const [origId, remappedId] of texRemap) {
    const tex = ctx.textures[remappedId];
    if (!tex) continue;
    const matIdx = getModelMaterialIndex(ctx.matReg, tex, false);
    materialByTextureId.set(origId, matIdx);
    texMetaByMat.set(matIdx, { tex, masked: false });
    if (tex.renderSides === 'double') {
      const ssIdx = getModelMaterialIndex(ctx.matReg, tex, true);
      singleSidedMaterialByTextureId.set(origId, ssIdx);
      texMetaByMat.set(ssIdx, { tex, masked: true });
    }
  }
  return { materialByTextureId, singleSidedMaterialByTextureId, texMetaByMat };
};

const collectCustomModelPrimitives = (
  doc: ProjectDocument,
  texRemap: ReadonlyMap<string, string>,
  ctx: StructurePropContext,
): TaggedPrimitive[] => {
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const orderedNodes = Object.values(doc.scene.nodes)
    .filter((n) => visible.has(n.id))
    .sort((a, b) => compareText(a.id, b.id));
  const tMap = new Map<string, [number, number, number]>();
  const rMap = new Map<string, [number, number, number]>();
  const sMap = new Map<string, [number, number, number]>();
  for (const n of orderedNodes) {
    tMap.set(n.id, restTranslation(doc, n, GLTF_UNIT_SCALE));
    rMap.set(n.id, [...gltfNodeGeometryRotation(n)]);
    sMap.set(n.id, [...n.transform.scale]);
  }
  const worldMap = computeWorldMatrices(orderedNodes, tMap, rMap, sMap);
  const { texMetaByMat, ...maps } = buildCustomMaterialMaps(texRemap, ctx);
  const opts = {
    writer: ctx.writer,
    ...maps,
    unitScale: GLTF_UNIT_SCALE,
    cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(doc),
  };
  const collected: TaggedPrimitive[] = [];
  for (const node of orderedNodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const world = worldMap.get(node.id)!;
    for (const p of primitiveDataForGltfNode(doc, node, opts)) {
      const xf = transformPrimitiveByWorldMat4(p, world, null);
      const texMeta = p.material === undefined ? undefined : texMetaByMat.get(p.material);
      collected.push({ ...xf, ...(texMeta ? { texMeta } : {}) });
    }
  }
  return collected;
};

const bakeCustomModelMesh = (
  assetKey: string,
  model: CompiledModel,
  texRemap: ReadonlyMap<string, string>,
  ctx: StructurePropContext,
): { readonly mesh: GltfMesh; readonly bounds: PositionBounds } => {
  const doc = compiledModelToProjectDocument(model, {
    id: assetKey,
    name: assetKey,
    revision: 'prop-1',
    copyTextures: true,
  });
  const groups = mergeCustomByMaterial(collectCustomModelPrimitives(doc, texRemap, ctx));
  const bounds = computePositionsBounds(groups.map((g) => g.positions));
  const primitives = groups.map((g) =>
    compileQuantizedGltfPrimitive(
      ctx.writer,
      g.positions,
      g.normals,
      g.uvs,
      g.indices,
      bounds,
      (uvTx) =>
        uvTx && g.texMeta
          ? getModelMaterialIndex(ctx.matReg, g.texMeta.tex, g.texMeta.masked, uvTx)
          : g.material,
      undefined,
      (matIdx) => matIdx !== undefined && ctx.matReg.materials[matIdx]?.normalTexture !== undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      g.texMeta?.tex.pbr?.pomDepthM && g.uvs ? propFaceBounds(g.uvs, g.indices) : undefined,
    ),
  );
  return { mesh: { name: assetKey, primitives }, bounds };
};

interface PropInstanceGroup {
  readonly model: CompiledModel;
  readonly assetKey: string;
  readonly aliases: Set<string>;
  readonly group: StructureProduct['bakedMesh']['instances'][number][];
}

const buildStaticPropContext = (
  doc: ProjectDocument,
  orderedNodes: readonly SceneNode[],
  texRemap: ReadonlyMap<string, string>,
  textures: Readonly<Record<string, TextureAsset>>,
) => {
  const tMap = new Map<string, [number, number, number]>();
  const rMap = new Map<string, [number, number, number]>();
  const sMap = new Map<string, [number, number, number]>();
  for (const n of orderedNodes) {
    tMap.set(n.id, restTranslation(doc, n, GLTF_UNIT_SCALE));
    rMap.set(n.id, [...gltfNodeGeometryRotation(n)]);
    sMap.set(n.id, [n.transform.scale[0], n.transform.scale[1], n.transform.scale[2]]);
  }
  const worldMap = computeWorldMatrices(orderedNodes, tMap, rMap, sMap);
  const texList: TextureAsset[] = [];
  const matMap = new Map<string, number>();
  for (const [origId, remappedId] of texRemap) {
    const tex = textures[remappedId];
    if (!tex) continue;
    matMap.set(origId, texList.length);
    texList.push(tex);
  }
  return {
    worldMap,
    texList,
    opts: {
      writer: undefined as never,
      materialByTextureId: matMap,
      singleSidedMaterialByTextureId: matMap,
      unitScale: GLTF_UNIT_SCALE,
      cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(doc),
    },
  };
};

const propLayerForNode = (
  node: SceneNode,
  tex: TextureAsset | undefined,
): BakedStaticPropPrimitive['layer'] => {
  if (tex?.renderMode === 'emissive') return 'emissive';
  if (node.kind === 'plane' || tex?.renderSides === 'double') return 'cutout';
  return 'opaque';
};

const appendTransformedNodePrims = (
  doc: ProjectDocument,
  node: SceneNode,
  instMat: readonly number[],
  worldMap: ReadonlyMap<string, readonly number[]>,
  texList: readonly TextureAsset[],
  opts: ReturnType<typeof buildStaticPropContext>['opts'],
  out: BakedStaticPropPrimitive[],
): void => {
  const world = multiplyMat4(instMat, worldMap.get(node.id)!);
  for (const p of primitiveDataForGltfNode(doc, node, opts)) {
    const xf = transformPrimitiveByWorldMat4(p, world, null);
    const tex = p.material !== undefined ? texList[p.material] : undefined;
    out.push({
      layer: propLayerForNode(node, tex),
      ...(node.kind === 'plane' || tex?.renderSides === 'double' ? { masked: true } : {}),
      ...(tex ? { texture: tex } : {}),
      positions: xf.positions,
      normals: xf.normals,
      ...(xf.uvs ? { uvs: xf.uvs } : {}),
      indices: xf.indices,
    });
  }
};

const collectRawStaticPropPrimitives = (
  assetKey: string,
  model: CompiledModel,
  inst: StructureProduct['bakedMesh']['instances'][number],
  texRemap: ReadonlyMap<string, string>,
  textures: Readonly<Record<string, TextureAsset>>,
): BakedStaticPropPrimitive[] => {
  const doc = compiledModelToProjectDocument(model, {
    id: assetKey,
    name: assetKey,
    revision: 'prop-1',
    copyTextures: true,
  });
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const orderedNodes = Object.values(doc.scene.nodes)
    .filter((n) => visible.has(n.id))
    .sort((a, b) => compareText(a.id, b.id));
  const { worldMap, texList, opts } = buildStaticPropContext(doc, orderedNodes, texRemap, textures);
  const rq = inst.rotation
    ? canonicalQuaternionFromEuler([0, inst.rotation, 0])
    : ([0, 0, 0, 1] as const);
  const instMat = trsMat4([...inst.translation], rq, [1, 1, 1]);
  const out: BakedStaticPropPrimitive[] = [];
  for (const node of orderedNodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    appendTransformedNodePrims(doc, node, instMat, worldMap, texList, opts, out);
  }
  return out;
};

const collectLod1BakedStaticProps = (
  product: StructureProduct,
  bakedUniqueModels: ReadonlySet<CompiledModel>,
  modelTexRemap: ReadonlyMap<CompiledModel, ReadonlyMap<string, string>>,
  textures: Readonly<Record<string, TextureAsset>>,
): BakedStaticPropPrimitive[] => {
  const lod1 = product.lodLevels?.lod1;
  if (!lod1 || bakedUniqueModels.size === 0) return [];
  const out: BakedStaticPropPrimitive[] = [];
  for (const inst of lod1.instances) {
    const model = product.customModels[inst.assetKey];
    if (!model || !bakedUniqueModels.has(model)) continue;
    out.push(
      ...collectRawStaticPropPrimitives(
        inst.assetKey,
        model,
        inst,
        modelTexRemap.get(model)!,
        textures,
      ),
    );
  }
  return out;
};

const canBakeTexture = (t: TextureAsset) =>
  !t.metadata?.ashfoxUnlit &&
  !t.metadata?.ashfoxBlendMode &&
  (!t.renderMode || t.renderMode === 'default' || t.renderMode === 'emissive') &&
  (t.pbr?.normalScale ?? 1) === 1;

/** Partitions custom prop instances into baked unique static primitives and remaining instanced/dynamic groups. */
export const partitionStructureProps = (
  product: StructureProduct,
  modelTexRemap: ReadonlyMap<CompiledModel, ReadonlyMap<string, string>>,
  textures: Readonly<Record<string, TextureAsset>>,
  includeLods: boolean,
): {
  readonly furniturePrims: readonly BakedStaticPropPrimitive[];
  readonly bakedStaticPrims: readonly BakedStaticPropPrimitive[];
  readonly bakedLod1Prims: readonly BakedStaticPropPrimitive[];
  readonly propGroups: readonly PropInstanceGroup[];
} => {
  const byModel = new Map<CompiledModel, PropInstanceGroup>();
  for (const inst of product.bakedMesh.instances) {
    const model = product.customModels[inst.assetKey];
    if (!model) continue;
    let entry = byModel.get(model);
    if (!entry) {
      entry = { model, assetKey: inst.assetKey, aliases: new Set(), group: [] };
      byModel.set(model, entry);
    }
    entry.aliases.add(inst.assetKey);
    entry.group.push(inst);
  }
  const bakedStaticPrims: BakedStaticPropPrimitive[] = [];
  const furniturePrims: BakedStaticPropPrimitive[] = [];
  const furniture = new Set(
    product.grid.interiors?.flatMap((room) => room.custom_mounts.map((m) => m.asset_alias)),
  );
  const bakedUniqueModels = new Set<CompiledModel>();
  const propGroups: PropInstanceGroup[] = [];
  for (const entry of byModel.values()) {
    const isStaticUnique =
      entry.group.length === 1 &&
      Object.values(entry.model.textures).every(canBakeTexture) &&
      Object.keys(entry.model.animations).length === 0;
    if (isStaticUnique) {
      bakedUniqueModels.add(entry.model);
      const destination = furniture.has(entry.assetKey) ? furniturePrims : bakedStaticPrims;
      destination.push(
        ...collectRawStaticPropPrimitives(
          entry.assetKey,
          entry.model,
          entry.group[0]!,
          modelTexRemap.get(entry.model)!,
          textures,
        ),
      );
    } else {
      propGroups.push(entry);
    }
  }
  const bakedLod1Prims = includeLods
    ? collectLod1BakedStaticProps(product, bakedUniqueModels, modelTexRemap, textures)
    : [];
  return { furniturePrims, bakedStaticPrims, bakedLod1Prims, propGroups };
};

/** Bakes and instances remaining custom structure prop models into glTF meshes and nodes. */
export const appendCustomInstances = (
  propGroups: readonly PropInstanceGroup[],
  modelTexRemap: ReadonlyMap<CompiledModel, ReadonlyMap<string, string>>,
  ctx: StructurePropContext,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
): {
  readonly customBounds: ReadonlyMap<string, PositionBounds>;
  readonly usesGpuInstancing: boolean;
} => {
  const customBounds = new Map<string, PositionBounds>();
  let usesGpuInstancing = false;
  for (const { model, assetKey, aliases, group } of propGroups) {
    const baked = bakeCustomModelMesh(assetKey, model, modelTexRemap.get(model)!, ctx);
    if (baked.mesh.primitives.length === 0) continue;
    for (const alias of aliases) customBounds.set(alias, baked.bounds);
    const meshIdx = meshes.length;
    meshes.push(baked.mesh);
    children.push(nodes.length);
    const name = group.length >= 2 ? `props_${assetKey}` : `prop_${children.length}`;
    const built = buildPropNode(name, meshIdx, baked.bounds, group, ctx.writer);
    if (built.instanced) usesGpuInstancing = true;
    nodes.push(built.node);
  }
  return { customBounds, usesGpuInstancing };
};
