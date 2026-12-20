import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
  type TerrainTilePx,
} from '../../../../settings';
import type { CompiledGltf, GltfMaterial, GltfMesh, GltfNode } from '../contract';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from '../lod/lodEmit';
import { GltfBinaryWriter, relativeBoundsTransform } from '../mesh/binary';
import { finalizeGlbSync } from '../mesh/glb';
import { isMeshoptEncoderReady } from '../mesh/meshopt';
import {
  buildChunkMaterials,
  buildWorldWindowMaterial,
  chunkTextureSlotLayout,
} from './worldChunk';
import { buildChunkMediaArrays } from './worldLeafTex';
import { CHUNK_ATLAS_TEXTURE_INDICES } from './terrainMaterial';
import {
  hasValidUv1,
  pushChunkLodMesh,
  type ChunkLodMeshes,
  type WindowToneMaterialIndices,
} from './worldChunkSurface';
import { MODERN_WINDOW_TONES, worldWindowNight } from './worldWindowLod';
import { buildFloraMaterial } from './worldFlora';
import { buildTreeLeafBlockMaterial } from '../material/material';
import { measureChunkBoundsFromLods } from './worldLodRing';
import { type VoxelRegionMesh } from './worldMesh';
import {
  buildScatterEmissiveMaterial,
  buildScatterMaterial,
  expandScatterBounds,
  hasScatterGlow,
  type InstancedWorldProp,
} from './worldScatter';
import { appendCoalescedChunkScatter } from './worldScatterMerge';
import type { PointExposureSampler } from './worldSkyExposure';
import {
  collectWaterBodyMaterialPlans,
  splitWaterBuffersByBody,
  type WaterBodySlice,
} from './worldWaterLook';
import { buildChunkLods, chunkTerrainSeal } from './chunkLods';

const FLORA_CULL_DISTANCE_M = 132;

/** One LOD level: quantized terrain node with optional water and cutout leaf-block child nodes. */
const pushLodNode = (nodes: GltfNode[], name: string, lod: ChunkLodMeshes): GltfNode => {
  const cast = lod.tier < 2;
  const specs: readonly [number, string, typeof lod.waterBounds, GltfNode['extras']][] = [
    [lod.windows, 'windows', undefined, { ashfoxCastShadow: false }],
    [lod.water, 'water', lod.waterBounds, { ashfoxRole: 'water', ashfoxCastShadow: false }],
    [
      lod.leaves,
      'leaves',
      lod.leafBounds,
      { ashfoxTier: lod.tier, ashfoxRole: 'leaf_block', ashfoxCastShadow: cast },
    ],
  ];
  const kids = specs
    .filter(([mesh]) => mesh >= 0)
    .map(
      ([mesh, suffix, relBounds, extras]) =>
        nodes.push({
          name: `${name}_${suffix}`,
          mesh,
          ...(relBounds ? relativeBoundsTransform(relBounds, lod.bounds) : {}),
          extras,
        }) - 1,
    );
  return {
    name,
    mesh: lod.terrain,
    translation: [...lod.bounds.center],
    scale: [...lod.bounds.halfExtent],
    extras: { ashfoxTier: lod.tier, ashfoxRole: 'terrain', ashfoxCastShadow: cast },
    ...(kids.length > 0 ? { children: kids } : {}),
  };
};

/**
 * Attaches `[LOD0, LOD1, LOD2]` plus optional chunk-root ground flora sibling (independent of 48m LOD0 cutoff)
 * directly under `nodes[0].children` and stamps canonical `ashfoxLod` metadata onto `nodes[0].extras`.
 */
const attachChunkLodHierarchy = (
  nodes: GltfNode[],
  name: string,
  meshes: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
  distances: readonly [number, number, number],
  sphere: readonly [number, number, number, number],
) => {
  const tierNodes = meshes.map(
    (m, i) => nodes.push(pushLodNode(nodes, `${name}_LOD${i}`, m)) - 1,
  ) as [number, number, number];
  const children: number[] = [...tierNodes];
  if (meshes[0].flora >= 0) {
    children.push(
      nodes.push({
        name: `${name}_LOD0_flora`,
        mesh: meshes[0].flora,
        translation: [...meshes[0].bounds.center],
        scale: [...meshes[0].bounds.halfExtent],
        extras: {
          ashfoxRole: 'flora_ground',
          ashfoxCastShadow: false,
          cullDistanceM: FLORA_CULL_DISTANCE_M,
        },
      }) - 1,
    );
  }
  nodes[0]!.extras = {
    ashfoxLod: buildLodDocumentMetadata(distances, sphere, DEFAULT_LOD_HYSTERESIS),
  };
  return { children, tierNodes };
};

const allocateToneMaterials = (
  materials: GltfMaterial[],
  regs: readonly VoxelRegionMesh[],
  near: boolean,
  night: number,
): WindowToneMaterialIndices | undefined => {
  const out: Partial<Record<(typeof MODERN_WINDOW_TONES)[number], number>> = {};
  let any = false;
  for (const tone of MODERN_WINDOW_TONES) {
    if (regs.some((r) => (r.windowTones?.[tone]?.indices.length ?? 0) > 0)) {
      out[tone] = materials.push(buildWorldWindowMaterial(near, night, tone)) - 1;
      any = true;
    }
  }
  return any ? out : undefined;
};

const allocateChunkExtraMaterials = (
  materials: GltfMaterial[],
  hasFlora: boolean,
  hasLeaves: boolean,
  hasProps: boolean,
  hasGlow: boolean,
) => {
  const texSlots = chunkTextureSlotLayout(hasProps || hasLeaves);
  return {
    floraMatIdx: hasFlora ? materials.push(buildFloraMaterial(texSlots.flora)) - 1 : -1,
    leafMatIdx: hasLeaves
      ? materials.push(
          buildTreeLeafBlockMaterial(
            texSlots.leaf,
            CHUNK_ATLAS_TEXTURE_INDICES.metallicRoughness,
            CHUNK_ATLAS_TEXTURE_INDICES.normal,
          ),
        ) - 1
      : -1,
    scatterMatIdx: hasProps
      ? materials.push(buildScatterMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1
      : -1,
    emissiveMatIdx:
      hasProps && hasGlow
        ? materials.push(buildScatterEmissiveMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1
        : -1,
  };
};

const allocateChunkWindowMaterials = (
  materials: GltfMaterial[],
  lods: readonly [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh],
  night: number,
) => ({
  nearWindows: lods[0].windows.indices.length
    ? materials.push(buildWorldWindowMaterial(true, night)) - 1
    : -1,
  farWindows:
    lods[1].windows.indices.length || lods[2].windows.indices.length
      ? materials.push(buildWorldWindowMaterial(false, night)) - 1
      : -1,
  nearToneMats: allocateToneMaterials(materials, [lods[0]], true, night),
  farToneMats: allocateToneMaterials(materials, [lods[1], lods[2]], false, night),
});

const buildLodMeshes = (
  writer: GltfBinaryWriter,
  name: string,
  lods: readonly [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh],
  waterSlicesByLod: readonly [
    readonly WaterBodySlice[],
    readonly WaterBodySlice[],
    readonly WaterBodySlice[],
  ],
  slots: ReturnType<typeof buildChunkMaterials>,
  hasFlora: boolean,
  hasLeaves: boolean,
  hasProps: boolean,
  hasGlow: boolean,
  night: number,
) => {
  const { materials, waterBodyMats } = slots;
  const extra = allocateChunkExtraMaterials(materials, hasFlora, hasLeaves, hasProps, hasGlow);
  const win = allocateChunkWindowMaterials(materials, lods, night);
  const meshes: GltfMesh[] = [];
  const matCache = new Map<string, number>();
  const push = (lod: 0 | 1 | 2, reg: VoxelRegionMesh): ChunkLodMeshes =>
    pushChunkLodMesh(
      writer,
      meshes,
      `${name}_lod${lod}`,
      lod,
      reg,
      reg.windows.indices.length ? (lod === 0 ? win.nearWindows : win.farWindows) : -1,
      hasValidUv1(reg.terrain),
      waterSlicesByLod[lod],
      waterBodyMats,
      materials,
      matCache,
      extra.floraMatIdx,
      extra.leafMatIdx,
      lod === 0 ? win.nearToneMats : win.farToneMats,
    );
  return {
    meshes,
    lodMeshes: [push(0, lods[0]), push(1, lods[1]), push(2, lods[2])] as const,
    scatterMats: {
      surface: slots.surface,
      solid: extra.scatterMatIdx,
      emissive: extra.emissiveMatIdx,
      tilePx: slots.terrainTilePx,
    },
    usesTextureTransform: true,
  };
};

const countBaseLod0DrawCalls = (meshes: readonly GltfMesh[], m: ChunkLodMeshes): number =>
  [m.terrain, m.water, m.flora, m.leaves].reduce(
    (sum, idx) => sum + (idx >= 0 ? meshes[idx]!.primitives.length : 0),
    m.windows >= 0 ? 1 : 0,
  );

export const encodeChunkDraft = (draft: CompiledGltf): Uint8Array => finalizeGlbSync(draft);

const countChunkLodVertices = (
  writer: GltfBinaryWriter,
  meshes: readonly GltfMesh[],
  lodMeshes: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
): readonly [number, number, number] => {
  const v = (m: ChunkLodMeshes) =>
    writer.state.accessors[meshes[m.terrain]!.primitives[0]!.attributes.POSITION!]!.count;
  return [v(lodMeshes[0]), v(lodMeshes[1]), v(lodMeshes[2])];
};

const assembleChunkNodes = (
  name: string,
  lods: ReturnType<typeof buildChunkLods>,
  sphere: readonly [number, number, number, number],
  props: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  built: ReturnType<typeof buildLodMeshes>,
  compiledModels: WorldProduct['models'],
  scatterExposure?: PointExposureSampler,
) => {
  const nodes: GltfNode[] = [{ name }];
  const { children, tierNodes } = attachChunkLodHierarchy(
    nodes,
    name,
    built.lodMeshes,
    lods.distances,
    sphere,
  );
  const baseDraws = countBaseLod0DrawCalls(built.meshes, built.lodMeshes[0]);
  const scatterRes =
    built.scatterMats.solid >= 0
      ? appendCoalescedChunkScatter(
          props,
          name,
          writer,
          built.meshes,
          nodes,
          tierNodes,
          built.scatterMats,
          compiledModels,
          true,
          scatterExposure,
        )
      : { usesInstancing: false, lod0Draws: 0 };
  nodes[0]!.children = children;
  return {
    nodes,
    usesInstancing: scatterRes.usesInstancing,
    drawCallsLod0: baseDraws + scatterRes.lod0Draws,
  };
};

const chunkWaterSlices = (lods: ReturnType<typeof buildChunkLods>, product: WorldProduct) =>
  [
    splitWaterBuffersByBody(lods.lod0.water, product),
    splitWaterBuffersByBody(lods.lod1.water, product),
    splitWaterBuffersByBody(lods.lod2.water, product),
  ] as const;

const encodeChunkGlbBytes = (
  product: WorldProduct,
  cx: number,
  cz: number,
  lods: ReturnType<typeof buildChunkLods>,
  sphere: readonly [number, number, number, number],
  props: readonly InstancedWorldProp[],
  night: number,
  waterOverride?: AshfoxSettingsOverride['water'],
  aoStrength?: number,
  scatterExposure?: PointExposureSampler,
  terrainTilePx?: TerrainTilePx,
) => {
  const [name, hasProps] = [`c_${cx}_${cz}`, props.length > 0];
  const writer = new GltfBinaryWriter({
    deferVertexCache: isMeshoptEncoderReady(),
  });
  const lodArr = [lods.lod0, lods.lod1, lods.lod2] as const;
  const hasLeaves = lodArr.some((r) => Boolean(r.leaves));
  const includeNormal = hasProps || hasLeaves;
  const waterSlicesByLod = chunkWaterSlices(lods, product);
  const waterPlans = collectWaterBodyMaterialPlans(waterSlicesByLod);
  const slots = buildChunkMaterials(
    product,
    writer,
    waterPlans,
    waterOverride,
    aoStrength,
    includeNormal,
    terrainTilePx,
  );
  const built = buildLodMeshes(
    writer,
    name,
    lodArr,
    waterSlicesByLod,
    slots,
    Boolean(lods.lod0.flora),
    hasLeaves,
    hasProps,
    props.some((inst) => hasScatterGlow(inst, product.models)),
    night,
  );
  const { nodes, usesInstancing, drawCallsLod0 } = assembleChunkNodes(
    name,
    lods,
    sphere,
    props,
    writer,
    built,
    product.models,
    scatterExposure,
  );
  const { images, samplers, textures } = buildChunkMediaArrays(slots.water, includeNormal);
  return {
    draft: writer.assembleDocument({
      name,
      nodes,
      meshes: built.meshes,
      images,
      samplers,
      textures,
      materials: slots.materials,
      usesTextureTransform: built.usesTextureTransform,
      requireTextureTransform: built.usesTextureTransform,
      usesGpuInstancing: usesInstancing,
    }),
    lodVertices: countChunkLodVertices(writer, built.meshes, built.lodMeshes),
    drawCallsLod0,
  };
};

/** Builds and encodes one terrain chunk GLB with 2D greedy LOD0/1/2, water, flora, and scatter. */
export const prepareSingleChunkGlb = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  heightMin: number,
  heightMax: number,
  props: readonly InstancedWorldProp[],
  settings?: AshfoxSettingsOverride,
  lightBake = true,
  scatterExposure?: PointExposureSampler,
) => {
  const chunkSize = product.heightfield.chunkSize;
  const lods = buildChunkLods(product, originX, originZ, settings, lightBake);
  const { boundsMin, boundsMax, sphere } = measureChunkBoundsFromLods(
    [lods.lod0, lods.lod1, lods.lod2],
    [originX, heightMin, originZ],
    [originX + chunkSize, heightMax, originZ + chunkSize],
    (min, max) => expandScatterBounds(props, min, max, product.models),
  );
  const resolved = settings ? resolveSettings(settings) : DEFAULT_ASHFOX_SETTINGS;
  const { draft, lodVertices, drawCallsLod0 } = encodeChunkGlbBytes(
    product,
    cx,
    cz,
    lods,
    sphere,
    props,
    worldWindowNight(product),
    settings?.water,
    resolved.world.aoStrength,
    scatterExposure,
    resolved.world.terrainTilePx,
  );
  return {
    draft,
    lodVertices,
    terrainSeal: chunkTerrainSeal(lods),
    drawCallsLod0,
    boundsMin,
    boundsMax,
    ...(lods.lod0.giBricks ? { giBricks: lods.lod0.giBricks } : {}),
  };
};
