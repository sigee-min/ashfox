import { modelFrame } from '../../../../compiler/world/modelFrame';
import {
  structureFaceSampler,
  type SurfaceContact,
} from '../../../../compiler/structure/mesh/surfaceFaces';
/**
 * Canonical `CompiledModel` -> world scatter `PropGeometry` compiler.
 *
 * Flattens any compiled `.ashfox` model in rest pose into deterministic meter-space
 * `{ solid, emissive?, bounds }` geometry bound to chunk terrain atlas `PropSurfaceRole`
 * tiles (1 shared `world_scatter` material, 1 shared `world_scatter_emissive` material,
 * zero embedded prop PNGs) with `WeakMap` memoization.
 */
import { surfaceOf } from '../../../../compiler/surface/surfaceLookup';
import {
  appendDemotedFullBatch,
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
  readableMeshBatch,
} from '../../../../compiler/structure/mesh/atlasDemote';
import { buildStructureDraft } from '../../../../compiler/structure/mesh/greedyMesh';
import { computeStructureLighting } from '../../../../compiler/structure/mesh/lighting';
import { describeBlockState } from '../../../../compiler/structure/tiles/blocks';
import type { WorldStructureRef } from '../../../../compiler/world/contract';
import { clamp, compareText } from '@ashfox/internal-contracts';
import type { ProjectDocument, SceneNode } from '../../../../model';
import type { CompiledModel } from '../../../../model/compiled';
import type { TextureAsset, TexturePbrMapRaster } from '../../../../model/texture';
import { compiledModelToProjectDocument } from '../../../../project/create';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import {
  createSrgbTexelAverage,
  linearFactor,
  type LinearRgb,
} from '../../../../textures/colorSpace';
import {
  rasterizeTexture,
  type CanonicalTextureRaster,
} from '../../../../textures/textureRecipe/raster';
import {
  createVertexColorWriter,
  type LinearVertexColors,
  type VertexColorWriter,
} from '../../../../textures/vertexColor';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import type { GltfPrimitiveData } from '../data';
import { GltfBinaryWriter } from '../mesh/binary';
import {
  gltfNodeGeometryRotation,
  primitiveDataForGltfNode,
  transformPrimitiveByWorldMat4,
} from '../mesh/transform';
import { computeWorldMatrices, restTranslation } from '../scene';

import type { PropSurfaceRole } from './worldAtlasPbr';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';

export interface PropGeometry {
  readonly faces?: { readonly edge: readonly number[]; readonly st: readonly number[] };
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly roles: readonly string[];
  readonly colors: LinearVertexColors;
  readonly indices: readonly number[];
}

/** Axis-aligned bounds in metres relative to the placement origin. */
export interface PropBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

/** Flattened scatter geometry for a compiled model or structure. */
export interface ModelPropBundle {
  readonly solid: PropGeometry;
  readonly emissive?: PropGeometry;
  readonly bounds: PropBounds;
}

interface PropDraft {
  readonly edge: number[];
  readonly st: number[];
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly roles: string[];
  readonly colors: VertexColorWriter;
  readonly indices: number[];
}

interface FlattenedPrim {
  readonly prim: GltfPrimitiveData;
  readonly tex: TextureAsset | undefined;
  readonly emissive: boolean;
}

type PropRaster = CanonicalTextureRaster | TexturePbrMapRaster;

interface RasterSampleCache {
  readonly rasterize: (tex: TextureAsset) => PropRaster;
  readonly rasters: Map<string, PropRaster>;
}

const DEFAULT_ALBEDO: LinearRgb = linearFactor(0.75, 0.75, 0.75);
const ATLAS_TILE_INSET = 0.51 / TERRAIN_TILE_PX;
const bundleCache = new WeakMap<CompiledModel, ModelPropBundle>();

const createDraft = (): PropDraft => ({
  edge: [],
  st: [],
  positions: [],
  normals: [],
  uvs: [],
  roles: [],
  colors: createVertexColorWriter(4),
  indices: [],
});

const finishDraft = (draft: PropDraft): PropGeometry => ({
  ...(draft.edge.length ? { faces: { edge: draft.edge, st: draft.st } } : {}),
  positions: draft.positions,
  normals: draft.normals,
  uvs: draft.uvs,
  roles: draft.roles,
  colors: draft.colors.finish(),
  indices: draft.indices,
});

const collectVisibleNodes = (doc: ProjectDocument): SceneNode[] => {
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const childrenByParent = new Map<string, string[]>();
  for (const node of Object.values(doc.scene.nodes)) {
    if (node.parentId === null) continue;
    const list = childrenByParent.get(node.parentId);
    if (list) list.push(node.id);
    else childrenByParent.set(node.parentId, [node.id]);
  }
  const ordered: SceneNode[] = [];
  const visit = (id: string): void => {
    const node = doc.scene.nodes[id];
    if (!node || !visible.has(id)) return;
    ordered.push(node);
    const children = [...(childrenByParent.get(id) ?? [])].sort(compareText);
    for (const childId of children) visit(childId);
  };
  for (const rootId of [...doc.scene.roots].sort(compareText)) visit(rootId);
  return ordered;
};

const isEmissivePrimitive = (node: SceneNode, tex: TextureAsset | undefined): boolean =>
  tex?.renderMode === 'emissive' || (node.kind === 'cube' && (node.lightEmission ?? 0) > 0);

const collectFlattenedPrimitives = (
  doc: ProjectDocument,
  model: CompiledModel,
): FlattenedPrim[] => {
  const ordered = collectVisibleNodes(doc);
  const unitScale = 1 / model.textureDensity;
  const tMap = new Map<string, [number, number, number]>();
  const rMap = new Map<string, [number, number, number]>();
  const sMap = new Map<string, [number, number, number]>();
  for (const node of ordered) {
    tMap.set(node.id, restTranslation(doc, node, unitScale));
    rMap.set(node.id, [...gltfNodeGeometryRotation(node)]);
    sMap.set(node.id, [node.transform.scale[0], node.transform.scale[1], node.transform.scale[2]]);
  }
  const worldMap = computeWorldMatrices(ordered, tMap, rMap, sMap);
  const texList: TextureAsset[] = [];
  const matByTex = new Map<string, number>();
  for (const id of Object.keys(model.textures).sort(compareText)) {
    const tex = model.textures[id];
    if (!tex) continue;
    matByTex.set(id, texList.length);
    texList.push(tex);
  }
  const opts = {
    writer: new GltfBinaryWriter(),
    materialByTextureId: matByTex,
    singleSidedMaterialByTextureId: matByTex,
    unitScale,
    cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(doc),
  };
  const out: FlattenedPrim[] = [];
  for (const node of ordered) {
    const world = worldMap.get(node.id);
    if (!world) continue;
    for (const raw of primitiveDataForGltfNode(doc, node, opts)) {
      const prim = transformPrimitiveByWorldMat4(raw, world, null);
      const tex = raw.material !== undefined ? texList[raw.material] : undefined;
      out.push({ prim, tex, emissive: isEmissivePrimitive(node, tex) });
    }
  }
  return out;
};

const expandBoundsFromPositions = (
  positions: ArrayLike<number>,
  lo: [number, number, number],
  hi: [number, number, number],
): void => {
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    lo[0] = Math.min(lo[0], x);
    lo[1] = Math.min(lo[1], y);
    lo[2] = Math.min(lo[2], z);
    hi[0] = Math.max(hi[0], x);
    hi[1] = Math.max(hi[1], y);
    hi[2] = Math.max(hi[2], z);
  }
};

const computePropBounds = (
  prims: readonly FlattenedPrim[],
  yOffset: number,
): { readonly yOffset: number; readonly bounds: PropBounds } => {
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const { prim } of prims) expandBoundsFromPositions(prim.positions, lo, hi);
  if (!Number.isFinite(lo[1])) {
    return { yOffset: 0, bounds: { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] } };
  }

  const maxGroundedY = hi[1] + yOffset;
  return {
    yOffset,
    bounds: {
      min: [lo[0], lo[1] + yOffset, lo[2]],
      max: [hi[0], maxGroundedY, hi[2]],
      size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]],
    },
  };
};

const getRaster = (cache: RasterSampleCache, tex: TextureAsset): PropRaster => {
  const existing = cache.rasters.get(tex.id);
  if (existing) return existing;
  const raster = cache.rasterize(tex);
  cache.rasters.set(tex.id, raster);
  return raster;
};

const texelIndex = (u: number, v: number, width: number, height: number): number => {
  const px = clamp(Math.floor(clamp(u, 0, 1) * width), 0, width - 1);
  const py = clamp(Math.floor(clamp(v, 0, 1) * height), 0, height - 1);
  return (py * width + px) * 4;
};

const addTexelSample = (
  avg: ReturnType<typeof createSrgbTexelAverage>,
  raster: PropRaster,
  u: number,
  v: number,
): void => {
  const off = texelIndex(u, v, raster.width, raster.height);
  if ((raster.rgba.at(off + 3) ?? 0) <= 0) return;
  avg.add(raster.rgba.at(off) ?? 0, raster.rgba.at(off + 1) ?? 0, raster.rgba.at(off + 2) ?? 0);
};

const sampleTriangleAlbedo = (
  cache: RasterSampleCache,
  tex: TextureAsset | undefined,
  uvs: ArrayLike<number> | undefined,
  tri: readonly [number, number, number],
): LinearRgb => {
  if (!tex || !uvs) return DEFAULT_ALBEDO;
  const raster = getRaster(cache, tex);
  const avg = createSrgbTexelAverage();
  let [su, sv] = [0, 0];
  for (const vi of tri) {
    const u = uvs[vi * 2] ?? 0.5;
    const v = uvs[vi * 2 + 1] ?? 0.5;
    su += u;
    sv += v;
    addTexelSample(avg, raster, u, v);
  }
  addTexelSample(avg, raster, su / 3, sv / 3);
  return avg.result(DEFAULT_ALBEDO);
};

const samplePbrMap = (
  map: TexturePbrMapRaster,
  u: number,
  v: number,
): readonly [number, number] => {
  const off = texelIndex(u, v, map.width, map.height);
  return [map.rgba[off + 1]! / 255, map.rgba[off + 2]! / 255];
};

const sampleTrianglePbr = (
  tex: TextureAsset | undefined,
  uvs: ArrayLike<number> | undefined,
  tri: readonly [number, number, number],
): readonly [number, number] => {
  const pbr = tex?.pbr;
  if (!pbr) return [0.82, 0];
  if (pbr.metallicRoughness && uvs) {
    const u = ((uvs[tri[0] * 2] ?? 0.5) + (uvs[tri[1] * 2] ?? 0.5) + (uvs[tri[2] * 2] ?? 0.5)) / 3;
    const v =
      ((uvs[tri[0] * 2 + 1] ?? 0.5) + (uvs[tri[1] * 2 + 1] ?? 0.5) + (uvs[tri[2] * 2 + 1] ?? 0.5)) /
      3;
    return samplePbrMap(pbr.metallicRoughness, u, v);
  }
  return [pbr.roughness, pbr.metallic];
};

const classifyPropSurfaceRole = (
  roughness: number,
  metallic: number,
  albedo: LinearRgb,
  emissive: boolean,
): PropSurfaceRole => {
  if (emissive) return 'prop_glass_glow';
  if (metallic >= 0.45) return 'prop_metal';
  if (roughness < 0.35) return albedo[2] > albedo[0] * 1.15 ? 'prop_water' : 'prop_stone_cut';
  if (albedo[1] > albedo[0] * 1.15 && albedo[1] > albedo[2] * 1.15 && roughness <= 0.86) {
    return 'prop_leaf_broad';
  }
  if (roughness >= 0.88) return albedo[0] > albedo[2] * 1.25 ? 'prop_cloth' : 'prop_stone_cut';
  if (albedo[0] >= albedo[1] && albedo[1] >= albedo[2] && albedo[0] > albedo[2] * 1.2) {
    return 'prop_wood_plank';
  }
  return 'prop_stone_cut';
};

const insetUv = (value: number) =>
  ATLAS_TILE_INSET + (1 - 2 * ATLAS_TILE_INSET) * clamp(value, 0, 1);
const emitFlattenedPrimitive = (
  item: FlattenedPrim,
  draft: PropDraft,
  yOffset: number,
  cache: RasterSampleCache,
): void => {
  const { prim, tex, emissive } = item;
  for (let i = 0; i + 2 < prim.indices.length; i += 3) {
    const tri: readonly [number, number, number] = [
      prim.indices[i]!,
      prim.indices[i + 1]!,
      prim.indices[i + 2]!,
    ];
    const albedo = sampleTriangleAlbedo(cache, tex, prim.uvs, tri);
    const [roughness, metallic] = sampleTrianglePbr(tex, prim.uvs, tri);
    const role = classifyPropSurfaceRole(roughness, metallic, albedo, emissive);
    const base = draft.positions.length / 3;
    for (let c = 0; c < 3; c += 1) {
      const vi = tri[c]!;
      draft.positions.push(
        prim.positions[vi * 3]!,
        prim.positions[vi * 3 + 1]! + yOffset,
        prim.positions[vi * 3 + 2]!,
      );
      draft.normals.push(
        prim.normals[vi * 3]!,
        prim.normals[vi * 3 + 1]!,
        prim.normals[vi * 3 + 2]!,
      );
      draft.roles.push(role);
      draft.uvs.push(insetUv(prim.uvs?.[vi * 2] ?? 0.5), insetUv(prim.uvs?.[vi * 2 + 1] ?? 0.5));
      draft.colors.corner(albedo, 1, 1);
      draft.indices.push(base + c);
    }
  }
};

/**
 * Flattens a `CompiledModel` into deterministic world-scatter geometry bound to chunk
 * terrain atlas `PropSurfaceRole` tiles, grounded at `minY = 0` and memoized by model identity.
 */
export const compileModelToPropBundle = (model: CompiledModel): ModelPropBundle => {
  const cached = bundleCache.get(model);
  if (cached) return cached;
  const doc = compiledModelToProjectDocument(model);
  const prims = collectFlattenedPrimitives(doc, model);
  const { yOffset, bounds } = computePropBounds(prims, modelFrame(model).localOffsetY);
  const bundle = flattenProp(prims, bounds, yOffset, (tex) => rasterizeTexture(doc, tex));
  bundleCache.set(model, bundle);
  return bundle;
};

const flattenProp = (
  prims: readonly FlattenedPrim[],
  bounds: PropBounds,
  yOffset: number,
  rasterize: RasterSampleCache['rasterize'],
): ModelPropBundle => {
  const solidDraft = createDraft();
  const emissiveDraft = createDraft();
  const cache: RasterSampleCache = { rasterize, rasters: new Map() };
  for (const item of prims) {
    emitFlattenedPrimitive(item, item.emissive ? emissiveDraft : solidDraft, yOffset, cache);
  }
  return {
    solid: finishDraft(solidDraft),
    ...(emissiveDraft.indices.length > 0 ? { emissive: finishDraft(emissiveDraft) } : {}),
    bounds,
  };
};

// Split repeated faces before packing. Structure vertex colors already carry sky and AO.
const appendFixture = (
  draft: PropDraft,
  prim: ReturnType<typeof finalizeMeshBatchBuffers>,
  id: string,
  sample: ReturnType<typeof structureFaceSampler>,
) => {
  const { faceEdge, faceSt } = sample(prim);
  for (const x of faceEdge) draft.edge.push(x);
  for (const x of faceSt) draft.st.push(x);
  const base = draft.positions.length / 3;
  for (let i = 0; i < prim.positions.length; i += 3) {
    draft.positions.push(prim.positions[i]!, prim.positions[i + 1]!, prim.positions[i + 2]!);
    draft.normals.push(prim.normals[i]!, prim.normals[i + 1]!, prim.normals[i + 2]!);
    draft.colors.corner(linearFactor(prim.colors[i]!, prim.colors[i + 1]!, prim.colors[i + 2]!));
    draft.roles.push(id);
  }
  for (const uv of prim.uvs) draft.uvs.push(insetUv(uv));
  for (const index of prim.indices) draft.indices.push(base + index);
};

type Catalog = import('../../../../compiler/surface/surfaceLookup').SurfaceCatalog;
const bundlesByCatalog = new WeakMap<
  Catalog['surfaces'],
  WeakMap<WorldStructureRef, ModelPropBundle>
>();

/** Baked structure batches already use the centred footprint and authored ground plane. */
export const compileStructurePropBundle = (
  catalog: Catalog,
  ref: WorldStructureRef,
  placement?: SurfaceContact,
): ModelPropBundle | undefined => {
  const structureBundles =
    bundlesByCatalog.get(catalog.surfaces) ?? new WeakMap<WorldStructureRef, ModelPropBundle>();
  bundlesByCatalog.set(catalog.surfaces, structureBundles);
  const cached = placement ? undefined : structureBundles.get(ref);
  if (cached) return cached;
  const { grid } = ref;
  if (!grid) return undefined;
  const descriptors = ref.blockDescriptors ?? grid.states.map(describeBlockState);
  const { lighting } = computeStructureLighting(grid, descriptors, ref.emissiveAliases);
  const sample = structureFaceSampler({ grid, lighting }, placement);
  const { g } = buildStructureDraft(grid, lighting, {}, { descriptors });
  const batches = [g.fullBatches, g.ctx.batches, g.intFullBatches, g.intBatches].flatMap(
    (store) => [...store.batches.values()],
  );
  const solid = createDraft(),
    glow = createDraft();
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const batch of batches) {
    if (!batch.indices.length) continue;
    const tile = surfaceOf(catalog, batch.tileId);
    const split = createMeshBatchBuffers();
    appendDemotedFullBatch(split, readableMeshBatch(batch));
    const prim = finalizeMeshBatchBuffers(split, grid.originY);
    expandBoundsFromPositions(prim.positions, lo, hi);
    appendFixture(batch.layer === 'emissive' ? glow : solid, prim, tile.id, sample);
  }
  if (!Number.isFinite(lo[1])) return undefined;
  const bundle: ModelPropBundle = {
    solid: finishDraft(solid),
    ...(glow.indices.length ? { emissive: finishDraft(glow) } : {}),
    bounds: { min: lo, max: hi, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] },
  };
  if (!placement) structureBundles.set(ref, bundle);
  return bundle;
};
