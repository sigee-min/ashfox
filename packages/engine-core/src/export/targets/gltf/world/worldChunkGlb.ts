import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
} from '../../../../settings';
import type { GltfMaterial, GltfMesh, GltfNode } from '../contract';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from '../lod/lodState';
import { GltfBinaryWriter } from '../mesh/binary';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, isMeshoptEncoderReady } from '../mesh/meshopt';
import { quantizeGltfDocument } from '../mesh/quantize';
import { chunkLodBlockSizes, chunkLodSteps } from './worldBorder';
import {
  CHUNK_ATLAS_TEXTURE_INDICES,
  buildChunkGltfDoc,
  buildChunkMaterials,
  buildWorldWindowMaterial,
  chunkTextureSlotLayout,
} from './worldChunk';
import {
  hasValidUv1,
  pushChunkLodMesh,
  type ChunkLodMeshes,
  type WindowToneMaterialIndices,
} from './worldChunkSurface';
import { MODERN_WINDOW_TONES, worldWindowNight } from './worldWindowLod';
import { buildFloraMaterial } from './worldFlora';
import { buildTreeLeafBlockMaterial } from './worldLeafBlocks';
import { measureChunkBoundsFromLods, worldLodDistances } from './worldLodRing';
import { preparedRegion } from './worldRegionCache';
import { skirtNeighbours } from './worldSkirts';
import {
  buildVoxelRegionMesh,
  finePipeline,
  coarsePipeline,
  type VoxelRegionMesh,
} from './worldMesh';
import type { ChunkTerrainSeal } from './worldSeal';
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

const FLORA_CULL_DISTANCE_M = 132;

/** One LOD level: quantized terrain node with optional water and cutout leaf-block child nodes. */
const pushLodNode = (nodes: GltfNode[], name: string, lod: ChunkLodMeshes): GltfNode => {
  const node: GltfNode = {
    name,
    mesh: lod.terrain,
    translation: [...lod.bounds.center],
    scale: [...lod.bounds.halfExtent],
    extras: {
      ashfoxTier: lod.tier,
      ashfoxRole: 'terrain',
      ashfoxCastShadow: lod.tier < 2,
    },
  };
  const kids: number[] = [];
  if (lod.windows >= 0) {
    kids.push(
      nodes.push({
        name: `${name}_windows`,
        mesh: lod.windows,
        extras: { ashfoxCastShadow: false },
      }) - 1,
    );
  }
  if (lod.water >= 0) {
    kids.push(
      nodes.push({
        name: `${name}_water`,
        mesh: lod.water,
        extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
      }) - 1,
    );
  }
  if (lod.leaves >= 0) {
    kids.push(
      nodes.push({
        name: `${name}_leaves`,
        mesh: lod.leaves,
        extras: {
          ashfoxTier: lod.tier,
          ashfoxRole: 'leaf_shell',
          ashfoxCastShadow: false,
        },
      }) - 1,
    );
  }
  if (kids.length > 0) node.children = kids;
  return node;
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
): {
  readonly children: number[];
  readonly tierNodes: readonly [number, number, number];
} => {
  const lod0Node = nodes.push(pushLodNode(nodes, `${name}_LOD0`, meshes[0])) - 1;
  const lod1Node = nodes.push(pushLodNode(nodes, `${name}_LOD1`, meshes[1])) - 1;
  const lod2Node = nodes.push(pushLodNode(nodes, `${name}_LOD2`, meshes[2])) - 1;
  const children = [lod0Node, lod1Node, lod2Node];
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
  return {
    children,
    tierNodes: [lod0Node, lod1Node, lod2Node],
  };
};

export const buildChunkLods = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  settings: AshfoxSettingsOverride | undefined,
  lightBake: boolean,
) => {
  const hf = product.heightfield;
  const [blocks, steps] = [chunkLodBlockSizes(hf), chunkLodSteps(hf)];
  const downsample = (k: 1 | 2) => ({
    mode: 'ceilMax' as const,
    layerM: blocks[k],
    baseStepM: blocks[0],
  });
  const cells = (k: number) => Math.round(hf.chunkSize / steps[k]!);
  const pipelines = [
    finePipeline(product, cells(0), steps[0]!),
    coarsePipeline(product, cells(1), steps[1]!, downsample(1)),
    coarsePipeline(product, cells(2), steps[2]!, downsample(2)),
  ];
  const neighbours = skirtNeighbours(product, originX, originZ, (x, z) =>
    pipelines.map((pipeline) => preparedRegion(product, pipeline, x, z).vol),
  );
  const lod0 = buildVoxelRegionMesh(product, originX, originZ, hf.chunkSize, steps[0], {
    settings,
    lightBake,
    skirtNeighbours: neighbours,
  });
  const coarse = (k: 1 | 2) =>
    buildVoxelRegionMesh(product, originX, originZ, hf.chunkSize, steps[k], {
      downsample: downsample(k),
      settings,
      lightBake,
      skyExposureSampler: lod0.skyExposureSampler,
      skirtNeighbours: neighbours,
    });
  return {
    lod0,
    lod1: coarse(1),
    lod2: coarse(2),
    distances: worldLodDistances(hf),
  };
};

export const chunkTerrainSeal = (lods: ReturnType<typeof buildChunkLods>): ChunkTerrainSeal => {
  const [fine, mid, coarse] = [lods.lod0.seal, lods.lod1.seal, lods.lod2.seal];
  if (!fine || !mid || !coarse) throw new Error('Missing emitted chunk terrain seal evidence');
  return [fine, mid, coarse];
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
  const texSlots = chunkTextureSlotLayout(hasProps);
  return {
    floraMatIdx: hasFlora ? materials.push(buildFloraMaterial(texSlots.flora)) - 1 : -1,
    leafMatIdx: hasLeaves ? materials.push(buildTreeLeafBlockMaterial(texSlots.leaf)) - 1 : -1,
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
    },
    usesTextureTransform: true,
  };
};

const countBaseLod0DrawCalls = (meshes: readonly GltfMesh[], lod0Mesh: ChunkLodMeshes): number =>
  meshes[lod0Mesh.terrain]!.primitives.length +
  (lod0Mesh.windows >= 0 ? 1 : 0) +
  (lod0Mesh.water >= 0 ? meshes[lod0Mesh.water]!.primitives.length : 0) +
  (lod0Mesh.flora >= 0 ? meshes[lod0Mesh.flora]!.primitives.length : 0) +
  (lod0Mesh.leaves >= 0 ? meshes[lod0Mesh.leaves]!.primitives.length : 0);

export const encodeChunkDraft = (draft: Parameters<typeof quantizeGltfDocument>[0]) => {
  const compressed = compressGltfWithMeshoptSync(quantizeGltfDocument(draft));
  return buildGlb(compressed.document, compressed.binary);
};

const countChunkLodVertices = (
  writer: GltfBinaryWriter,
  meshes: readonly GltfMesh[],
  lodMeshes: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
): readonly [number, number, number] => {
  const verts = (m: ChunkLodMeshes) =>
    writer.state.accessors[meshes[m.terrain]!.primitives[0]!.attributes.POSITION!]!.count;
  return [verts(lodMeshes[0]), verts(lodMeshes[1]), verts(lodMeshes[2])];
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
  waterSettings?: AshfoxWaterSettings,
  aoStrength?: number,
  scatterExposure?: PointExposureSampler,
) => {
  const [name, hasProps] = [`c_${cx}_${cz}`, props.length > 0];
  const writer = new GltfBinaryWriter({
    deferVertexCache: isMeshoptEncoderReady(),
  });
  const lodArr = [lods.lod0, lods.lod1, lods.lod2] as const;
  const waterSlicesByLod = chunkWaterSlices(lods, product);
  const waterPlans = collectWaterBodyMaterialPlans(waterSlicesByLod);
  const slots = buildChunkMaterials(
    product,
    writer,
    waterPlans,
    waterSettings,
    aoStrength,
    hasProps,
  );
  const built = buildLodMeshes(
    writer,
    name,
    lodArr,
    waterSlicesByLod,
    slots,
    Boolean(lods.lod0.flora),
    lodArr.some((r) => Boolean(r.leaves)),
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
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, built.meshes, slots, slots.materials, {
    usesInstancing,
    usesTextureTransform: built.usesTextureTransform,
    includeNormal: hasProps,
  });
  return {
    draft: { document: doc, binary: writer.toUint8Array() },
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
    resolved.water,
    resolved.world.aoStrength,
    scatterExposure,
  );
  return {
    draft,
    lodVertices,
    terrainSeal: chunkTerrainSeal(lods),
    drawCallsLod0,
    boundsMin,
    boundsMax,
  };
};

export const buildSingleChunkGlb = (...args: Parameters<typeof prepareSingleChunkGlb>) => {
  const { draft, ...rest } = prepareSingleChunkGlb(...args);
  return { ...rest, glbBytes: encodeChunkDraft(draft) };
};
