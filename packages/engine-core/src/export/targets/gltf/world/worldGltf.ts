import type { WorldProduct } from '../../../../compiler/world/contract';
import { encodeChunkNavBin } from '../../../../compiler/world/navGraph';
import { computeWorldBaseStep } from '../../../../compiler/world/noise';
import { stringifyCompactDeterministicJson } from '../../../json';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMesh, GltfNode } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from '../lod/lodState';
import { buildDeclaredCanopyGlb } from './worldFeatures';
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
  type GreedyMeshBuffers,
} from './worldMesh';
import { buildChunkRoadRibbon } from './worldRoad';
import {
  appendChunkScatterNodes,
  buildScatterMaterial,
  expandScatterBounds,
  poiToInstancedProps,
  type InstancedWorldProp,
} from './worldScatter';

export { buildDeclaredCanopyGlb, buildWorldHorizonGlb, WORLD_LOD_DISTANCES, type WorldChunkMeta };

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
    buf.colors,
    computeOrthogonalTangents(buf.positions, buf.normals, buf.uvs, buf.indices),
  );

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: {
    readonly terrain: GreedyMeshBuffers;
    readonly water: GreedyMeshBuffers | null;
  },
  waterMatIdx: number,
  roadBuf: GreedyMeshBuffers | null,
  roadMatIdx: number,
): number => {
  const prims = [compileTexturedPrim(writer, reg.terrain, 0)];
  if (roadBuf && roadMatIdx >= 0) prims.push(compileTexturedPrim(writer, roadBuf, roadMatIdx));
  if (reg.water && waterMatIdx >= 0) {
    prims.push(
      compileGltfPrimitive(
        writer,
        reg.water.positions,
        reg.water.normals,
        undefined,
        undefined,
        waterMatIdx,
        reg.water.indices,
        reg.water.colors,
      ),
    );
  }
  return meshes.push({ name, primitives: prims }) - 1;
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
  lods: readonly {
    readonly terrain: GreedyMeshBuffers;
    readonly water: GreedyMeshBuffers | null;
  }[],
  roadPositions: readonly number[] | undefined,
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
  expandPositionsBounds(roadPositions, min, max);
  expandScatterBounds(props, min, max);
  return { boundsMin: min, boundsMax: max };
};

const attachChunkLodHierarchy = (
  nodes: GltfNode[],
  cx: number,
  cz: number,
  m0: number,
  m1: number,
  m2: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
): number[] => {
  const lod2Node = nodes.push({ name: `c_${cx}_${cz}_LOD2`, mesh: m2 }) - 1;
  const lod1Node = nodes.push({ name: `c_${cx}_${cz}_LOD1`, mesh: m1 }) - 1;
  const lod0Node =
    nodes.push({
      name: `c_${cx}_${cz}_LOD0`,
      mesh: m0,
      extensions: { MSFT_lod: { ids: [lod1Node, lod2Node] } },
      extras: { MSFT_screencoverage: [0.55, 0.22, 0.05] },
    }) - 1;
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

const buildChunkLods = (product: WorldProduct, originX: number, originZ: number) => {
  const hf = product.heightfield;
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const lod0 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep, 2);
  const lod1 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep * 2, 3);
  const lod2 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep * 4, 4);
  const roadRibbon = buildChunkRoadRibbon(product, originX, originZ, hf.chunkSize);
  return { lod0, lod1, lod2, roadRibbon };
};

const encodeChunkGlbBytes = (
  cx: number,
  cz: number,
  lods: ReturnType<typeof buildChunkLods>,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  props: readonly InstancedWorldProp[],
): Uint8Array => {
  const { lod0, lod1, lod2, roadRibbon } = lods;
  const writer = new GltfBinaryWriter(false);
  const hasWater = lod0.water !== null || lod1.water !== null || lod2.water !== null;
  const { imgBvs, roadImgBvs, materials, waterMatIdx, roadMatIdx } = buildChunkMaterials(
    writer,
    hasWater,
    roadRibbon !== null,
  );
  const scatterMatIdx = props.length > 0 ? materials.push(buildScatterMaterial()) - 1 : -1;
  const meshes: GltfMesh[] = [];
  const m0 = pushChunkLodMesh(
    writer,
    meshes,
    `c_${cx}_${cz}_lod0`,
    lod0,
    waterMatIdx,
    roadRibbon,
    roadMatIdx,
  );
  const m1 = pushChunkLodMesh(
    writer,
    meshes,
    `c_${cx}_${cz}_lod1`,
    lod1,
    waterMatIdx,
    roadRibbon,
    roadMatIdx,
  );
  const m2 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod2`, lod2, waterMatIdx, null, -1);
  const nodes: GltfNode[] = [{ name: `c_${cx}_${cz}` }];
  const children = attachChunkLodHierarchy(nodes, cx, cz, m0, m1, m2, boundsMin, boundsMax);
  const usesInstancing =
    scatterMatIdx >= 0
      ? appendChunkScatterNodes(props, writer, meshes, nodes, children, scatterMatIdx)
      : false;
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(
    cx,
    cz,
    writer,
    nodes,
    meshes,
    imgBvs,
    roadImgBvs,
    materials,
    usesInstancing,
  );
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
    lods.roadRibbon?.positions,
    props,
    [originX, heightMin, originZ],
    [originX + chunkSize, heightMax, originZ + chunkSize],
  );
  const glbBytes = encodeChunkGlbBytes(cx, cz, lods, boundsMin, boundsMax, props);
  const drawCallsLod0 =
    (lods.lod0.water ? 2 : 1) + (lods.roadRibbon ? 1 : 0) + new Set(props.map((s) => s.asset)).size;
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
    metaJson: stringifyCompactDeterministicJson(meta),
    meta,
  };
};

/** Sorts prebuilt chunks in canonical `(cz, cx)` order and builds horizon, canopy, and manifest. */
export const assembleWorldGltfBundle = (
  product: WorldProduct,
  rawChunks: readonly WorldChunkArtifact[],
  prebuiltHorizon?: Uint8Array,
  prebuiltCanopy?: Uint8Array,
): WorldGltfBundle => {
  const chunks = [...rawChunks].sort((a, b) => a.cz - b.cz || a.cx - b.cx);
  const horizonGlbBytes = prebuiltHorizon ?? buildWorldHorizonGlb(product);
  const canopyGlbBytes =
    prebuiltCanopy !== undefined ? prebuiltCanopy : buildDeclaredCanopyGlb(product);
  return {
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: 1,
    ...(canopyGlbBytes ? { canopyGlbPath: 'world_canopy.glb', canopyGlbBytes } : {}),
    manifestPath: `${product.id}.world.json`,
    manifestJson: buildWorldManifestJson(
      product,
      chunks.map((c) => c.meta),
      canopyGlbBytes !== undefined,
    ),
  };
};

/** Compiles chunked greedy-meshed PBR voxel GLBs, height/nav bins, metadata, and 1-draw-call horizon GLB. */
export const buildWorldGltfBundle = (product: WorldProduct): WorldGltfBundle => {
  const hf = product.heightfield;
  const chunks: WorldChunkArtifact[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildWorldChunkArtifact(product, cx, cz));
  }
  return assembleWorldGltfBundle(product, chunks);
};
