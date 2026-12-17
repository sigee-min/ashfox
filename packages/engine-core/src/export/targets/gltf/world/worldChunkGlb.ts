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
import type { PositionBounds } from '../mesh/vertexLayout';
import {
  buildChunkGltfDoc,
  buildChunkMaterials,
  buildWorldWindowMaterial,
  chunkTextureSlotLayout,
} from './worldChunk';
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

const relativeBoundsTransform = (
  child: PositionBounds,
  parent: PositionBounds,
): {
  readonly translation: [number, number, number];
  readonly scale: [number, number, number];
} => ({
  translation: [
    (child.center[0] - parent.center[0]) / parent.halfExtent[0],
    (child.center[1] - parent.center[1]) / parent.halfExtent[1],
    (child.center[2] - parent.center[2]) / parent.halfExtent[2],
  ],
  scale: [
    child.halfExtent[0] / parent.halfExtent[0],
    child.halfExtent[1] / parent.halfExtent[1],
    child.halfExtent[2] / parent.halfExtent[2],
  ],
});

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
  if (lod.treeWood >= 0) {
    kids.push(
      nodes.push({
        name: `${name}_wood`,
        mesh: lod.treeWood,
        ...(lod.woodBounds ? relativeBoundsTransform(lod.woodBounds, lod.bounds) : {}),
        extras: {
          ashfoxTier: lod.tier,
          ashfoxRole: 'terrain',
          ashfoxCastShadow: lod.tier < 2,
        },
      }) - 1,
    );
  }
  if (lod.leaves >= 0) {
    kids.push(
      nodes.push({
        name: `${name}_leaves`,
        mesh: lod.leaves,
        ...(lod.leafBounds ? relativeBoundsTransform(lod.leafBounds, lod.bounds) : {}),
        extras: {
          ashfoxTier: lod.tier,
          ashfoxRole: 'leaf_shell',
          ashfoxCastShadow: lod.tier < 2,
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
  (lod0Mesh.treeWood >= 0 ? meshes[lod0Mesh.treeWood]!.primitives.length : 0) +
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
  const hasLeaves = lodArr.some((r) => Boolean(r.leaves));
  const includeNormal = hasProps || hasLeaves;
  const waterSlicesByLod = chunkWaterSlices(lods, product);
  const waterPlans = collectWaterBodyMaterialPlans(waterSlicesByLod);
  const slots = buildChunkMaterials(
    product,
    writer,
    waterPlans,
    waterSettings,
    aoStrength,
    includeNormal,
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
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, built.meshes, slots, slots.materials, {
    usesInstancing,
    usesTextureTransform: built.usesTextureTransform,
    includeNormal,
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
