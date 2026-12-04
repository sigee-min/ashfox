import type { WorldProduct } from '../../../../compiler/world/contract';
import { encodeChunkNavBin } from '../../../../compiler/world/navGraph';
import { canonicalJsonString } from '../../../../canonicalJson';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
} from '../../../../settings';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMesh, GltfNode } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from '../lod/lodState';
import { buildDeclaredCanopyGlb } from './worldCanopy';
import {
  CHUNK_ATLAS_TEXTURE_INDICES,
  FLORA_BASE_TEXTURE_INDEX,
  buildChunkGltfDoc,
  buildChunkMaterials,
  buildWorldManifestJson,
  buildWorldTerrainTextures,
  collectChunkMeta,
  encodeChunkHeightBin,
  type WorldChunkMeta,
  type WorldTextureArtifact,
} from './worldChunk';
import { buildFloraMaterial, compileFloraPrimitive } from './worldFlora';
import { buildWorldHorizonGlb } from './worldHorizon';
import { chunkLodBlockSizes, chunkLodSteps } from './worldBorder';
import { worldLodDistances, worldLodScreenCoverage } from './worldLodRing';
import { ensureChunkColumnScratch, type ChunkColumnScratch } from './worldColumns';
import { bakeChunkMacroTexture } from './worldMacro';
import { buildVoxelRegionMesh, type VoxelRegionMesh } from './worldMesh';
import type { TerrainMeshBuffers } from './worldBuffer';
import { compileWaterPrimitive } from './worldWaterLook';
import {
  appendChunkScatterNodes,
  buildScatterMaterial,
  expandScatterBounds,
  poiToInstancedProps,
  villagePropsToInstancedProps,
  type InstancedWorldProp,
} from './worldScatter';

export interface WorldChunkArtifact {
  readonly cx: number;
  readonly cz: number;
  readonly glbPath: string;
  readonly glbBytes: Uint8Array;
  readonly heightBinPath: string;
  readonly heightBinBytes: Uint8Array;
  readonly navBinPath: string;
  readonly navBinBytes: Uint8Array;
  readonly metaPath: string;
  readonly metaJson: string;
  readonly meta: WorldChunkMeta;
  /** Shipped terrain-primitive vertex count of each LOD (finest first), for budget gates. */
  readonly lodVertices: readonly [number, number, number];
}

export interface WorldGltfBundle {
  readonly chunks: readonly WorldChunkArtifact[];
  readonly horizonGlbPath: string;
  readonly horizonGlbBytes: Uint8Array;
  readonly horizonDrawCalls: number;
  /** Shared terrain atlas images every chunk GLB references by relative URI. */
  readonly textures: readonly WorldTextureArtifact[];
  readonly canopyGlbPath?: string;
  readonly canopyGlbBytes?: Uint8Array;
  readonly manifestPath: string;
  readonly manifestJson: string;
}

const chunkPropsInBounds = (product: WorldProduct, x0: number, z0: number, chunkSize: number) => {
  const inBox = (x: number, z: number) =>
    x >= x0 && x < x0 + chunkSize && z >= z0 && z < z0 + chunkSize;
  const scatters = product.scatters.filter((s) => inBox(s.position[0], s.position[2]));
  const pois = poiToInstancedProps(product.pois.filter((p) => inBox(p.position[0], p.position[2])));
  const villageProps = villagePropsToInstancedProps(product.settlements, inBox);
  return {
    scatters,
    pois,
    allProps: [...scatters, ...pois, ...villageProps] as InstancedWorldProp[],
  };
};

// Terrain albedo is the atlas slot alone: no COLOR_0, so no light can be baked per vertex.
const compileTexturedPrim = (writer: GltfBinaryWriter, buf: TerrainMeshBuffers, matIdx: number) =>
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
    buf.uv1 && buf.uv1.length > 0 ? buf.uv1 : undefined,
  );

// Macro tops sample a base colour texture only (no normal map), so they carry no tangents.
const compileMacroPrim = (writer: GltfBinaryWriter, buf: TerrainMeshBuffers, matIdx: number) =>
  compileGltfPrimitive(writer, buf.positions, buf.normals, buf.uvs, undefined, matIdx, buf.indices);

interface ChunkLodMeshes {
  readonly terrain: number;
  /** Separate water mesh (its own node beside the terrain), or -1 when the LOD has no water. */
  readonly water: number;
  /** Separate LOD0 ground flora mesh (`world_flora_mask`), or -1 when absent. */
  readonly flora: number;
}

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: VoxelRegionMesh,
  waterMatIdx: number,
  macroMatIdx: number,
  floraMatIdx: number,
): ChunkLodMeshes => {
  const prims = [compileTexturedPrim(writer, reg.terrain, 0)];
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

/**
 * LOD0 samples every block column. LOD1 and LOD2 are 2x and 4x super-voxels of that block grid
 * (ceil-max), so they never dip below LOD0 and their tops sit on their own 2^k height lattice;
 * their tops sample the chunk macro texture baked from the LOD0 blocks (`worldMacro.ts`).
 */
const buildChunkLods = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  scratch?: ChunkColumnScratch,
  settings?: AshfoxSettingsOverride,
) => {
  const hf = product.heightfield;
  const blocks = chunkLodBlockSizes(hf);
  const steps = chunkLodSteps(hf);
  const baseN = Math.max(1, Math.round(hf.chunkSize / steps[0]!));
  const colScratch = ensureChunkColumnScratch(scratch ?? null, baseN * baseN);
  const macro = bakeChunkMacroTexture(product, originX, originZ, colScratch);
  const [lod0, lod1, lod2] = steps.map((step, k) =>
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
            macroTops: macro.frame,
            scratch: colScratch,
            settings,
          },
    ),
  ) as [VoxelRegionMesh, VoxelRegionMesh, VoxelRegionMesh];
  return { lod0, lod1, lod2, macro, distances: worldLodDistances(hf) };
};

const countTerrainVertices = (
  meshes: readonly GltfMesh[],
  writer: GltfBinaryWriter,
  m: ChunkLodMeshes,
): number =>
  meshes[m.terrain]!.primitives.reduce(
    (sum, p) => sum + writer.state.accessors[p.attributes.POSITION!]!.count,
    0,
  );

const encodeChunkGlbBytes = (
  cx: number,
  cz: number,
  lods: ReturnType<typeof buildChunkLods>,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  props: readonly InstancedWorldProp[],
  waterSettings?: AshfoxWaterSettings,
  aoStrength?: number,
): { readonly glbBytes: Uint8Array; readonly lodVertices: readonly [number, number, number] } => {
  const { lod0, lod1, lod2, macro } = lods;
  const writer = new GltfBinaryWriter(false);
  const hasWater = lod0.water !== null || lod1.water !== null || lod2.water !== null;
  const slots = buildChunkMaterials(writer, hasWater, macro.roughness, waterSettings, aoStrength);
  const { materials, waterMatIdx, macroMatIdx } = slots;
  const floraMatIdx = lod0.flora
    ? materials.push(buildFloraMaterial(FLORA_BASE_TEXTURE_INDEX)) - 1
    : -1;
  const scatterMatIdx =
    props.length > 0 ? materials.push(buildScatterMaterial(CHUNK_ATLAS_TEXTURE_INDICES)) - 1 : -1;
  const meshes: GltfMesh[] = [];
  const name = `c_${cx}_${cz}`;
  const push = (lod: number, reg: VoxelRegionMesh): ChunkLodMeshes =>
    pushChunkLodMesh(
      writer,
      meshes,
      `${name}_lod${lod}`,
      reg,
      waterMatIdx,
      macroMatIdx,
      floraMatIdx,
    );
  const lodMeshes = [push(0, lod0), push(1, lod1), push(2, lod2)] as const;
  const macroImageView = writer.addBufferView(macro.png);
  const nodes: GltfNode[] = [{ name }];
  const sphere = chunkBoundingSphere(boundsMin, boundsMax);
  const children = attachChunkLodHierarchy(nodes, name, lodMeshes, lods.distances, sphere);
  const usesInstancing =
    scatterMatIdx >= 0
      ? appendChunkScatterNodes(props, writer, meshes, nodes, children, scatterMatIdx)
      : false;
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, meshes, slots, materials, {
    usesInstancing,
    macroImageView,
  });
  return {
    glbBytes: buildGlb(doc, writer.toUint8Array()),
    lodVertices: [
      countTerrainVertices(meshes, writer, lodMeshes[0]),
      countTerrainVertices(meshes, writer, lodMeshes[1]),
      countTerrainVertices(meshes, writer, lodMeshes[2]),
    ],
  };
};

const buildSingleChunkGlb = (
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
): {
  readonly glbBytes: Uint8Array;
  readonly lodVertices: readonly [number, number, number];
  readonly drawCallsLod0: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} => {
  const chunkSize = product.heightfield.chunkSize;
  const lods = buildChunkLods(product, originX, originZ, scratch, settings);
  const { boundsMin, boundsMax } = measureChunkGeometryBounds(
    [lods.lod0, lods.lod1, lods.lod2],
    props,
    [originX, heightMin, originZ],
    [originX + chunkSize, heightMax, originZ + chunkSize],
  );
  const resolved = settings ? resolveSettings(settings) : DEFAULT_ASHFOX_SETTINGS;
  const { glbBytes, lodVertices } = encodeChunkGlbBytes(
    cx,
    cz,
    lods,
    boundsMin,
    boundsMax,
    props,
    resolved.water,
    resolved.world.aoStrength,
  );
  const drawCallsLod0 =
    (lods.lod0.water ? 2 : 1) + (lods.lod0.flora ? 1 : 0) + new Set(props.map((s) => s.asset)).size;
  return { glbBytes, lodVertices, drawCallsLod0, boundsMin, boundsMax };
};

/** Compiles one terrain chunk's GLB, height bin, nav bin, and metadata. */
export const buildWorldChunkArtifact = (
  product: WorldProduct,
  cx: number,
  cz: number,
  scratch?: ChunkColumnScratch,
  settings?: AshfoxSettingsOverride,
): WorldChunkArtifact => {
  const hf = product.heightfield;
  const [originX, originZ] = [
    -hf.size * 0.5 + cx * hf.chunkSize,
    -hf.size * 0.5 + cz * hf.chunkSize,
  ];
  const hBin = encodeChunkHeightBin(product, originX, originZ);
  const nav = encodeChunkNavBin(product, originX, originZ);
  const props = chunkPropsInBounds(product, originX, originZ, hf.chunkSize);
  const { glbBytes, lodVertices, drawCallsLod0, boundsMin, boundsMax } = buildSingleChunkGlb(
    product,
    cx,
    cz,
    originX,
    originZ,
    hBin.min,
    hBin.max,
    props.allProps,
    scratch,
    settings,
  );
  const meta = collectChunkMeta(
    product,
    cx,
    cz,
    originX,
    originZ,
    boundsMin,
    boundsMax,
    hBin,
    drawCallsLod0,
    props.scatters.length,
    props.pois.length,
    nav.navRes,
  );
  return {
    cx,
    cz,
    glbPath: `chunks/c_${cx}_${cz}.glb`,
    glbBytes,
    heightBinPath: `chunks/c_${cx}_${cz}.height.bin`,
    heightBinBytes: hBin.bytes,
    navBinPath: `chunks/c_${cx}_${cz}.nav.bin`,
    navBinBytes: nav.bytes,
    metaPath: `chunks/c_${cx}_${cz}.meta.json`,
    metaJson: canonicalJsonString(meta),
    meta,
    lodVertices,
  };
};

/** Draw calls of a GLB: one per primitive (terrain, and water when it is present). */
const countGlbPrimitives = (glb: Uint8Array): number => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const json = JSON.parse(
    new TextDecoder().decode(glb.subarray(20, 20 + view.getUint32(12, true))),
  ) as { meshes?: { primitives: unknown[] }[] };
  return (json.meshes ?? []).reduce((sum, mesh) => sum + mesh.primitives.length, 0);
};

/** Sorts prebuilt chunks in canonical `(cz, cx)` order and builds horizon, canopy, and manifest. */
export const assembleWorldGltfBundle = (
  product: WorldProduct,
  rawChunks: readonly WorldChunkArtifact[],
  prebuiltHorizon?: Uint8Array,
  prebuiltCanopy?: Uint8Array,
  settings?: AshfoxSettingsOverride,
): WorldGltfBundle => {
  const chunks = [...rawChunks].sort((a, b) => a.cz - b.cz || a.cx - b.cx);
  // The manifest lists every POI; each must be drawn by exactly one chunk.
  const chunkPois = chunks.reduce((sum, c) => sum + c.meta.poiCount, 0);
  if (chunkPois !== product.pois.length) {
    throw new Error(
      `World ${product.id}: ${product.pois.length} manifest POIs but ${chunkPois} chunk POIs`,
    );
  }
  const horizonGlbBytes = prebuiltHorizon ?? buildWorldHorizonGlb(product);
  const canopyGlbBytes =
    prebuiltCanopy !== undefined ? prebuiltCanopy : buildDeclaredCanopyGlb(product);
  const textures = buildWorldTerrainTextures(settings);
  return {
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: countGlbPrimitives(horizonGlbBytes),
    textures,
    ...(canopyGlbBytes ? { canopyGlbPath: 'world_canopy.glb', canopyGlbBytes } : {}),
    manifestPath: `${product.id}.world.json`,
    manifestJson: buildWorldManifestJson(
      product,
      chunks.map((c) => c.meta),
      canopyGlbBytes !== undefined,
      textures.map((t) => t.path),
    ),
  };
};

/** Compiles chunked greedy-meshed PBR voxel GLBs, height/nav bins, metadata, and the horizon GLB. */
export const buildWorldGltfBundle = (
  product: WorldProduct,
  settings?: AshfoxSettingsOverride,
): WorldGltfBundle => {
  const hf = product.heightfield;
  const n = Math.max(1, Math.round(hf.chunkSize / chunkLodSteps(hf)[0]!));
  const scratch = ensureChunkColumnScratch(null, n * n);
  const chunks: WorldChunkArtifact[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildWorldChunkArtifact(product, cx, cz, scratch, settings));
  }
  return assembleWorldGltfBundle(product, chunks, undefined, undefined, settings);
};
