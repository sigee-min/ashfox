import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
} from '../../../../settings';
import type { GltfMesh, GltfNode } from '../contract';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from '../lod/lodState';
import { GltfBinaryWriter } from '../mesh/binary';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { quantizeGltfDocument } from '../mesh/quantize';
import { computePositionsBounds, normalizePositionsWithBounds } from '../mesh/vertexLayout';
import { chunkLodBlockSizes, chunkLodSteps } from './worldBorder';
import type { TerrainMeshBuffers } from './worldBuffer';
import {
  CHUNK_ATLAS_TEXTURE_INDICES,
  TERRAIN_UV_UNIT_SCALE,
  buildChunkGltfDoc,
  buildChunkMaterials,
  chunkTextureSlotLayout,
} from './worldChunk';
import { ensureChunkColumnScratch, type ChunkColumnScratch } from './worldColumns';
import { buildFloraMaterial, compileFloraPrimitive } from './worldFlora';
import { buildTreeLeafBlockMaterial, compileLeafBlocksPrimitive } from './worldLeafBlocks';
import { measureChunkBoundsFromLods, worldLodDistances } from './worldLodRing';
import { buildVoxelRegionMesh, type VoxelRegionMesh } from './worldMesh';
import { buildScatterMaterial, expandScatterBounds, type InstancedWorldProp } from './worldScatter';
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
) => {
  const hasSubSky = Boolean(
    reg.terrain.skyAccess &&
    reg.terrain.skyAccess.length === reg.terrain.positions.length / 3 &&
    reg.terrain.skyAccess.some((v) => v < 0.999),
  );
  const scaledUvs = reg.terrain.uvs.map((v) => Math.round(v * TERRAIN_UV_UNIT_SCALE));
  return [
    compileQuantizedGltfPrimitive(
      writer,
      reg.terrain.positions,
      reg.terrain.normals,
      scaledUvs,
      reg.terrain.indices,
      bounds,
      () => terrainMatIdx,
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
  readonly leaves: number;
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
  leafMatIdx: number,
): {
  readonly water: number;
  readonly flora: number;
  readonly leaves: number;
} => {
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
  const leaves =
    reg.leaves && leafMatIdx >= 0
      ? meshes.push({
          name: `${name}_leaves`,
          primitives: [compileLeafBlocksPrimitive(writer, reg.leaves, bounds, leafMatIdx)],
          extras: { ashfoxRole: 'leaf_shell', ashfoxCastShadow: false },
        }) - 1
      : -1;
  return { water, flora, leaves };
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
  leafMatIdx: number,
): ChunkLodMeshes => {
  const rawBounds = computePositionsBounds([
    reg.terrain.positions,
    ...(reg.water ? [reg.water.positions] : []),
    ...(reg.flora ? [reg.flora.positions] : []),
    ...(reg.leaves ? [reg.leaves.positions] : []),
  ]);
  const xzHalf = Math.max(rawBounds.halfExtent[0], rawBounds.halfExtent[2]);
  const bounds = {
    center: rawBounds.center,
    halfExtent: [xzHalf, rawBounds.halfExtent[1], xzHalf] as const,
  };
  const prims = buildChunkTerrainPrims(writer, reg, terrainMatIdx, includeUv1, bounds);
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
    leafMatIdx,
  );
  return { tier, terrain, ...aux, bounds };
};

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
        extras: { ashfoxTier: lod.tier, ashfoxRole: 'leaf_shell', ashfoxCastShadow: false },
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
            downsample: {
              mode: 'ceilMax',
              layerM: blocks[k]!,
              baseStepM: blocks[0]!,
            },
            scratch: colScratch,
            settings,
          },
    ),
  ) as [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh];
  return {
    lod0: lods[0],
    lod1: lods[1],
    lod2: lods[2],
    distances: worldLodDistances(hf),
  };
};

const buildLodMeshes = (
  writer: GltfBinaryWriter,
  name: string,
  lods: readonly [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh],
  slots: ReturnType<typeof buildChunkMaterials>,
  hasFlora: boolean,
  hasLeaves: boolean,
  hasProps: boolean,
) => {
  const { materials, waterMatIdx, cascadeMatIdx } = slots;
  const texSlots = chunkTextureSlotLayout(hasProps);
  const floraMatIdx = hasFlora ? materials.push(buildFloraMaterial(texSlots.flora)) - 1 : -1;
  const leafMatIdx = hasLeaves ? materials.push(buildTreeLeafBlockMaterial(texSlots.leaf)) - 1 : -1;
  const scatterMatIdx = hasProps
    ? materials.push(buildScatterMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1
    : -1;
  const meshes: GltfMesh[] = [];
  const push = (lod: 0 | 1 | 2, reg: VoxelRegionMesh): ChunkLodMeshes => {
    const useUv1 = hasValidUv1(reg.terrain);
    return pushChunkLodMesh(
      writer,
      meshes,
      `${name}_lod${lod}`,
      lod,
      reg,
      0,
      useUv1,
      waterMatIdx,
      cascadeMatIdx,
      floraMatIdx,
      leafMatIdx,
    );
  };
  return {
    meshes,
    lodMeshes: [push(0, lods[0]), push(1, lods[1]), push(2, lods[2])] as const,
    scatterMatIdx,
    usesTextureTransform: true,
  };
};

const countBaseLod0DrawCalls = (meshes: readonly GltfMesh[], lod0Mesh: ChunkLodMeshes): number =>
  meshes[lod0Mesh.terrain]!.primitives.length +
  (lod0Mesh.water >= 0 ? meshes[lod0Mesh.water]!.primitives.length : 0) +
  (lod0Mesh.flora >= 0 ? meshes[lod0Mesh.flora]!.primitives.length : 0) +
  (lod0Mesh.leaves >= 0 ? meshes[lod0Mesh.leaves]!.primitives.length : 0);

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

const assembleChunkNodes = (
  name: string,
  lods: ReturnType<typeof buildChunkLods>,
  sphere: readonly [number, number, number, number],
  props: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  built: ReturnType<typeof buildLodMeshes>,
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
    built.scatterMatIdx >= 0
      ? appendCoalescedChunkScatter(
          props,
          name,
          writer,
          built.meshes,
          nodes,
          tierNodes,
          built.scatterMatIdx,
          true,
        )
      : { usesInstancing: false, lod0Draws: 0 };
  nodes[0]!.children = children;
  return {
    nodes,
    usesInstancing: scatterRes.usesInstancing,
    drawCallsLod0: baseDraws + scatterRes.lod0Draws,
  };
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
  const lodArr = [lods.lod0, lods.lod1, lods.lod2] as const;
  const slots = buildChunkMaterials(
    writer,
    lodArr.some((r) => Boolean(r.water)),
    waterSettings,
    aoStrength,
    chunkHasWaterCascades(lods),
    hasProps,
  );
  const built = buildLodMeshes(
    writer,
    name,
    lodArr,
    slots,
    Boolean(lods.lod0.flora),
    lodArr.some((r) => Boolean(r.leaves)),
    hasProps,
  );
  const { nodes, usesInstancing, drawCallsLod0 } = assembleChunkNodes(
    name,
    lods,
    sphere,
    props,
    writer,
    built,
  );
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, built.meshes, slots, slots.materials, {
    usesInstancing,
    usesTextureTransform: built.usesTextureTransform,
    includeNormal: hasProps,
  });
  return {
    glbBytes: encodeAndCompressGlb(doc, writer),
    lodVertices: countChunkLodVertices(writer, built.meshes, built.lodMeshes),
    drawCallsLod0,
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
