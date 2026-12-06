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
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { applyUvTransformMaterial, quantizeGltfDocument } from '../mesh/quantize';
import { computePositionsBounds, normalizePositionsWithBounds } from '../mesh/vertexLayout';
import { chunkLodBlockSizes, chunkLodSteps } from './worldBorder';
import type { TerrainMeshBuffers } from './worldBuffer';
import {
  CHUNK_ATLAS_TEXTURE_INDICES,
  buildChunkGltfDoc,
  buildChunkMaterials,
  buildTerrainPbrMaterial,
  chunkTextureSlotLayout,
} from './worldChunk';
import { ensureChunkColumnScratch, type ChunkColumnScratch } from './worldColumns';
import { buildFloraMaterial, compileFloraPrimitive } from './worldFlora';
import { measureChunkBoundsFromLods, worldLodDistances } from './worldLodRing';
import { buildVoxelRegionMesh, type VoxelRegionMesh } from './worldMesh';
import {
  buildScatterMaterial,
  buildTreeLeafBlockMaterial,
  expandScatterBounds,
  type InstancedWorldProp,
} from './worldScatter';
import { appendCoalescedChunkScatter } from './worldScatterMerge';
import { compileWaterPrimitives, hasWaterCascadeGeometry } from './worldWaterLook';

const hasValidUv1 = (buf: TerrainMeshBuffers): boolean =>
  Boolean(buf.uv1 && buf.uv1.length > 0 && buf.uv1.length === (buf.positions.length / 3) * 2);

const buildChunkTerrainPrims = (
  writer: GltfBinaryWriter,
  reg: VoxelRegionMesh,
  terrainMatIdx: number,
  includeUv1: boolean,
  bounds: ReturnType<typeof computePositionsBounds>,
  materials: GltfMaterial[],
  matCache: Map<string, number>,
  onUvTransform: () => void,
) => {
  const hasSubSky = Boolean(
    reg.terrain.skyAccess &&
    reg.terrain.skyAccess.length === reg.terrain.positions.length / 3 &&
    reg.terrain.skyAccess.some((v) => v < 0.999),
  );
  return [
    compileQuantizedGltfPrimitive(
      writer,
      reg.terrain.positions,
      reg.terrain.normals,
      reg.terrain.uvs,
      reg.terrain.indices,
      bounds,
      (uvTx) => {
        if (uvTx) onUvTransform();
        return applyUvTransformMaterial(materials, terrainMatIdx, uvTx, matCache) ?? terrainMatIdx;
      },
      undefined,
      () => false,
      includeUv1 ? reg.terrain.uv1 : undefined,
      hasSubSky ? reg.terrain.skyAccess : undefined,
    ),
  ];
};

interface ChunkLodMeshes {
  readonly tier: 0 | 1 | 2;
  readonly terrain: number;
  readonly water: number;
  readonly flora: number;
  readonly bounds: ReturnType<typeof computePositionsBounds>;
}

const pushChunkAuxMeshes = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: VoxelRegionMesh,
  bounds: ReturnType<typeof computePositionsBounds>,
  waterMatIdx: number,
  cascadeMatIdx: number,
  floraMatIdx: number,
): { readonly water: number; readonly flora: number } => {
  const water =
    reg.water && waterMatIdx >= 0
      ? meshes.push({
          name: `${name}_water`,
          primitives: compileWaterPrimitives(writer, reg.water, waterMatIdx, cascadeMatIdx),
          extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
        }) - 1
      : -1;
  const flora =
    reg.flora && floraMatIdx >= 0
      ? meshes.push({
          name: `${name}_flora`,
          primitives: [
            compileFloraPrimitive(
              writer,
              {
                ...reg.flora,
                positions: normalizePositionsWithBounds(reg.flora.positions, bounds),
              },
              floraMatIdx,
            ),
          ],
          extras: { ashfoxRole: 'flora_ground', ashfoxCastShadow: false },
        }) - 1
      : -1;
  return { water, flora };
};

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  terrainMatIdx: number,
  includeUv1: boolean,
  waterMatIdx: number,
  cascadeMatIdx: number,
  floraMatIdx: number,
  materials: GltfMaterial[],
  matCache: Map<string, number>,
  onUvTransform: () => void,
): ChunkLodMeshes => {
  const rawBounds = computePositionsBounds([
    reg.terrain.positions,
    ...(reg.water ? [reg.water.positions] : []),
    ...(reg.flora ? [reg.flora.positions] : []),
  ]);
  const xzHalf = Math.max(rawBounds.halfExtent[0], rawBounds.halfExtent[2]);
  const bounds = {
    center: rawBounds.center,
    halfExtent: [xzHalf, rawBounds.halfExtent[1], xzHalf] as const,
  };
  const prims = buildChunkTerrainPrims(
    writer,
    reg,
    terrainMatIdx,
    includeUv1,
    bounds,
    materials,
    matCache,
    onUvTransform,
  );
  const terrain =
    meshes.push({
      name,
      primitives: prims,
      extras: { ashfoxRole: 'terrain', ashfoxCastShadow: tier < 2 },
    }) - 1;
  const aux = pushChunkAuxMeshes(
    writer,
    meshes,
    name,
    reg,
    bounds,
    waterMatIdx,
    cascadeMatIdx,
    floraMatIdx,
  );
  return { tier, terrain, water: aux.water, flora: aux.flora, bounds };
};

/** One LOD level: quantized terrain node with optional water/flora/scatter child nodes. */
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
  const children: number[] = [];
  if (lod.water >= 0) {
    children.push(
      nodes.push({
        name: `${name}_water`,
        mesh: lod.water,
        extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
      }) - 1,
    );
  }
  if (lod.flora >= 0) {
    children.push(
      nodes.push({
        name: `${name}_flora`,
        mesh: lod.flora,
        extras: { ashfoxRole: 'flora_ground', ashfoxCastShadow: false },
      }) - 1,
    );
  }
  if (children.length > 0) node.children = children;
  return node;
};

/**
 * Attaches `[LOD0, LOD1, LOD2]` directly as `nodes[0].children` and stamps canonical `ashfoxLod`
 * metadata (`distances`, `sphere`, `hysteresis`) onto `nodes[0].extras`.
 */
const attachChunkLodHierarchy = (
  nodes: GltfNode[],
  name: string,
  meshes: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
  distances: readonly [number, number, number],
  sphere: readonly [number, number, number, number],
): { readonly children: number[]; readonly tierNodes: readonly [number, number, number] } => {
  const lod0Node = nodes.push(pushLodNode(nodes, `${name}_LOD0`, meshes[0])) - 1;
  const lod1Node = nodes.push(pushLodNode(nodes, `${name}_LOD1`, meshes[1])) - 1;
  const lod2Node = nodes.push(pushLodNode(nodes, `${name}_LOD2`, meshes[2])) - 1;
  nodes[0]!.extras = {
    ashfoxLod: buildLodDocumentMetadata(distances, sphere, DEFAULT_LOD_HYSTERESIS),
  };
  return {
    children: [lod0Node, lod1Node, lod2Node],
    tierNodes: [lod0Node, lod1Node, lod2Node],
  };
};

const buildChunkLods = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  scratch?: ChunkColumnScratch,
  settings?: AshfoxSettingsOverride,
) => {
  const hf = product.heightfield;
  const [blocks, steps] = [chunkLodBlockSizes(hf), chunkLodSteps(hf)];
  const baseN = Math.max(1, Math.round(hf.chunkSize / steps[0]!));
  const colScratch = ensureChunkColumnScratch(scratch ?? null, baseN * baseN);
  const lods = steps.map((step, k) =>
    buildVoxelRegionMesh(
      product,
      originX,
      originZ,
      hf.chunkSize,
      step,
      k === 0
        ? { scratch: colScratch, settings }
        : {
            downsample: { mode: 'ceilMax', layerM: blocks[k]!, baseStepM: blocks[0]! },
            scratch: colScratch,
            settings,
          },
    ),
  ) as [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh];
  return { lod0: lods[0], lod1: lods[1], lod2: lods[2], distances: worldLodDistances(hf) };
};

const buildLodMeshes = (
  writer: GltfBinaryWriter,
  name: string,
  lods: readonly [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh],
  slots: ReturnType<typeof buildChunkMaterials>,
  hasFlora: boolean,
  hasProps: boolean,
) => {
  const { materials, waterMatIdx, cascadeMatIdx } = slots;
  const texSlots = chunkTextureSlotLayout(hasProps);
  const noAoMatIdx = lods.some((r) => !hasValidUv1(r.terrain))
    ? materials.push(
        buildTerrainPbrMaterial(0, false, 'world_voxel_terrain_no_ao', texSlots.aoLut),
      ) - 1
    : -1;
  const floraMatIdx = hasFlora ? materials.push(buildFloraMaterial(texSlots.flora)) - 1 : -1;
  const scatterMatIdx = hasProps
    ? materials.push(buildScatterMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1
    : -1;
  const meshes: GltfMesh[] = [];
  const matCache = new Map<string, number>();
  let usesTextureTransform = false;
  const markUvTx = () => {
    usesTextureTransform = true;
  };
  const push = (lod: 0 | 1 | 2, reg: VoxelRegionMesh): ChunkLodMeshes => {
    const useUv1 = hasValidUv1(reg.terrain);
    return pushChunkLodMesh(
      writer,
      meshes,
      `${name}_lod${lod}`,
      lod,
      reg,
      useUv1 ? 0 : noAoMatIdx,
      useUv1,
      waterMatIdx,
      cascadeMatIdx,
      floraMatIdx,
      materials,
      matCache,
      markUvTx,
    );
  };
  return {
    meshes,
    lodMeshes: [push(0, lods[0]), push(1, lods[1]), push(2, lods[2])] as const,
    scatterMatIdx,
    usesTextureTransform,
  };
};

const appendFoliageScatter = (
  props: readonly InstancedWorldProp[],
  chunkName: string,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierNodes: readonly [number, number, number],
  scatterMatIdx: number,
  slots: ReturnType<typeof buildChunkMaterials>,
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  if (scatterMatIdx < 0) return { usesInstancing: false, lod0Draws: 0 };
  let leafBlockMatIdx = -1;
  const ensureLeafBlockMatIdx = (): number => {
    if (leafBlockMatIdx < 0) {
      leafBlockMatIdx =
        slots.materials.push(buildTreeLeafBlockMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1;
    }
    return leafBlockMatIdx;
  };
  return appendCoalescedChunkScatter(
    props,
    chunkName,
    writer,
    meshes,
    nodes,
    tierNodes,
    scatterMatIdx,
    { leafBlock: ensureLeafBlockMatIdx },
    true,
  );
};

const countBaseLod0DrawCalls = (meshes: readonly GltfMesh[], lod0Mesh: ChunkLodMeshes): number =>
  meshes[lod0Mesh.terrain]!.primitives.length +
  (lod0Mesh.water >= 0 ? meshes[lod0Mesh.water]!.primitives.length : 0) +
  (lod0Mesh.flora >= 0 ? meshes[lod0Mesh.flora]!.primitives.length : 0);

const encodeAndCompressGlb = (
  doc: ReturnType<typeof buildChunkGltfDoc>,
  writer: GltfBinaryWriter,
): Uint8Array => {
  const quantized = quantizeGltfDocument({
    document: doc,
    binary: writer.toUint8Array(),
  });
  const compressed = compressGltfWithMeshoptSync(quantized);
  return buildGlb(compressed.document, compressed.binary);
};

const chunkHasWaterCascades = (lods: ReturnType<typeof buildChunkLods>): boolean =>
  hasWaterCascadeGeometry(lods.lod0.water) ||
  hasWaterCascadeGeometry(lods.lod1.water) ||
  hasWaterCascadeGeometry(lods.lod2.water);

const countChunkLodVertices = (
  writer: GltfBinaryWriter,
  meshes: readonly GltfMesh[],
  lodMeshes: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
): readonly [number, number, number] => {
  const verts = (m: ChunkLodMeshes) =>
    writer.state.accessors[meshes[m.terrain]!.primitives[0]!.attributes.POSITION!]!.count;
  return [verts(lodMeshes[0]), verts(lodMeshes[1]), verts(lodMeshes[2])];
};

const encodeChunkGlbBytes = (
  cx: number,
  cz: number,
  lods: ReturnType<typeof buildChunkLods>,
  sphere: readonly [number, number, number, number],
  props: readonly InstancedWorldProp[],
  waterSettings?: AshfoxWaterSettings,
  aoStrength?: number,
) => {
  const [name, hasProps] = [`c_${cx}_${cz}`, props.length > 0];
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
  const hasWater = Boolean(lods.lod0.water || lods.lod1.water || lods.lod2.water);
  const slots = buildChunkMaterials(
    writer,
    hasWater,
    waterSettings,
    aoStrength,
    chunkHasWaterCascades(lods),
    hasProps,
  );
  const { meshes, lodMeshes, scatterMatIdx, usesTextureTransform } = buildLodMeshes(
    writer,
    name,
    [lods.lod0, lods.lod1, lods.lod2],
    slots,
    Boolean(lods.lod0.flora),
    hasProps,
  );
  const nodes: GltfNode[] = [{ name }];
  const { children, tierNodes } = attachChunkLodHierarchy(
    nodes,
    name,
    lodMeshes,
    lods.distances,
    sphere,
  );
  const baseDraws = countBaseLod0DrawCalls(meshes, lodMeshes[0]);
  const scatterRes = appendFoliageScatter(
    props,
    name,
    writer,
    meshes,
    nodes,
    tierNodes,
    scatterMatIdx,
    slots,
  );
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, meshes, slots, slots.materials, {
    usesInstancing: scatterRes.usesInstancing,
    usesTextureTransform,
    includeNormal: hasProps,
  });
  return {
    glbBytes: encodeAndCompressGlb(doc, writer),
    lodVertices: countChunkLodVertices(writer, meshes, lodMeshes),
    drawCallsLod0: baseDraws + scatterRes.lod0Draws,
  };
};

/** Builds and encodes one terrain chunk GLB with 2D greedy LOD0/1/2, water, flora, and scatter. */
export const buildSingleChunkGlb = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  heightMin: number,
  heightMax: number,
  props: readonly InstancedWorldProp[],
  scratch?: ChunkColumnScratch,
  settings?: AshfoxSettingsOverride,
) => {
  const chunkSize = product.heightfield.chunkSize;
  const lods = buildChunkLods(product, originX, originZ, scratch, settings);
  const { boundsMin, boundsMax, sphere } = measureChunkBoundsFromLods(
    [lods.lod0, lods.lod1, lods.lod2],
    [originX, heightMin, originZ],
    [originX + chunkSize, heightMax, originZ + chunkSize],
    (min, max) => expandScatterBounds(props, min, max),
  );
  const resolved = settings ? resolveSettings(settings) : DEFAULT_ASHFOX_SETTINGS;
  const { glbBytes, lodVertices, drawCallsLod0 } = encodeChunkGlbBytes(
    cx,
    cz,
    lods,
    sphere,
    props,
    resolved.water,
    resolved.world.aoStrength,
  );
  return {
    glbBytes,
    lodVertices,
    drawCallsLod0,
    boundsMin,
    boundsMax,
    overhangColliders: lods.lod0.overhangColliders,
  };
};
