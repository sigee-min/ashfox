import type { WorldProduct, WorldScatterInstance } from '../../../compiler/world/contract';
import { computeWorldBaseStep, sampleGridBilinear } from '../../../compiler/world/noise';
import { stringifyCompactDeterministicJson } from '../../json';
import { GltfBinaryWriter } from './binary';
import type { GltfDocument, GltfExtensionName, GltfMaterial, GltfMesh, GltfNode } from './contract';
import { buildGlb } from './glb';
import { compileGltfPrimitive } from './primitive';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from './lodEmit';
import {
  buildGreedyVoxelRegionMesh,
  encodeTerrainGrainPng,
  type GreedyMeshBuffers,
} from './worldMesh';
import { appendChunkScatterNodes, buildScatterMaterial, expandScatterBounds } from './worldScatter';

export const WORLD_LOD_DISTANCES: readonly [number, number, number] = [0, 96, 240];

export interface WorldChunkMeta {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightMin: number;
  readonly heightMax: number;
  readonly worldHeightMin: number;
  readonly worldHeightMax: number;
  readonly lodDistances: readonly [number, number, number];
  readonly drawCallsLod0: number;
  readonly scatterCount: number;
  readonly settlements: readonly string[];
  readonly bridgeCount: number;
}

export interface WorldChunkArtifact {
  readonly cx: number;
  readonly cz: number;
  readonly glbPath: string;
  readonly glbBytes: Uint8Array;
  readonly heightBinPath: string;
  readonly heightBinBytes: Uint8Array;
  readonly metaPath: string;
  readonly metaJson: string;
  readonly meta: WorldChunkMeta;
}

export interface WorldGltfBundle {
  readonly chunks: readonly WorldChunkArtifact[];
  readonly horizonGlbPath: string;
  readonly horizonGlbBytes: Uint8Array;
  readonly horizonDrawCalls: number;
  readonly manifestPath: string;
  readonly manifestJson: string;
}

const buildTerrainMaterials = (writer: GltfBinaryWriter, hasWater: boolean) => {
  const png = encodeTerrainGrainPng();
  const imgIdx = writer.addBufferView(png);
  const materials: GltfMaterial[] = [
    {
      name: 'world_voxel_terrain',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicFactor: 0,
        roughnessFactor: 0.92,
      },
    },
  ];
  if (hasWater) {
    materials.push({
      name: 'world_water',
      pbrMetallicRoughness: {
        baseColorFactor: [0.18, 0.48, 0.76, 0.78],
        metallicFactor: 0.05,
        roughnessFactor: 0.16,
      },
      alphaMode: 'BLEND',
      doubleSided: true,
    });
  }
  return { imgIdx, materials };
};

const encodeChunkHeightBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly bytes: Uint8Array; readonly min: number; readonly max: number } => {
  const hf = product.heightfield;
  const samples = hf.chunkQuads + 1;
  const arr = new Uint16Array(samples * samples);
  const span = Math.max(1e-3, hf.heightMax - hf.heightMin);
  let min = Infinity;
  let max = -Infinity;
  for (let z = 0; z < samples; z += 1) {
    const wz = originZ + (z / hf.chunkQuads) * hf.chunkSize;
    for (let x = 0; x < samples; x += 1) {
      const wx = originX + (x / hf.chunkQuads) * hf.chunkSize;
      const h = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz);
      min = Math.min(min, h);
      max = Math.max(max, h);
      arr[z * samples + x] = Math.round(
        Math.max(0, Math.min(1, (h - hf.heightMin) / span)) * 65535,
      );
    }
  }
  const bytes = new Uint8Array(arr.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < arr.length; i += 1) view.setUint16(i * 2, arr[i]!, true);
  return { bytes, min, max };
};

const chunkScatterInstances = (
  product: WorldProduct,
  x0: number,
  z0: number,
  chunkSize: number,
): WorldScatterInstance[] =>
  product.scatters.filter(
    (s) =>
      s.position[0] >= x0 &&
      s.position[0] < x0 + chunkSize &&
      s.position[2] >= z0 &&
      s.position[2] < z0 + chunkSize,
  );

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: { readonly terrain: GreedyMeshBuffers; readonly water: GreedyMeshBuffers | null },
  waterMatIdx: number,
): number => {
  const prims = [
    compileGltfPrimitive(
      writer,
      reg.terrain.positions,
      reg.terrain.normals,
      reg.terrain.uvs,
      undefined,
      0,
      reg.terrain.indices,
      reg.terrain.colors,
    ),
  ];
  if (reg.water && waterMatIdx >= 0) {
    prims.push(
      compileGltfPrimitive(
        writer,
        reg.water.positions,
        reg.water.normals,
        reg.water.uvs,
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
  const cx = (boundsMin[0] + boundsMax[0]) * 0.5;
  const cy = (boundsMin[1] + boundsMax[1]) * 0.5;
  const cz = (boundsMin[2] + boundsMax[2]) * 0.5;
  const r = Math.hypot(boundsMax[0] - cx, boundsMax[1] - cy, boundsMax[2] - cz);
  return [cx, cy, cz, r];
};

const buildChunkGltfDoc = (
  cx: number,
  cz: number,
  writer: GltfBinaryWriter,
  nodes: GltfNode[],
  meshes: GltfMesh[],
  imgIdx: number,
  materials: GltfMaterial[],
  usesInstancing: boolean,
): GltfDocument => {
  const bin = writer.toUint8Array();
  const used: GltfExtensionName[] = usesInstancing
    ? ['MSFT_lod', 'EXT_mesh_gpu_instancing']
    : ['MSFT_lod'];
  return {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    extensionsUsed: used,
    scene: 0,
    scenes: [{ name: `c_${cx}_${cz}`, nodes: [0] }],
    nodes,
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes,
    images: [{ bufferView: imgIdx, mimeType: 'image/png', name: 'terrain_grain' }],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }],
    textures: [{ sampler: 0, source: 0, name: 'terrain_grain' }],
    materials,
  };
};

const expandPositionsBounds = (
  positions: readonly number[] | undefined,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  if (!positions) return;
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const v = positions[i + k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
};

const measureChunkGeometryBounds = (
  lods: readonly {
    readonly terrain: GreedyMeshBuffers;
    readonly water: GreedyMeshBuffers | null;
  }[],
  scatter: readonly WorldScatterInstance[],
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
  expandScatterBounds(scatter, min, max);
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
  return [lod0Node, lod1Node, lod2Node];
};

const buildSingleChunkGlb = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  heightMin: number,
  heightMax: number,
  scatter: readonly WorldScatterInstance[],
): {
  readonly glbBytes: Uint8Array;
  readonly drawCallsLod0: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} => {
  const hf = product.heightfield;
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const lod0 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep, 2);
  const lod1 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep * 2, 3);
  const lod2 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep * 4, 4);
  const { boundsMin, boundsMax } = measureChunkGeometryBounds(
    [lod0, lod1, lod2],
    scatter,
    [originX, heightMin, originZ],
    [originX + hf.chunkSize, heightMax, originZ + hf.chunkSize],
  );
  const writer = new GltfBinaryWriter(false);
  const hasWater = lod0.water !== null || lod1.water !== null || lod2.water !== null;
  const { imgIdx, materials } = buildTerrainMaterials(writer, hasWater);
  const waterMatIdx = hasWater ? 1 : -1;
  const scatterMatIdx = scatter.length > 0 ? materials.push(buildScatterMaterial()) - 1 : -1;
  const meshes: GltfMesh[] = [];
  const m0 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod0`, lod0, waterMatIdx);
  const m1 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod1`, lod1, waterMatIdx);
  const m2 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod2`, lod2, waterMatIdx);
  const nodes: GltfNode[] = [{ name: `c_${cx}_${cz}` }];
  const children = attachChunkLodHierarchy(nodes, cx, cz, m0, m1, m2, boundsMin, boundsMax);
  const usesInstancing =
    scatterMatIdx >= 0
      ? appendChunkScatterNodes(scatter, writer, meshes, nodes, children, scatterMatIdx)
      : false;
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, meshes, imgIdx, materials, usesInstancing);
  const drawCallsLod0 = (lod0.water ? 2 : 1) + new Set(scatter.map((s) => s.asset)).size;
  return { glbBytes: buildGlb(doc, writer.toUint8Array()), drawCallsLod0, boundsMin, boundsMax };
};

/** Builds a single 1-draw-call macro voxel horizon mesh (`world_horizon.glb`). */
export const buildWorldHorizonGlb = (product: WorldProduct): Uint8Array => {
  const hf = product.heightfield;
  const stepM = Math.max(8, Math.min(16, Math.round(hf.size / 32)));
  const reg = buildGreedyVoxelRegionMesh(
    product,
    -hf.size * 0.5,
    -hf.size * 0.5,
    hf.size,
    stepM,
    4,
  );
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    reg.terrain.positions,
    reg.terrain.normals,
    reg.terrain.uvs,
    undefined,
    0,
    reg.terrain.indices,
    reg.terrain.colors,
  );
  const bin = writer.toUint8Array();
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    scene: 0,
    scenes: [{ name: `${product.id}_horizon`, nodes: [0] }],
    nodes: [{ name: `${product.id}_horizon`, mesh: 0 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes: [{ name: `${product.id}_horizon`, primitives: [prim] }],
    materials: [
      { name: 'world_horizon', pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.94 } },
    ],
  };
  return buildGlb(doc, bin);
};

const collectChunkMeta = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  hBin: { readonly min: number; readonly max: number },
  drawCallsLod0: number,
  scatterCount: number,
): WorldChunkMeta => {
  const hf = product.heightfield;
  const settlements = product.settlements
    .filter(
      (s) =>
        s.at[0] >= originX - s.radius &&
        s.at[0] <= originX + hf.chunkSize + s.radius &&
        s.at[1] >= originZ - s.radius &&
        s.at[1] <= originZ + hf.chunkSize + s.radius,
    )
    .map((s) => s.name);
  const bridgeCount = product.bridges.filter(
    (b) =>
      b.position[0] >= originX &&
      b.position[0] < originX + hf.chunkSize &&
      b.position[2] >= originZ &&
      b.position[2] < originZ + hf.chunkSize,
  ).length;
  return {
    cx,
    cz,
    boundsMin,
    boundsMax,
    heightMin: hBin.min,
    heightMax: hBin.max,
    worldHeightMin: hf.heightMin,
    worldHeightMax: hf.heightMax,
    lodDistances: WORLD_LOD_DISTANCES,
    drawCallsLod0,
    scatterCount,
    settlements,
    bridgeCount,
  };
};

const buildChunkArtifact = (product: WorldProduct, cx: number, cz: number): WorldChunkArtifact => {
  const hf = product.heightfield;
  const originX = -hf.size * 0.5 + cx * hf.chunkSize;
  const originZ = -hf.size * 0.5 + cz * hf.chunkSize;
  const hBin = encodeChunkHeightBin(product, originX, originZ);
  const scatter = chunkScatterInstances(product, originX, originZ, hf.chunkSize);
  const { glbBytes, drawCallsLod0, boundsMin, boundsMax } = buildSingleChunkGlb(
    product,
    cx,
    cz,
    originX,
    originZ,
    hBin.min,
    hBin.max,
    scatter,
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
    scatter.length,
  );
  return {
    cx,
    cz,
    glbPath: `chunks/c_${cx}_${cz}.glb`,
    glbBytes,
    heightBinPath: `chunks/c_${cx}_${cz}.height.bin`,
    heightBinBytes: hBin.bytes,
    metaPath: `chunks/c_${cx}_${cz}.meta.json`,
    metaJson: stringifyCompactDeterministicJson(meta),
    meta,
  };
};

/** Compiles chunked greedy-meshed voxel GLBs, 16-bit height bins, metadata, and 1-draw-call horizon GLB. */
export const buildWorldGltfBundle = (product: WorldProduct): WorldGltfBundle => {
  const hf = product.heightfield;
  const chunks: WorldChunkArtifact[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildChunkArtifact(product, cx, cz));
  }
  const horizonGlbBytes = buildWorldHorizonGlb(product);
  const manifest = {
    schemaVersion: 1,
    id: product.id,
    streaming: product.source.terrain.streaming,
    size: hf.size,
    chunkSize: hf.chunkSize,
    chunksPerAxis: hf.chunksPerAxis,
    seaLevel: hf.seaLevel,
    oceanFloor: hf.oceanFloor,
    heightMin: hf.heightMin,
    heightMax: hf.heightMax,
    atmosphere: product.source.atmosphere,
    regions: product.source.regions,
    settlements: product.settlements,
    roads: product.roads.map((r) => ({
      name: r.name,
      kind: r.kind,
      surface: r.surface,
      width: r.width,
      actualMaxSlope: r.actualMaxSlope,
      pointCount: r.points.length,
    })),
    rivers: product.rivers.map((r) => ({ id: r.id, width: r.width, pointCount: r.points.length })),
    lakes: product.lakes,
    bridges: product.bridges,
    horizonFile: 'world_horizon.glb',
    chunks: chunks.map((c) => c.meta),
  };
  return {
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: 1,
    manifestPath: `${product.id}.world.json`,
    manifestJson: stringifyCompactDeterministicJson(manifest),
  };
};
