import { propFaceBounds } from '../../../../compiler/structure/mesh/atlasTiles';
import type { StructureProduct } from '../../../../compiler/structure/contract';
import { collectAnimatedNodeIds, type ProjectDocument, type SceneNode } from '../../../../model';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset } from '../../../../model/texture';
import { compiledModelToProjectDocument } from '../../../../project/create';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import { compareText } from '@ashfox/internal-contracts';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfAnimation, GltfMesh, GltfNode, GltfSkin } from '../contract';
import type { GltfPrimitiveData } from '../contract';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { buildPropNode } from './propNode';
import { compileMergedModelGltf } from '../mesh/rigid';
import { multiplyMat4, trsMat4 } from '../../../../math/affine';
import { primitiveDataForGltfNode, transformPrimitiveByWorldMat4 } from '../mesh/transform';
import { gltfValidationTarget, validateExportTarget } from '../../../targetValidate';
import { compileGltfAnimations } from '../animation/animation';
import { buildRestMaps, computeRestWorldMatrices } from '../scene';
import { canonicalQuaternionFromEuler } from '../../../../model/transform';
import type { BakedStaticPropPrimitive } from './structureAtlas';
import { getModelMaterialIndex, type MaterialRegistry } from './structureMat';
import { computePositionsBounds, type PositionBounds } from '../mesh/binary';

const GLTF_UNIT_SCALE = 1 / 16;

interface StructurePropContext {
  readonly animations: GltfAnimation[];
  readonly skins: GltfSkin[];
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
  animated: ReadonlySet<string>,
  texRemap: ReadonlyMap<string, string>,
  ctx: StructurePropContext,
) => {
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const orderedNodes = Object.values(doc.scene.nodes)
    .filter((n) => visible.has(n.id))
    .sort((a, b) => compareText(a.id, b.id));
  const worldMap = computeRestWorldMatrices(orderedNodes, doc, GLTF_UNIT_SCALE);
  const { texMetaByMat, ...maps } = buildCustomMaterialMaps(texRemap, ctx);
  const opts = {
    writer: ctx.writer,
    ...maps,
    normalMaterialIndices: new Set(
      [...texMetaByMat.keys()].filter((i) => ctx.matReg.materials[i]?.normalTexture !== undefined),
    ),
    unitScale: GLTF_UNIT_SCALE,
    cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(doc),
  };
  const still: TaggedPrimitive[] = [];
  const moving: SceneNode[] = [];
  for (const node of orderedNodes) {
    let joint: string | null = node.id;
    while (joint && !animated.has(joint)) joint = doc.scene.nodes[joint]!.parentId;
    if (joint) {
      moving.push(node);
      continue;
    }
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const world = worldMap.get(node.id)!;
    for (const p of primitiveDataForGltfNode(doc, node, opts)) {
      const xf = transformPrimitiveByWorldMat4(p, world, null);
      const texMeta = p.material === undefined ? undefined : texMetaByMat.get(p.material);
      still.push({ ...xf, ...(texMeta ? { texMeta } : {}) });
    }
  }
  return { still, moving, orderedNodes, animated, worldMap, opts };
};

const bakeCustomModelMesh = (
  assetKey: string,
  parts: TaggedPrimitive[],
  ctx: StructurePropContext,
) => {
  const groups = mergeCustomByMaterial(parts);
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
  readonly animated: ReadonlySet<string>;
  readonly model: CompiledModel;
  readonly assetKey: string;
  readonly aliases: Set<string>;
  readonly enabled: boolean;
  readonly group: StructureProduct['bakedMesh']['instances'][number][];
}

const buildStaticPropContext = (
  doc: ProjectDocument,
  orderedNodes: readonly SceneNode[],
  texRemap: ReadonlyMap<string, string>,
  textures: Readonly<Record<string, TextureAsset>>,
) => {
  const worldMap = computeRestWorldMatrices(orderedNodes, doc, GLTF_UNIT_SCALE);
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
  const off = new Set(
    product.grid.interiors?.flatMap((room) =>
      (room.input.props ?? []).flatMap(({ asset_alias, profile }) =>
        asset_alias &&
        profile?.sockets.some(
          (a) => a.schema === 'std.toggle_light' && a.props.default_on === false,
        )
          ? [product.customModels[asset_alias]]
          : [],
      ),
    ),
  );
  const byModel = new Map<CompiledModel, PropInstanceGroup>();
  for (const inst of product.bakedMesh.instances) {
    const model = product.customModels[inst.assetKey];
    if (!model) continue;
    let entry = byModel.get(model);
    if (!entry) {
      entry = {
        model,
        assetKey: inst.assetKey,
        enabled: !off.has(model),
        animated: collectAnimatedNodeIds(model, true),
        aliases: new Set(),
        group: [],
      };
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
      entry.animated.size === 0;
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
      if (entry.animated.size) bakedUniqueModels.add(entry.model);
      propGroups.push(entry);
    }
  }
  const bakedLod1Prims = includeLods
    ? collectLod1BakedStaticProps(product, bakedUniqueModels, modelTexRemap, textures)
    : [];
  return { furniturePrims, bakedStaticPrims, bakedLod1Prims, propGroups };
};

const propExtras = (extras: GltfAnimation['extras'], prefix: string) =>
  extras && {
    ...extras,
    ashfoxActions: extras.ashfoxActions?.map((action) => prefix + '_' + action),
  };

/** Each occurrence has local pivots. Only the channel bindings vary, never the samplers or geometry. */
const appendMotion = (
  doc: ProjectDocument,
  {
    orderedNodes,
    animated,
    moving,
    worldMap,
    opts,
  }: ReturnType<typeof collectCustomModelPrimitives>,
  { group, enabled }: PropInstanceGroup,
  ctx: StructurePropContext,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
) => {
  const kept = new Set<string>();
  for (const node of moving) {
    if (node.kind !== 'bone' && !animated.has(node.id)) continue;
    let at: string | null = node.id;
    while (at && !kept.has(at)) {
      kept.add(at);
      at = doc.scene.nodes[at]!.parentId;
    }
  }
  const joints = orderedNodes.filter((n) => kept.has(n.id));
  const rest = buildRestMaps(orderedNodes, doc, GLTF_UNIT_SCALE);
  const nodeIndexById = new Map(joints.map((n, i) => [n.id, i]));
  const clips = compileGltfAnimations(doc, {
    ...rest,
    writer: ctx.writer,
    nodeIndexById,
    unitScale: GLTF_UNIT_SCALE,
  });
  const prefix = 'prop_' + nodes.length;
  const templates: GltfNode[] = joints.map(({ id }) => ({
    translation: rest.restTranslationById.get(id)!,
    rotation: canonicalQuaternionFromEuler(rest.restRotationById.get(id)!),
    scale: rest.restScaleById.get(id)!,
  }));
  const roots: number[] = [];
  joints.forEach(({ parentId }, i) => {
    if (parentId) (templates[nodeIndexById.get(parentId)!]!.children ??= []).push(i);
    else roots.push(i);
  });
  const merged = compileMergedModelGltf(doc, moving, worldMap, nodeIndexById, animated, opts);
  const meshOffset = meshes.length;
  meshes.push(...merged.meshes);
  const [single] = clips.length === 1 ? clips : [];
  const playback =
    enabled && single?.extras
      ? {
          ashfoxProp: {
            clip: ctx.animations.length,
            duration: single.extras.ashfoxDurationSeconds,
            looping: single.extras.ashfoxLoop === 'loop',
          },
        }
      : {};
  const offsets = group.map((inst, i) => {
    const offset = nodes.length + 1;
    const name = prefix + '_' + i;
    const placement = inst.occurrence ?? name;
    children.push(nodes.length);
    nodes.push({
      name,
      extras: { ashfoxId: placement, ...playback },
      translation: [...inst.translation],
      rotation: canonicalQuaternionFromEuler([0, inst.rotation, 0]),
      children: roots.map((r) => offset + r),
    });
    templates.forEach((n, j) =>
      nodes.push({
        ...n,
        name: name + '_' + j,
        extras: { ashfoxId: placement + ':' + joints[j]!.id },
        ...(n.children ? { children: n.children.map((c) => offset + c) } : {}),
      }),
    );
    const skinOffset = ctx.skins.length;
    for (const skin of merged.skins)
      ctx.skins.push({
        ...skin,
        joints: skin.joints.map((j) => offset + j),
        skeleton: skin.skeleton === undefined ? offset - 1 : offset + skin.skeleton,
      });
    for (const node of merged.meshNodes)
      nodes.push({
        ...node,
        name: name + '_mesh',
        mesh: meshOffset + node.mesh!,
        skin: skinOffset + node.skin!,
      });
    return offset;
  });
  for (const clip of clips)
    ctx.animations.push({
      ...clip,
      name: prefix + '_' + clip.name,
      extras: propExtras(clip.extras, prefix),
      channels: offsets.flatMap((offset) =>
        clip.channels.map(({ sampler, target }) => ({
          sampler,
          target: { ...target, node: offset + target.node },
        })),
      ),
    });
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
  for (const entry of propGroups) {
    const { model, assetKey, aliases, group } = entry;
    const original = compiledModelToProjectDocument(model, {
      id: assetKey,
      name: assetKey,
      revision: 'prop-1',
      copyTextures: true,
    });
    const doc = entry.animated.size
      ? validateExportTarget(original, { target: 'glb', modelPath: 'prop' }, gltfValidationTarget)
          .validation.document
      : original;
    const parts = collectCustomModelPrimitives(doc, entry.animated, modelTexRemap.get(model)!, ctx);
    const { still, animated } = parts;
    if (animated.size) appendMotion(doc, parts, entry, ctx, meshes, nodes, children);
    if (!still?.length) continue;
    const baked = bakeCustomModelMesh(animated.size ? assetKey + '_still' : assetKey, still, ctx);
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
