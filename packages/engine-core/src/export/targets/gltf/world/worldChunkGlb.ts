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
  FLORA_BASE_TEXTURE_INDEX,
  buildChunkGltfDoc,
  buildChunkMaterials,
  buildTerrainPbrMaterial,
} from './worldChunk';
import { ensureChunkColumnScratch, type ChunkColumnScratch } from './worldColumns';
import { buildFloraMaterial, compileFloraPrimitive } from './worldFlora';
import { worldLodDistances, worldLodScreenCoverage } from './worldLodRing';
import { buildVoxelRegionMesh, type VoxelRegionMesh } from './worldMesh';
import {
  appendChunkScatterNodes,
  buildScatterMaterial,
  buildTreeFoliageMaterial,
  buildTreeLeafBlockMaterial,
  expandScatterBounds,
  type InstancedWorldProp,
} from './worldScatter';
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
      () => true,
      includeUv1 ? reg.terrain.uv1 : undefined,
      hasSubSky ? reg.terrain.skyAccess : undefined,
    ),
  ];
};

interface ChunkLodMeshes {
  readonly terrain: number;
  readonly water: number;
  readonly flora: number;
  readonly bounds: ReturnType<typeof computePositionsBounds>;
}

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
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
  const bounds = computePositionsBounds([
    reg.terrain.positions,
    ...(reg.water ? [reg.water.positions] : []),
    ...(reg.flora ? [reg.flora.positions] : []),
  ]);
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
  const terrain = meshes.push({ name, primitives: prims }) - 1;
  const water =
    reg.water && waterMatIdx >= 0
      ? meshes.push({
          name: `${name}_water`,
          primitives: compileWaterPrimitives(writer, reg.water, waterMatIdx, cascadeMatIdx),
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
        }) - 1
      : -1;
  return { terrain, water, flora, bounds };
};

/** One LOD level: quantized terrain node with optional water/flora child nodes, swapped by MSFT_lod. */
const pushLodNode = (nodes: GltfNode[], name: string, lod: ChunkLodMeshes): GltfNode => {
  const node: GltfNode = {
    name,
    mesh: lod.terrain,
    translation: [...lod.bounds.center],
    scale: [...lod.bounds.halfExtent],
  };
  const children: number[] = [];
  if (lod.water >= 0) children.push(nodes.push({ name: `${name}_water`, mesh: lod.water }) - 1);
  if (lod.flora >= 0) children.push(nodes.push({ name: `${name}_flora`, mesh: lod.flora }) - 1);
  if (children.length > 0) node.children = children;
  return node;
};

const chunkBoundingSphere = (
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
): readonly [number, number, number, number] => {
  const [cx, cy, cz] = [
    (boundsMin[0] + boundsMax[0]) * 0.5,
    (boundsMin[1] + boundsMax[1]) * 0.5,
    (boundsMin[2] + boundsMax[2]) * 0.5,
  ];
  return [cx, cy, cz, Math.hypot(boundsMax[0] - cx, boundsMax[1] - cy, boundsMax[2] - cz)];
};

const expandPositionsBounds = (
  positions: readonly number[] | undefined,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  if (!positions) return;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    if (x < min[0]) min[0] = x;
    if (x > max[0]) max[0] = x;
    if (y < min[1]) min[1] = y;
    if (y > max[1]) max[1] = y;
    if (z < min[2]) min[2] = z;
    if (z > max[2]) max[2] = z;
  }
};

const measureChunkGeometryBounds = (
  lods: readonly VoxelRegionMesh[],
  props: readonly InstancedWorldProp[],
  fallbackMin: readonly [number, number, number],
  fallbackMax: readonly [number, number, number],
): {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} => {
  const min: [number, number, number] = [fallbackMin[0], fallbackMin[1], fallbackMin[2]];
  const max: [number, number, number] = [fallbackMax[0], fallbackMax[1], fallbackMax[2]];
  for (const reg of lods) {
    expandPositionsBounds(reg.terrain.positions, min, max);
    expandPositionsBounds(reg.water?.positions, min, max);
    expandPositionsBounds(reg.flora?.positions, min, max);
  }
  expandScatterBounds(props, min, max);
  return { boundsMin: min, boundsMax: max };
};

/**
 * LOD0 is the root's child; LOD1 and LOD2 hang off it through `MSFT_lod`. Ring distances and
 * `MSFT_screencoverage` come from one formula (`worldLodRing.ts`) on the chunk's bounding sphere.
 */
const attachChunkLodHierarchy = (
  nodes: GltfNode[],
  name: string,
  meshes: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
  distances: readonly [number, number, number],
  sphere: readonly [number, number, number, number],
): number[] => {
  const lod2Node = nodes.push(pushLodNode(nodes, `${name}_LOD2`, meshes[2])) - 1;
  const lod1Node = nodes.push(pushLodNode(nodes, `${name}_LOD1`, meshes[1])) - 1;
  const lod0 = pushLodNode(nodes, `${name}_LOD0`, meshes[0]);
  lod0.extensions = { MSFT_lod: { ids: [lod1Node, lod2Node] } };
  lod0.extras = { MSFT_screencoverage: [...worldLodScreenCoverage(distances, sphere[3])] };
  const lod0Node = nodes.push(lod0) - 1;
  nodes[0]!.extras = {
    ashfox: { lod: buildLodDocumentMetadata(distances, sphere, DEFAULT_LOD_HYSTERESIS) },
  };
  return [lod0Node];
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
  const noAoMatIdx = lods.some((r) => !hasValidUv1(r.terrain))
    ? materials.push(buildTerrainPbrMaterial(0, false, 'world_voxel_terrain_no_ao')) - 1
    : -1;
  const floraMatIdx = hasFlora
    ? materials.push(buildFloraMaterial(FLORA_BASE_TEXTURE_INDEX)) - 1
    : -1;
  const scatterMatIdx = hasProps
    ? materials.push(buildScatterMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1
    : -1;
  const meshes: GltfMesh[] = [];
  const matCache = new Map<string, number>();
  let usesTextureTransform = false;
  const markUvTx = () => {
    usesTextureTransform = true;
  };
  const push = (lod: number, reg: VoxelRegionMesh): ChunkLodMeshes => {
    const useUv1 = hasValidUv1(reg.terrain);
    return pushChunkLodMesh(
      writer,
      meshes,
      `${name}_lod${lod}`,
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
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  scatterMatIdx: number,
  slots: ReturnType<typeof buildChunkMaterials>,
  maxLod0Draws: number,
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  if (scatterMatIdx < 0) return { usesInstancing: false, lod0Draws: 0 };
  let foliageMatIdx = -1;
  let leafBlockMatIdx = -1;
  const ensureFoliageMatIdx = (): number => {
    if (foliageMatIdx < 0) {
      foliageMatIdx = slots.materials.push(buildTreeFoliageMaterial(FLORA_BASE_TEXTURE_INDEX)) - 1;
    }
    return foliageMatIdx;
  };
  const ensureLeafBlockMatIdx = (): number => {
    if (leafBlockMatIdx < 0) {
      leafBlockMatIdx =
        slots.materials.push(buildTreeLeafBlockMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1;
    }
    return leafBlockMatIdx;
  };
  return appendChunkScatterNodes(
    props,
    writer,
    meshes,
    nodes,
    children,
    scatterMatIdx,
    { leafBlock: ensureLeafBlockMatIdx, foliage: ensureFoliageMatIdx },
    maxLod0Draws,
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

const encodeChunkGlbBytes = (
  cx: number,
  cz: number,
  lods: ReturnType<typeof buildChunkLods>,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  props: readonly InstancedWorldProp[],
  waterSettings?: AshfoxWaterSettings,
  aoStrength?: number,
) => {
  const { lod0, lod1, lod2 } = lods;
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
  const hasWater = Boolean(lod0.water || lod1.water || lod2.water);
  const hasCascades =
    hasWaterCascadeGeometry(lod0.water) ||
    hasWaterCascadeGeometry(lod1.water) ||
    hasWaterCascadeGeometry(lod2.water);
  const slots = buildChunkMaterials(writer, hasWater, waterSettings, aoStrength, hasCascades);
  const name = `c_${cx}_${cz}`;
  const { meshes, lodMeshes, scatterMatIdx, usesTextureTransform } = buildLodMeshes(
    writer,
    name,
    [lod0, lod1, lod2],
    slots,
    Boolean(lod0.flora),
    props.length > 0,
  );
  const nodes: GltfNode[] = [{ name }];
  const children = attachChunkLodHierarchy(
    nodes,
    name,
    lodMeshes,
    lods.distances,
    chunkBoundingSphere(boundsMin, boundsMax),
  );
  const baseDraws = countBaseLod0DrawCalls(meshes, lodMeshes[0]);
  const scatterRes = appendFoliageScatter(
    props,
    writer,
    meshes,
    nodes,
    children,
    scatterMatIdx,
    slots,
    Math.max(2, 15 - baseDraws),
  );
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, meshes, slots, slots.materials, {
    usesInstancing: scatterRes.usesInstancing,
    usesTextureTransform,
  });
  const verts = (m: ChunkLodMeshes) =>
    writer.state.accessors[meshes[m.terrain]!.primitives[0]!.attributes.POSITION!]!.count;
  return {
    glbBytes: encodeAndCompressGlb(doc, writer),
    lodVertices: [verts(lodMeshes[0]), verts(lodMeshes[1]), verts(lodMeshes[2])] as const,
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
  const { boundsMin, boundsMax } = measureChunkGeometryBounds(
    [lods.lod0, lods.lod1, lods.lod2],
    props,
    [originX, heightMin, originZ],
    [originX + chunkSize, heightMax, originZ + chunkSize],
  );
  const resolved = settings ? resolveSettings(settings) : DEFAULT_ASHFOX_SETTINGS;
  const { glbBytes, lodVertices, drawCallsLod0 } = encodeChunkGlbBytes(
    cx,
    cz,
    lods,
    boundsMin,
    boundsMax,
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
