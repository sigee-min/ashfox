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
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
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
import { bakeChunkMacroTexture } from './worldMacro';
import { buildVoxelRegionMesh, type VoxelRegionMesh } from './worldMesh';
import {
  appendChunkScatterNodes,
  buildScatterMaterial,
  buildTreeFoliageMaterial,
  expandScatterBounds,
  type InstancedWorldProp,
} from './worldScatter';
import { compileWaterPrimitive } from './worldWaterLook';

const hasValidUv1 = (buf: TerrainMeshBuffers): boolean =>
  Boolean(buf.uv1 && buf.uv1.length > 0 && buf.uv1.length === (buf.positions.length / 3) * 2);

const MAX_PRIM_VERTICES = 65532;

const emptyTerrainBuf = (hasUv1: boolean): TerrainMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  ...(hasUv1 ? { uv1: [] } : {}),
  indices: [],
});

const copySplitVertex = (
  src: TerrainMeshBuffers,
  dstBuf: TerrainMeshBuffers,
  remap: Int32Array,
  used: number[],
  v: number,
): number => {
  const existing = remap[v]!;
  if (existing >= 0) return existing;
  const dst = used.length;
  remap[v] = dst;
  used.push(v);
  dstBuf.positions.push(
    src.positions[v * 3]!,
    src.positions[v * 3 + 1]!,
    src.positions[v * 3 + 2]!,
  );
  dstBuf.normals.push(src.normals[v * 3]!, src.normals[v * 3 + 1]!, src.normals[v * 3 + 2]!);
  dstBuf.uvs.push(src.uvs[v * 2]!, src.uvs[v * 2 + 1]!);
  if (dstBuf.uv1 && src.uv1) dstBuf.uv1.push(src.uv1[v * 2]!, src.uv1[v * 2 + 1]!);
  return dst;
};

const flushSplitBatch = (
  out: TerrainMeshBuffers[],
  cur: TerrainMeshBuffers,
  remap: Int32Array,
  used: number[],
  hasUv1: boolean,
): TerrainMeshBuffers => {
  if (cur.indices.length > 0) out.push(cur);
  for (const v of used) remap[v] = -1;
  used.length = 0;
  return emptyTerrainBuf(hasUv1);
};

const splitTerrainBuffers = (buf: TerrainMeshBuffers): readonly TerrainMeshBuffers[] => {
  const vCount = buf.positions.length / 3;
  if (vCount <= MAX_PRIM_VERTICES) return [buf];
  const hasUv1 = hasValidUv1(buf);
  const remap = new Int32Array(vCount).fill(-1);
  const used: number[] = [];
  const out: TerrainMeshBuffers[] = [];
  let cur = emptyTerrainBuf(hasUv1);
  for (let i = 0; i < buf.indices.length; i += 3) {
    const [a, b, c] = [buf.indices[i]!, buf.indices[i + 1]!, buf.indices[i + 2]!];
    const need = (remap[a]! < 0 ? 1 : 0) + (remap[b]! < 0 ? 1 : 0) + (remap[c]! < 0 ? 1 : 0);
    if (used.length + need > MAX_PRIM_VERTICES)
      cur = flushSplitBatch(out, cur, remap, used, hasUv1);
    cur.indices.push(
      copySplitVertex(buf, cur, remap, used, a),
      copySplitVertex(buf, cur, remap, used, b),
      copySplitVertex(buf, cur, remap, used, c),
    );
  }
  flushSplitBatch(out, cur, remap, used, hasUv1);
  return out;
};

// Terrain albedo is the atlas slot alone: no COLOR_0, so no light can be baked per vertex.
const compileTexturedPrim = (
  writer: GltfBinaryWriter,
  buf: TerrainMeshBuffers,
  matIdx: number,
  includeUv1: boolean,
) =>
  compileGltfPrimitive(
    writer,
    buf.positions,
    buf.normals,
    buf.uvs,
    undefined,
    matIdx,
    buf.indices,
    undefined,
    computeOrthogonalTangents(buf.positions, buf.normals, buf.uvs, buf.indices),
    includeUv1 ? buf.uv1 : undefined,
  );

const compileMacroPrim = (writer: GltfBinaryWriter, buf: TerrainMeshBuffers, matIdx: number) =>
  compileGltfPrimitive(writer, buf.positions, buf.normals, buf.uvs, undefined, matIdx, buf.indices);

interface ChunkLodMeshes {
  readonly terrain: number;
  readonly water: number;
  readonly flora: number;
}

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: VoxelRegionMesh,
  terrainMatIdx: number,
  includeUv1: boolean,
  waterMatIdx: number,
  macroMatIdx: number,
  floraMatIdx: number,
): ChunkLodMeshes => {
  const prims = splitTerrainBuffers(reg.terrain).map((sub) =>
    compileTexturedPrim(writer, sub, terrainMatIdx, includeUv1),
  );
  if (reg.tops) prims.push(compileMacroPrim(writer, reg.tops, macroMatIdx));
  const terrain = meshes.push({ name, primitives: prims }) - 1;
  const water =
    reg.water && waterMatIdx >= 0
      ? meshes.push({
          name: `${name}_water`,
          primitives: [compileWaterPrimitive(writer, reg.water, waterMatIdx)],
        }) - 1
      : -1;
  const flora =
    reg.flora && floraMatIdx >= 0
      ? meshes.push({
          name: `${name}_flora`,
          primitives: [compileFloraPrimitive(writer, reg.flora, floraMatIdx)],
        }) - 1
      : -1;
  return { terrain, water, flora };
};

/** One LOD level: terrain node with optional water/flora child nodes, swapped as one unit by MSFT_lod. */
const pushLodNode = (nodes: GltfNode[], name: string, lod: ChunkLodMeshes): GltfNode => {
  const node: GltfNode = { name, mesh: lod.terrain };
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
    expandPositionsBounds(reg.tops?.positions, min, max);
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
  const macro = bakeChunkMacroTexture(product, originX, originZ, colScratch);
  const lods = steps.map((step, k) =>
    buildVoxelRegionMesh(
      product,
      originX,
      originZ,
      hf.chunkSize,
      step,
      k === 0
        ? { scratch: colScratch, reuseScratch: true, settings }
        : {
            downsample: { mode: 'ceilMax', layerM: blocks[k]!, baseStepM: blocks[0]! },
            macroTops: macro.frame,
            scratch: colScratch,
            settings,
          },
    ),
  ) as [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh];
  return { lod0: lods[0], lod1: lods[1], lod2: lods[2], macro, distances: worldLodDistances(hf) };
};

const buildLodMeshes = (
  writer: GltfBinaryWriter,
  name: string,
  lods: readonly [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh],
  slots: ReturnType<typeof buildChunkMaterials>,
  hasFlora: boolean,
  hasProps: boolean,
) => {
  const { materials, waterMatIdx, macroMatIdx } = slots;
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
      macroMatIdx,
      floraMatIdx,
    );
  };
  return {
    meshes,
    lodMeshes: [push(0, lods[0]), push(1, lods[1]), push(2, lods[2])] as const,
    scatterMatIdx,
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
  const ensureFoliageMatIdx = (): number => {
    if (foliageMatIdx < 0) {
      foliageMatIdx = slots.materials.push(buildTreeFoliageMaterial(FLORA_BASE_TEXTURE_INDEX)) - 1;
    }
    return foliageMatIdx;
  };
  return appendChunkScatterNodes(
    props,
    writer,
    meshes,
    nodes,
    children,
    scatterMatIdx,
    ensureFoliageMatIdx,
    maxLod0Draws,
  );
};

const countBaseLod0DrawCalls = (meshes: readonly GltfMesh[], lod0Mesh: ChunkLodMeshes): number =>
  meshes[lod0Mesh.terrain]!.primitives.length +
  (lod0Mesh.water >= 0 ? meshes[lod0Mesh.water]!.primitives.length : 0) +
  (lod0Mesh.flora >= 0 ? meshes[lod0Mesh.flora]!.primitives.length : 0);

const lodPrimVertices = (
  writer: GltfBinaryWriter,
  meshes: readonly GltfMesh[],
  m: ChunkLodMeshes,
): number => {
  const counts = meshes[m.terrain]!.primitives.map(
    (p) => writer.state.accessors[p.attributes.POSITION!]!.count,
  );
  const sum = counts.reduce((a, b) => a + b, 0);
  return sum <= MAX_PRIM_VERTICES ? sum : counts.reduce((a, b) => Math.max(a, b), 0);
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
  const { lod0, lod1, lod2, macro } = lods;
  const writer = new GltfBinaryWriter(false);
  const hasWater = Boolean(lod0.water || lod1.water || lod2.water);
  const slots = buildChunkMaterials(writer, hasWater, macro.roughness, waterSettings, aoStrength);
  const name = `c_${cx}_${cz}`;
  const { meshes, lodMeshes, scatterMatIdx } = buildLodMeshes(
    writer,
    name,
    [lod0, lod1, lod2],
    slots,
    Boolean(lod0.flora),
    props.length > 0,
  );
  const macroImageView = writer.addBufferView(macro.png);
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
    macroImageView,
  });
  return {
    glbBytes: buildGlb(doc, writer.toUint8Array()),
    lodVertices: [
      lodPrimVertices(writer, meshes, lodMeshes[0]),
      lodPrimVertices(writer, meshes, lodMeshes[1]),
      lodPrimVertices(writer, meshes, lodMeshes[2]),
    ] as const,
    drawCallsLod0: baseDraws + scatterRes.lod0Draws,
  };
};

/** Builds and encodes one terrain chunk GLB with LOD0/LOD1/LOD2, macro tops, water, flora, and scatter. */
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
  return { glbBytes, lodVertices, drawCallsLod0, boundsMin, boundsMax };
};
