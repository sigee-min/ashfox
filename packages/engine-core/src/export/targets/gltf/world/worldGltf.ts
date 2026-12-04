import type { WorldProduct } from '../../../../compiler/world/contract';
import { encodeChunkNavBin } from '../../../../compiler/world/navGraph';
import { computeWorldBaseStep } from '../../../../project/world/limits';
import { canonicalJsonString } from '../../../../canonicalJson';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMesh, GltfNode } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from '../lod/lodState';
import { buildDeclaredCanopyGlb } from './worldCanopy';
import {
  WORLD_LOD_DISTANCES,
  buildChunkGltfDoc,
  buildChunkMaterials,
  buildWorldManifestJson,
  collectChunkMeta,
  encodeChunkHeightBin,
  type WorldChunkMeta,
} from './worldChunk';
import {
  buildGreedyVoxelRegionMesh,
  buildWorldHorizonGlb,
  type GreedyVoxelRegion,
} from './worldMesh';
import type { GreedyMeshBuffers } from './worldBuffer';
import { compileWaterPrimitive } from './worldWaterLook';
import {
  appendChunkScatterNodes,
  buildScatterMaterial,
  expandScatterBounds,
  poiToInstancedProps,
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
}

export interface WorldGltfBundle {
  readonly chunks: readonly WorldChunkArtifact[];
  readonly horizonGlbPath: string;
  readonly horizonGlbBytes: Uint8Array;
  readonly horizonDrawCalls: number;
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
  return {
    scatters,
    pois,
    allProps: [...scatters, ...pois] as InstancedWorldProp[],
  };
};

const compileTexturedPrim = (writer: GltfBinaryWriter, buf: GreedyMeshBuffers, matIdx: number) =>
  compileGltfPrimitive(
    writer,
    buf.positions,
    buf.normals,
    buf.uvs,
    undefined,
    matIdx,
    buf.indices,
    linearVertexColors(buf.colors, 4),
    computeOrthogonalTangents(buf.positions, buf.normals, buf.uvs, buf.indices),
  );

interface ChunkLodMeshes {
  readonly terrain: number;
  /** Separate water mesh (its own node beside the terrain), or -1 when the LOD has no water. */
  readonly water: number;
}

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: GreedyVoxelRegion,
  waterMatIdx: number,
): ChunkLodMeshes => {
  const terrain =
    meshes.push({ name, primitives: [compileTexturedPrim(writer, reg.terrain, 0)] }) - 1;
  const water =
    reg.water && waterMatIdx >= 0
      ? meshes.push({
          name: `${name}_water`,
          primitives: [compileWaterPrimitive(writer, reg.water, waterMatIdx)],
        }) - 1
      : -1;
  return { terrain, water };
};

/** One LOD level: a terrain node whose water (if any) is a child node, so MSFT_lod swaps both. */
const pushLodNode = (nodes: GltfNode[], name: string, lod: ChunkLodMeshes): GltfNode => {
  const node: GltfNode = { name, mesh: lod.terrain };
  if (lod.water >= 0) node.children = [nodes.push({ name: `${name}_water`, mesh: lod.water }) - 1];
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
  lods: readonly GreedyVoxelRegion[],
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
  }
  expandScatterBounds(props, min, max);
  return { boundsMin: min, boundsMax: max };
};

const attachChunkLodHierarchy = (
  nodes: GltfNode[],
  cx: number,
  cz: number,
  lods: readonly [ChunkLodMeshes, ChunkLodMeshes, ChunkLodMeshes],
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
): number[] => {
  const lod2Node = nodes.push(pushLodNode(nodes, `c_${cx}_${cz}_LOD2`, lods[2])) - 1;
  const lod1Node = nodes.push(pushLodNode(nodes, `c_${cx}_${cz}_LOD1`, lods[1])) - 1;
  const lod0 = pushLodNode(nodes, `c_${cx}_${cz}_LOD0`, lods[0]);
  lod0.extensions = { MSFT_lod: { ids: [lod1Node, lod2Node] } };
  lod0.extras = { MSFT_screencoverage: [0.55, 0.22, 0.05] };
  const lod0Node = nodes.push(lod0) - 1;
  nodes[0]!.extras = {
    ashfox: {
      lod: buildLodDocumentMetadata(
        WORLD_LOD_DISTANCES,
        chunkBoundingSphere(boundsMin, boundsMax),
        DEFAULT_LOD_HYSTERESIS,
      ),
    },
  };
  return [lod0Node];
};

/** Chunk LOD0..2 sampling: step multiple of the world base step and skirt depth per level. */
export const CHUNK_LOD_PLAN = [
  { stepFactor: 1, skirt: 2 },
  { stepFactor: 2, skirt: 3 },
  { stepFactor: 4, skirt: 4 },
] as const;

const buildChunkLods = (product: WorldProduct, originX: number, originZ: number) => {
  const hf = product.heightfield;
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const [lod0, lod1, lod2] = CHUNK_LOD_PLAN.map(({ stepFactor, skirt }) =>
    buildGreedyVoxelRegionMesh(
      product,
      originX,
      originZ,
      hf.chunkSize,
      baseStep * stepFactor,
      skirt,
    ),
  ) as [GreedyVoxelRegion, GreedyVoxelRegion, GreedyVoxelRegion];
  return { lod0, lod1, lod2 };
};

const encodeChunkGlbBytes = (
  cx: number,
  cz: number,
  lods: ReturnType<typeof buildChunkLods>,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  props: readonly InstancedWorldProp[],
): Uint8Array => {
  const { lod0, lod1, lod2 } = lods;
  const writer = new GltfBinaryWriter(false);
  const hasWater = lod0.water !== null || lod1.water !== null || lod2.water !== null;
  const slots = buildChunkMaterials(writer, hasWater);
  const { materials, waterMatIdx } = slots;
  const scatterMatIdx = props.length > 0 ? materials.push(buildScatterMaterial()) - 1 : -1;
  const meshes: GltfMesh[] = [];
  const m0 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod0`, lod0, waterMatIdx);
  const m1 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod1`, lod1, waterMatIdx);
  const m2 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod2`, lod2, waterMatIdx);
  const nodes: GltfNode[] = [{ name: `c_${cx}_${cz}` }];
  const children = attachChunkLodHierarchy(nodes, cx, cz, [m0, m1, m2], boundsMin, boundsMax);
  const usesInstancing =
    scatterMatIdx >= 0
      ? appendChunkScatterNodes(props, writer, meshes, nodes, children, scatterMatIdx)
      : false;
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, meshes, slots, materials, usesInstancing);
  return buildGlb(doc, writer.toUint8Array());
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
): {
  readonly glbBytes: Uint8Array;
  readonly drawCallsLod0: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} => {
  const chunkSize = product.heightfield.chunkSize;
  const lods = buildChunkLods(product, originX, originZ);
  const { boundsMin, boundsMax } = measureChunkGeometryBounds(
    [lods.lod0, lods.lod1, lods.lod2],
    props,
    [originX, heightMin, originZ],
    [originX + chunkSize, heightMax, originZ + chunkSize],
  );
  const glbBytes = encodeChunkGlbBytes(cx, cz, lods, boundsMin, boundsMax, props);
  const drawCallsLod0 = (lods.lod0.water ? 2 : 1) + new Set(props.map((s) => s.asset)).size;
  return { glbBytes, drawCallsLod0, boundsMin, boundsMax };
};

/** Compiles one terrain chunk's GLB, height bin, nav bin, and metadata. */
export const buildWorldChunkArtifact = (
  product: WorldProduct,
  cx: number,
  cz: number,
): WorldChunkArtifact => {
  const hf = product.heightfield;
  const [originX, originZ] = [
    -hf.size * 0.5 + cx * hf.chunkSize,
    -hf.size * 0.5 + cz * hf.chunkSize,
  ];
  const hBin = encodeChunkHeightBin(product, originX, originZ);
  const nav = encodeChunkNavBin(product, originX, originZ);
  const props = chunkPropsInBounds(product, originX, originZ, hf.chunkSize);
  const { glbBytes, drawCallsLod0, boundsMin, boundsMax } = buildSingleChunkGlb(
    product,
    cx,
    cz,
    originX,
    originZ,
    hBin.min,
    hBin.max,
    props.allProps,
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
  return {
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: countGlbPrimitives(horizonGlbBytes),
    ...(canopyGlbBytes ? { canopyGlbPath: 'world_canopy.glb', canopyGlbBytes } : {}),
    manifestPath: `${product.id}.world.json`,
    manifestJson: buildWorldManifestJson(
      product,
      chunks.map((c) => c.meta),
      canopyGlbBytes !== undefined,
    ),
  };
};

/** Compiles chunked greedy-meshed PBR voxel GLBs, height/nav bins, metadata, and the horizon GLB. */
export const buildWorldGltfBundle = (product: WorldProduct): WorldGltfBundle => {
  const hf = product.heightfield;
  const chunks: WorldChunkArtifact[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildWorldChunkArtifact(product, cx, cz));
  }
  return assembleWorldGltfBundle(product, chunks);
};
