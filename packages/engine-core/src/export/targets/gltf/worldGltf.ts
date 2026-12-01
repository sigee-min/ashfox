import type { WorldProduct } from '../../../compiler/world/contract';
import { computeWorldBaseStep } from '../../../compiler/world/noise';
import { stringifyCompactDeterministicJson } from '../../json';
import { GltfBinaryWriter } from './binary';
import type { GltfDocument, GltfExtensionName, GltfMaterial, GltfMesh, GltfNode } from './contract';
import { buildGlb } from './glb';
import { compileGltfPrimitive } from './primitive';
import { computeOrthogonalTangents } from './tangent';
import { buildLodDocumentMetadata, DEFAULT_LOD_HYSTERESIS } from './lodEmit';
import { buildTerrainPbrAtlas } from './worldAtlas';
import { buildDeclaredCanopyGlb } from './worldFeatures';
import {
  WORLD_LOD_DISTANCES,
  collectChunkMeta,
  encodeChunkHeightBin,
  type WorldChunkMeta,
} from './worldChunk';
import {
  buildGreedyVoxelRegionMesh,
  buildWorldHorizonGlb,
  type GreedyMeshBuffers,
} from './worldMesh';
import {
  appendChunkScatterNodes,
  buildScatterMaterial,
  expandScatterBounds,
  poiToInstancedProps,
  type InstancedWorldProp,
} from './worldScatter';

export { WORLD_LOD_DISTANCES, buildWorldHorizonGlb, type WorldChunkMeta };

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
  readonly canopyGlbPath?: string;
  readonly canopyGlbBytes?: Uint8Array;
  readonly manifestPath: string;
  readonly manifestJson: string;
}

const buildTerrainMaterials = (writer: GltfBinaryWriter, hasWater: boolean) => {
  const atlas = buildTerrainPbrAtlas();
  const baseBv = writer.addBufferView(atlas.baseColorPng);
  const mrBv = writer.addBufferView(atlas.metallicRoughnessPng);
  const normBv = writer.addBufferView(atlas.normalPng);
  const materials: GltfMaterial[] = [
    {
      name: 'world_voxel_terrain_pbr',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicRoughnessTexture: { index: 1 },
        metallicFactor: 1,
        roughnessFactor: 1,
      },
      normalTexture: { index: 2, scale: 0.75 },
    },
  ];
  if (hasWater) {
    materials.push({
      name: 'world_water',
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 0.82],
        metallicFactor: 0.04,
        roughnessFactor: 0.12,
      },
      alphaMode: 'BLEND',
      doubleSided: true,
    });
  }
  return { imgBvs: [baseBv, mrBv, normBv] as const, materials };
};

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

const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: {
    readonly terrain: GreedyMeshBuffers;
    readonly water: GreedyMeshBuffers | null;
  },
  waterMatIdx: number,
): number => {
  const tangents = computeOrthogonalTangents(
    reg.terrain.positions,
    reg.terrain.normals,
    reg.terrain.uvs,
    reg.terrain.indices,
  );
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
      tangents,
    ),
  ];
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

const buildChunkGltfDoc = (
  cx: number,
  cz: number,
  writer: GltfBinaryWriter,
  nodes: GltfNode[],
  meshes: GltfMesh[],
  imgBvs: readonly [number, number, number],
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
    images: [
      { bufferView: imgBvs[0], mimeType: 'image/png', name: 'terrain_base' },
      { bufferView: imgBvs[1], mimeType: 'image/png', name: 'terrain_mr' },
      { bufferView: imgBvs[2], mimeType: 'image/png', name: 'terrain_normal' },
    ],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }],
    textures: [
      { sampler: 0, source: 0, name: 'terrain_base' },
      { sampler: 0, source: 1, name: 'terrain_mr' },
      { sampler: 0, source: 2, name: 'terrain_normal' },
    ],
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
  const hf = product.heightfield;
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const lod0 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep, 2);
  const lod1 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep * 2, 3);
  const lod2 = buildGreedyVoxelRegionMesh(product, originX, originZ, hf.chunkSize, baseStep * 4, 4);
  const { boundsMin, boundsMax } = measureChunkGeometryBounds(
    [lod0, lod1, lod2],
    props,
    [originX, heightMin, originZ],
    [originX + hf.chunkSize, heightMax, originZ + hf.chunkSize],
  );
  const writer = new GltfBinaryWriter(false);
  const hasWater = lod0.water !== null || lod1.water !== null || lod2.water !== null;
  const { imgBvs, materials } = buildTerrainMaterials(writer, hasWater);
  const waterMatIdx = hasWater ? 1 : -1;
  const scatterMatIdx = props.length > 0 ? materials.push(buildScatterMaterial()) - 1 : -1;
  const meshes: GltfMesh[] = [];
  const m0 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod0`, lod0, waterMatIdx);
  const m1 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod1`, lod1, waterMatIdx);
  const m2 = pushChunkLodMesh(writer, meshes, `c_${cx}_${cz}_lod2`, lod2, waterMatIdx);
  const nodes: GltfNode[] = [{ name: `c_${cx}_${cz}` }];
  const children = attachChunkLodHierarchy(nodes, cx, cz, m0, m1, m2, boundsMin, boundsMax);
  const usesInstancing =
    scatterMatIdx >= 0
      ? appendChunkScatterNodes(props, writer, meshes, nodes, children, scatterMatIdx)
      : false;
  nodes[0]!.children = children;
  const doc = buildChunkGltfDoc(cx, cz, writer, nodes, meshes, imgBvs, materials, usesInstancing);
  const drawCallsLod0 = (lod0.water ? 2 : 1) + new Set(props.map((s) => s.asset)).size;
  return { glbBytes: buildGlb(doc, writer.toUint8Array()), drawCallsLod0, boundsMin, boundsMax };
};

const buildChunkArtifact = (product: WorldProduct, cx: number, cz: number): WorldChunkArtifact => {
  const hf = product.heightfield;
  const [originX, originZ] = [
    -hf.size * 0.5 + cx * hf.chunkSize,
    -hf.size * 0.5 + cz * hf.chunkSize,
  ];
  const hBin = encodeChunkHeightBin(product, originX, originZ);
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

const buildWorldManifestJson = (
  product: WorldProduct,
  chunks: readonly WorldChunkArtifact[],
  hasCanopy: boolean,
): string => {
  const hf = product.heightfield;
  const atmo = product.source.atmosphere;
  return stringifyCompactDeterministicJson({
    schemaVersion: 2,
    id: product.id,
    streaming: product.source.terrain.streaming,
    size: hf.size,
    chunkSize: hf.chunkSize,
    chunksPerAxis: hf.chunksPerAxis,
    seaLevel: hf.seaLevel,
    oceanFloor: hf.oceanFloor,
    heightMin: hf.heightMin,
    heightMax: hf.heightMax,
    atmosphere: {
      ...atmo,
      alpenglow: atmo.preset === 'golden_hour' || atmo.preset === 'twilight' ? 0.85 : 0.25,
      mieHalo: atmo.preset === 'golden_hour' ? 0.72 : atmo.preset === 'twilight' ? 0.6 : 0.3,
    },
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
    rivers: product.rivers.map((r) => ({
      id: r.id,
      width: r.width,
      pointCount: r.points.length,
    })),
    waterfalls: product.waterfalls,
    lakes: product.lakes,
    crossings: product.crossings,
    bridges: product.bridges,
    caves: product.caves.map((c) => ({
      name: c.name,
      kind: c.kind,
      entrance: c.entrance,
      radius: c.radius,
      walkableCells: c.walkableCells,
    })),
    pois: product.pois,
    horizonFile: 'world_horizon.glb',
    ...(hasCanopy ? { canopyFile: 'world_canopy.glb' } : {}),
    chunks: chunks.map((c) => c.meta),
  });
};

/** Compiles chunked greedy-meshed PBR voxel GLBs, 16-bit height bins, metadata, and 1-draw-call horizon GLB. */
export const buildWorldGltfBundle = (product: WorldProduct): WorldGltfBundle => {
  const hf = product.heightfield;
  const chunks: WorldChunkArtifact[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildChunkArtifact(product, cx, cz));
  }
  const horizonGlbBytes = buildWorldHorizonGlb(product);
  const canopyGlbBytes = buildDeclaredCanopyGlb(product);
  return {
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: 1,
    ...(canopyGlbBytes ? { canopyGlbPath: 'world_canopy.glb', canopyGlbBytes } : {}),
    manifestPath: `${product.id}.world.json`,
    manifestJson: buildWorldManifestJson(product, chunks, canopyGlbBytes !== undefined),
  };
};
