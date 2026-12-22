import {
  projectLodReferenceDistance,
  type LookQualityTier,
} from '../../../../../../../library/sdk/spec/look';
import {
  PCG_EDGE_SIDES,
  compareTileCoords,
  extractEdgeProfile,
  pcgAffectedEdgeKeys,
  pcgChildCoords,
  pcgNextLevel,
  pcgParentCoord,
  pcgTileKey,
  recomputeGridNormals,
  stitchTileBoundary,
  type PcgEdgeLookup,
  type PcgEdgeProfile,
  type PcgEdgeSide,
  type PcgNeighborLevels,
  type PcgTileCoord,
  type PcgTileMesh,
} from './seams';
import {
  PCG_HLOD_LEVELS,
  PCG_LEVEL_RATIO,
  aggregateMaterialWeights,
  evaluateMacroColor,
  mergeMaterialWeights,
  resolveWaterState,
  sampleBoundedField,
  type PcgFieldSampler,
  type PcgMaterialWeight,
  type PcgTileLevel,
  type PcgVec3,
} from './weathering';

export const PCG_CHUNK_PAYLOAD_LIMIT_BYTES = 2_097_152;
const PCG_DEFAULT_GRID_RES = 16;

export interface PcgLandmarkInput {
  readonly id: string;
  readonly x: number;
  readonly z: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly baseY: number;
  readonly heightM: number;
  readonly color: PcgVec3;
  readonly materialId: number;
}

/** Separate far-field landmark proxy record; never embedded as building triangles in terrain. */
export interface PcgLandmarkProxy {
  readonly id: string;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
  readonly color: PcgVec3;
  readonly materialId: number;
  readonly footprintAreaM2: number;
  readonly heightM: number;
}

/** Compact fixed-size tile summary retained for bottom-up parent reduction and sparse edges. */
export interface PcgTileSummary {
  readonly key: string;
  readonly coord: PcgTileCoord;
  readonly lod: 0 | 1 | 2;
  readonly gridRes: number;
  readonly metricErrorM: number;
  readonly referenceDistanceM: number;
  readonly coverage: number;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
  readonly materialWeights: readonly PcgMaterialWeight[];
  readonly heights: Float32Array;
  readonly minHeights: Float32Array;
  readonly maxHeights: Float32Array;
  readonly waterLevels: Float32Array;
  readonly waterMask: Uint8Array;
  readonly ridgeMasks: Float32Array;
  readonly wetMasks: Float32Array;
  readonly shelterMasks: Float32Array;
  readonly dripMasks: Float32Array;
  readonly wearMasks: Float32Array;
  readonly slopes: Float32Array;
  readonly curvatures: Float32Array;
  readonly colors: Float32Array;
  readonly roughness: Float32Array;
  readonly materialIds: Uint16Array;
  readonly coveredMask: Uint8Array;
  readonly edges: Readonly<Record<PcgEdgeSide, PcgEdgeProfile>>;
  readonly landmarkProxies: readonly PcgLandmarkProxy[];
  readonly triangleCount: number;
  readonly payloadBytes: number;
  readonly scratchBytes: number;
  readonly hash: number;
}

/** Emitted HLOD tile with zero retained descendant references. */
export interface PcgHlodTile extends PcgTileSummary {
  readonly mesh: PcgTileMesh;
  readonly waterMesh: PcgTileMesh | null;
}

export interface PcgHlodOptions {
  readonly gridRes?: number;
  readonly seaLevel?: number;
  readonly snowLineM?: number;
  readonly lodQuality?: LookQualityTier;
  readonly landmarks?: readonly PcgLandmarkInput[];
}

export interface PcgHlodBuildResult {
  readonly summaries: ReadonlyMap<string, PcgTileSummary>;
  readonly tiles: ReadonlyMap<string, PcgHlodTile>;
  readonly rebuiltTileKeys: readonly string[];
  readonly rebuiltEdgeKeys: readonly string[];
  readonly peakScratchBytes: number;
  readonly maxPayloadBytes: number;
  readonly totalTriangles: number;
}

const resolveGridRes = (options?: PcgHlodOptions): number => {
  const res = options?.gridRes ?? PCG_DEFAULT_GRID_RES;
  if (!Number.isInteger(res) || res < PCG_LEVEL_RATIO || res % PCG_LEVEL_RATIO !== 0 || res > 128) {
    throw new Error(`PCG gridRes must be a multiple of ${PCG_LEVEL_RATIO} in [4, 128], got ${res}`);
  }
  return res;
};

const buildQuadIndices = (res: number): Uint16Array => {
  const indices = new Uint16Array(res * res * 6);
  const stride = res + 1;
  let o = 0;
  for (let z = 0; z < res; z += 1) {
    for (let x = 0; x < res; x += 1) {
      const i00 = z * stride + x;
      const i10 = i00 + 1;
      const i01 = i00 + stride;
      const i11 = i01 + 1;
      // CCW viewed from +Y: (0,0) -> (0,1) -> (1,1) and (0,0) -> (1,1) -> (1,0).
      indices[o++] = i00;
      indices[o++] = i01;
      indices[o++] = i11;
      indices[o++] = i00;
      indices[o++] = i11;
      indices[o++] = i10;
    }
  }
  return indices;
};

const buildMeshFromGrids = (
  coord: PcgTileCoord,
  res: number,
  heights: Float32Array,
  colors: Float32Array,
  wetMasks: Float32Array,
  ridgeMasks: Float32Array,
): PcgTileMesh => {
  const stride = res + 1;
  const count = stride * stride;
  const step = coord.level / res;
  const x0 = coord.tx * coord.level;
  const z0 = coord.tz * coord.level;
  const positions = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const weatherAux = new Float32Array(count * 2);
  for (let z = 0; z < stride; z += 1) {
    const wz = z0 + z * step;
    for (let x = 0; x < stride; x += 1) {
      const wx = x0 + x * step;
      const i = z * stride + x;
      positions[i * 3] = wx;
      positions[i * 3 + 1] = heights[i]!;
      positions[i * 3 + 2] = wz;
      // World-space UVs prevent material sliding or jumping across tiles and levels.
      uvs[i * 2] = wx / PCG_HLOD_LEVELS[0];
      uvs[i * 2 + 1] = wz / PCG_HLOD_LEVELS[0];
      weatherAux[i * 2] = wetMasks[i]!;
      weatherAux[i * 2 + 1] = ridgeMasks[i]!;
    }
  }
  const indices = buildQuadIndices(res);
  const normals = recomputeGridNormals(positions, indices);
  return {
    positions,
    normals,
    uvs,
    colors: colors.slice(),
    weatherAux,
    indices,
  };
};

const isInundatedVertex = (
  heights: Float32Array,
  waterLevels: Float32Array,
  waterMask: Uint8Array,
  i: number,
): boolean => waterMask[i] === 1 && waterLevels[i]! > heights[i]! + 0.02;

const resolveVertexWaterY = (
  res: number,
  stride: number,
  x: number,
  z: number,
  heights: Float32Array,
  waterLevels: Float32Array,
  waterMask: Uint8Array,
): number => {
  const i = z * stride + x;
  if (waterMask[i] === 1) return waterLevels[i]!;
  let sum = 0;
  let count = 0;
  const x0n = Math.max(0, x - 1);
  const x1n = Math.min(res, x + 1);
  const z0n = Math.max(0, z - 1);
  const z1n = Math.min(res, z + 1);
  for (let nz = z0n; nz <= z1n; nz += 1) {
    for (let nx = x0n; nx <= x1n; nx += 1) {
      const j = nz * stride + nx;
      if (!isInundatedVertex(heights, waterLevels, waterMask, j)) continue;
      sum += waterLevels[j]!;
      count += 1;
    }
  }
  return count > 0 ? sum / count : heights[i]!;
};

const buildWaterMesh = (
  coord: PcgTileCoord,
  res: number,
  heights: Float32Array,
  waterLevels: Float32Array,
  waterMask: Uint8Array,
  wetMasks: Float32Array,
): PcgTileMesh | null => {
  const stride = res + 1;
  const step = coord.level / res;
  const x0 = coord.tx * coord.level;
  const z0 = coord.tz * coord.level;
  const pos: number[] = [];
  const uv: number[] = [];
  const col: number[] = [];
  const aux: number[] = [];
  const idx: number[] = [];
  const vertMap = new Int32Array(stride * stride).fill(-1);
  const addVert = (x: number, z: number): number => {
    const i = z * stride + x;
    if (vertMap[i]! >= 0) return vertMap[i]!;
    const out = pos.length / 3;
    const wx = x0 + x * step;
    const wz = z0 + z * step;
    const wy = resolveVertexWaterY(res, stride, x, z, heights, waterLevels, waterMask);
    pos.push(wx, wy, wz);
    uv.push(wx / PCG_HLOD_LEVELS[0], wz / PCG_HLOD_LEVELS[0]);
    col.push(0.12, 0.28, 0.38);
    aux.push(Math.max(0.5, wetMasks[i]!), 0);
    vertMap[i] = out;
    return out;
  };
  for (let z = 0; z < res; z += 1) {
    for (let x = 0; x < res; x += 1) {
      const c = [
        z * stride + x,
        z * stride + x + 1,
        (z + 1) * stride + x,
        (z + 1) * stride + x + 1,
      ];
      if (!c.some((i) => isInundatedVertex(heights, waterLevels, waterMask, i))) continue;
      const [i00, i10, i01, i11] = [
        addVert(x, z),
        addVert(x + 1, z),
        addVert(x, z + 1),
        addVert(x + 1, z + 1),
      ];
      idx.push(i00, i01, i11, i00, i11, i10);
    }
  }
  if (idx.length === 0) return null;
  const positions = Float32Array.from(pos);
  const indices = Uint16Array.from(idx);
  return {
    positions,
    normals: recomputeGridNormals(positions, indices),
    uvs: Float32Array.from(uv),
    colors: Float32Array.from(col),
    weatherAux: Float32Array.from(aux),
    indices,
  };
};

const extractAllEdges = (
  coord: PcgTileCoord,
  res: number,
  heights: Float32Array,
  waterLevels: Float32Array,
  waterMask: Uint8Array,
  ridgeMasks: Float32Array,
  wetMasks: Float32Array,
  shelterMasks: Float32Array,
  dripMasks: Float32Array,
  wearMasks: Float32Array,
  colors: Float32Array,
  roughness: Float32Array,
  materialIds: Uint16Array,
): Record<PcgEdgeSide, PcgEdgeProfile> => ({
  nx: extractEdgeProfile(
    coord,
    res,
    'nx',
    heights,
    waterLevels,
    waterMask,
    ridgeMasks,
    wetMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    colors,
    roughness,
    materialIds,
  ),
  px: extractEdgeProfile(
    coord,
    res,
    'px',
    heights,
    waterLevels,
    waterMask,
    ridgeMasks,
    wetMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    colors,
    roughness,
    materialIds,
  ),
  nz: extractEdgeProfile(
    coord,
    res,
    'nz',
    heights,
    waterLevels,
    waterMask,
    ridgeMasks,
    wetMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    colors,
    roughness,
    materialIds,
  ),
  pz: extractEdgeProfile(
    coord,
    res,
    'pz',
    heights,
    waterLevels,
    waterMask,
    ridgeMasks,
    wetMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    colors,
    roughness,
    materialIds,
  ),
});

const filterLandmarkProxies = (
  coord: PcgTileCoord,
  landmarks: readonly PcgLandmarkInput[] | undefined,
): readonly PcgLandmarkProxy[] => {
  if (!landmarks || landmarks.length === 0) return [];
  const x0 = coord.tx * coord.level;
  const z0 = coord.tz * coord.level;
  const x1 = x0 + coord.level;
  const z1 = z0 + coord.level;
  const inset = 0.05;
  const out: PcgLandmarkProxy[] = [];
  for (const lm of landmarks) {
    // Half-open [x0, x1) x [z0, z1) guarantees each landmark belongs to exactly one tile.
    if (lm.x < x0 || lm.x >= x1 || lm.z < z0 || lm.z >= z1) continue;
    const hw = Math.max(0.5, lm.widthM * 0.5);
    const hd = Math.max(0.5, lm.depthM * 0.5);
    const minX = Math.max(x0 + inset, lm.x - hw);
    const maxX = Math.min(x1 - inset, lm.x + hw);
    const minZ = Math.max(z0 + inset, lm.z - hd);
    const maxZ = Math.min(z1 - inset, lm.z + hd);
    out.push({
      id: lm.id,
      boundsMin: [minX, lm.baseY, minZ],
      boundsMax: [maxX, lm.baseY + Math.max(0.5, lm.heightM), maxZ],
      color: [lm.color[0], lm.color[1], lm.color[2]],
      materialId: lm.materialId,
      footprintAreaM2: Math.max(0, maxX - minX) * Math.max(0, maxZ - minZ),
      heightM: Math.max(0.5, lm.heightM),
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

const computeBounds = (
  coord: PcgTileCoord,
  minHeights: Float32Array,
  maxHeights: Float32Array,
  waterMesh: PcgTileMesh | null,
  landmarks: readonly PcgLandmarkProxy[],
  extraMin?: PcgVec3,
  extraMax?: PcgVec3,
): { readonly boundsMin: PcgVec3; readonly boundsMax: PcgVec3 } => {
  let minY = extraMin ? extraMin[1] : Infinity;
  let maxY = extraMax ? extraMax[1] : -Infinity;
  for (let i = 0; i < minHeights.length; i += 1) {
    if (minHeights[i]! < minY) minY = minHeights[i]!;
    if (maxHeights[i]! > maxY) maxY = maxHeights[i]!;
  }
  if (waterMesh) {
    for (let k = 1; k < waterMesh.positions.length; k += 3) {
      const wy = waterMesh.positions[k]!;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;
    }
  }
  for (const lm of landmarks) {
    if (lm.boundsMin[1] < minY) minY = lm.boundsMin[1];
    if (lm.boundsMax[1] > maxY) maxY = lm.boundsMax[1];
  }
  if (!Number.isFinite(minY)) [minY, maxY] = [0, 0];
  return {
    boundsMin: [coord.tx * coord.level, minY, coord.tz * coord.level],
    boundsMax: [(coord.tx + 1) * coord.level, maxY, (coord.tz + 1) * coord.level],
  };
};

const MAX_PAYLOAD_CONTENT_BYTES = PCG_CHUNK_PAYLOAD_LIMIT_BYTES - 4;
const PCG_TILE_MAGIC = 0x484c4f44;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const UTF8_ENCODER = new TextEncoder();

interface TilePayloadInput {
  readonly coord: PcgTileCoord;
  readonly lod: 0 | 1 | 2;
  readonly gridRes: number;
  readonly metricErrorM: number;
  readonly referenceDistanceM: number;
  readonly coverage: number;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
  readonly materialWeights: readonly PcgMaterialWeight[];
  readonly landmarkProxies: readonly PcgLandmarkProxy[];
  readonly minHeights: Float32Array;
  readonly maxHeights: Float32Array;
  readonly waterLevels: Float32Array;
  readonly waterMask: Uint8Array;
  readonly shelterMasks: Float32Array;
  readonly dripMasks: Float32Array;
  readonly wearMasks: Float32Array;
  readonly slopes: Float32Array;
  readonly curvatures: Float32Array;
  readonly roughness: Float32Array;
  readonly materialIds: Uint16Array;
  readonly coveredMask: Uint8Array;
  readonly mesh: PcgTileMesh;
  readonly waterMesh: PcgTileMesh | null;
  readonly edges: Readonly<Record<PcgEdgeSide, PcgEdgeProfile>>;
}

interface TileBinarySink {
  u8(v: number): void;
  u32(v: number): void;
  i32(v: number): void;
  f64(v: number): void;
  bytes(v: Uint8Array): void;
  str(v: string): void;
}

const payloadLimitError = (): Error =>
  new Error(`PCG tile payload exceeds ${PCG_CHUNK_PAYLOAD_LIMIT_BYTES} bytes`);

const addChecked = (current: number, delta: number, limit = MAX_PAYLOAD_CONTENT_BYTES): number => {
  if (!Number.isSafeInteger(delta) || delta < 0 || current > limit - delta) {
    throw payloadLimitError();
  }
  return current + delta;
};

const utf8ByteLengthBounded = (text: string, maxBytes: number): number => {
  if (text.length > maxBytes) throw payloadLimitError();
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) throw payloadLimitError();
  }
  return bytes;
};

const hashRange = (seed: number, view: Uint8Array, length = view.byteLength): number => {
  let h = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    h ^= view[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
};

const writeVec3 = (sink: TileBinarySink, v: PcgVec3): void => {
  sink.f64(v[0]);
  sink.f64(v[1]);
  sink.f64(v[2]);
};

const writeArray = (sink: TileBinarySink, arr: ArrayBufferView): void => {
  sink.u32(arr.byteLength);
  if (arr.byteLength === 0) return;
  if (IS_LITTLE_ENDIAN || arr instanceof Uint8Array) {
    sink.bytes(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
    return;
  }
  const stride = arr instanceof Uint16Array ? 2 : 4;
  const src = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  const tmp = new Uint8Array(arr.byteLength);
  const dst = new DataView(tmp.buffer);
  for (let i = 0; i < arr.byteLength; i += stride) {
    if (stride === 2) dst.setUint16(i, src.getUint16(i, false), true);
    else dst.setUint32(i, src.getUint32(i, false), true);
  }
  sink.bytes(tmp);
};

const writeMesh = (sink: TileBinarySink, mesh: PcgTileMesh): void => {
  writeArray(sink, mesh.positions);
  writeArray(sink, mesh.normals);
  writeArray(sink, mesh.uvs);
  writeArray(sink, mesh.colors);
  writeArray(sink, mesh.weatherAux);
  writeArray(sink, mesh.indices);
};

const writeTileFields = (tile: TilePayloadInput, sink: TileBinarySink): void => {
  sink.u32(PCG_TILE_MAGIC);
  sink.u32(tile.coord.level);
  sink.i32(tile.coord.tx);
  sink.i32(tile.coord.tz);
  sink.u32(tile.lod);
  sink.u32(tile.gridRes);
  sink.f64(tile.metricErrorM);
  sink.f64(tile.referenceDistanceM);
  sink.f64(tile.coverage);
  writeVec3(sink, tile.boundsMin);
  writeVec3(sink, tile.boundsMax);
  sink.u32(tile.materialWeights.length);
  for (const w of tile.materialWeights) {
    sink.u32(w.materialId);
    sink.f64(w.weight);
  }
  sink.u32(tile.landmarkProxies.length);
  for (const lm of tile.landmarkProxies) {
    sink.str(lm.id);
    writeVec3(sink, lm.boundsMin);
    writeVec3(sink, lm.boundsMax);
    writeVec3(sink, lm.color);
    sink.u32(lm.materialId);
    sink.f64(lm.footprintAreaM2);
    sink.f64(lm.heightM);
  }
  writeArray(sink, tile.minHeights);
  writeArray(sink, tile.maxHeights);
  writeArray(sink, tile.waterLevels);
  writeArray(sink, tile.waterMask);
  writeArray(sink, tile.shelterMasks);
  writeArray(sink, tile.dripMasks);
  writeArray(sink, tile.wearMasks);
  writeArray(sink, tile.slopes);
  writeArray(sink, tile.curvatures);
  writeArray(sink, tile.roughness);
  writeArray(sink, tile.materialIds);
  writeArray(sink, tile.coveredMask);
  writeMesh(sink, tile.mesh);
  sink.u8(tile.waterMesh ? 1 : 0);
  if (tile.waterMesh) writeMesh(sink, tile.waterMesh);
  for (const side of PCG_EDGE_SIDES) {
    const e = tile.edges[side];
    writeArray(sink, e.heights);
    writeArray(sink, e.waterLevels);
    writeArray(sink, e.waterMask);
    writeArray(sink, e.ridgeMasks);
    writeArray(sink, e.wetMasks);
    writeArray(sink, e.shelterMasks);
    writeArray(sink, e.dripMasks);
    writeArray(sink, e.wearMasks);
    writeArray(sink, e.colors);
    writeArray(sink, e.roughness);
    writeArray(sink, e.materialIds);
  }
};

const measurePayloadBytes = (tile: TilePayloadInput): number => {
  let count = 0;
  const sink: TileBinarySink = {
    u8: () => {
      count = addChecked(count, 1);
    },
    u32: () => {
      count = addChecked(count, 4);
    },
    i32: () => {
      count = addChecked(count, 4);
    },
    f64: () => {
      count = addChecked(count, 8);
    },
    bytes: (v) => {
      count = addChecked(count, v.byteLength);
    },
    str: (v) => {
      const byteLen = utf8ByteLengthBounded(v, MAX_PAYLOAD_CONTENT_BYTES - count - 4);
      count = addChecked(count, 4 + byteLen);
    },
  };
  writeTileFields(tile, sink);
  return addChecked(count, 4, PCG_CHUNK_PAYLOAD_LIMIT_BYTES);
};

const measureAndHashTile = (
  tile: TilePayloadInput,
): { readonly payloadBytes: number; readonly hash: number } => {
  const scratch = new Uint8Array(256);
  const scratchView = new DataView(scratch.buffer);
  let count = 0;
  let h = 0x811c9dc5;
  const sink: TileBinarySink = {
    u8: (v) => {
      count = addChecked(count, 1);
      h ^= v & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    },
    u32: (v) => {
      count = addChecked(count, 4);
      scratchView.setUint32(0, v >>> 0, true);
      h = hashRange(h, scratch, 4);
    },
    i32: (v) => {
      count = addChecked(count, 4);
      scratchView.setInt32(0, v | 0, true);
      h = hashRange(h, scratch, 4);
    },
    f64: (v) => {
      count = addChecked(count, 8);
      scratchView.setFloat64(0, v === 0 ? 0 : v, true);
      h = hashRange(h, scratch, 8);
    },
    bytes: (v) => {
      count = addChecked(count, v.byteLength);
      h = hashRange(h, v, v.byteLength);
    },
    str: (v) => {
      const byteLen = utf8ByteLengthBounded(v, MAX_PAYLOAD_CONTENT_BYTES - count - 4);
      sink.u32(byteLen);
      count = addChecked(count, byteLen);
      let pos = 0;
      while (pos < v.length) {
        let end = Math.min(v.length, pos + scratch.byteLength);
        if (end < v.length && (v.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1;
        const { read, written } = UTF8_ENCODER.encodeInto(
          pos === 0 && end === v.length ? v : v.slice(pos, end),
          scratch,
        );
        h = hashRange(h, scratch, written);
        pos += read;
      }
    },
  };
  writeTileFields(tile, sink);
  return { payloadBytes: addChecked(count, 4, PCG_CHUNK_PAYLOAD_LIMIT_BYTES), hash: h >>> 0 };
};

const levelTierIndex = (level: PcgTileLevel, lod: 0 | 1 | 2): number => {
  const lvlIdx = PCG_HLOD_LEVELS.indexOf(level);
  return lvlIdx === 0 ? lod : lvlIdx + 2;
};

const allocGrids = (res: number) => {
  const count = (res + 1) * (res + 1);
  return {
    count,
    heights: new Float32Array(count),
    minHeights: new Float32Array(count),
    maxHeights: new Float32Array(count),
    waterLevels: new Float32Array(count),
    waterMask: new Uint8Array(count),
    ridgeMasks: new Float32Array(count),
    wetMasks: new Float32Array(count),
    shelterMasks: new Float32Array(count),
    dripMasks: new Float32Array(count),
    wearMasks: new Float32Array(count),
    slopes: new Float32Array(count),
    curvatures: new Float32Array(count),
    colors: new Float32Array(count * 3),
    roughness: new Float32Array(count),
    materialIds: new Uint16Array(count),
    coveredMask: new Uint8Array(count),
  };
};

const measureQuadMidpointError = (
  coord: PcgTileCoord,
  res: number,
  heights: Float32Array,
  sampler: PcgFieldSampler,
): number => {
  const stride = res + 1;
  const step = coord.level / res;
  const x0 = coord.tx * coord.level;
  const z0 = coord.tz * coord.level;
  let maxErr = 0;
  for (let z = 0; z < res; z += 1) {
    for (let x = 0; x < res; x += 1) {
      const i00 = z * stride + x;
      const diagAvg = 0.5 * (heights[i00]! + heights[i00 + stride + 1]!);
      const mid = sampleBoundedField(sampler, x0 + (x + 0.5) * step, z0 + (z + 0.5) * step, step);
      const err = Math.abs(diagAvg - mid.height);
      if (err > maxErr) maxErr = err;
    }
  }
  return maxErr;
};

/** Builds one 64 m leaf patch (LOD0, LOD1 or LOD2) from bounded shared fields. */
const buildLeafTile = (
  coord: PcgTileCoord,
  sampler: PcgFieldSampler,
  options?: PcgHlodOptions,
  lod: 0 | 1 | 2 = 0,
): PcgHlodTile => {
  if (coord.level !== PCG_HLOD_LEVELS[0]) {
    throw new Error(`Leaf tiles must be ${PCG_HLOD_LEVELS[0]} m, got ${coord.level} m`);
  }
  const baseRes = resolveGridRes(options);
  const res = Math.max(1, baseRes >> lod);
  const quality = options?.lodQuality ?? 'balanced';
  const g = allocGrids(res);
  const stride = res + 1;
  const step = coord.level / res;
  const x0 = coord.tx * coord.level;
  const z0 = coord.tz * coord.level;
  for (let z = 0; z < stride; z += 1) {
    for (let x = 0; x < stride; x += 1) {
      const s = sampleBoundedField(sampler, x0 + x * step, z0 + z * step, step);
      const water = resolveWaterState(s);
      const mc = evaluateMacroColor(s);
      const i = z * stride + x;
      g.heights[i] = s.height;
      g.minHeights[i] = s.minHeight ?? s.height;
      g.maxHeights[i] = s.height;
      g.waterLevels[i] = water.hasSurface ? water.waterLevel : s.height;
      g.waterMask[i] = water.hasSurface ? 1 : 0;
      g.ridgeMasks[i] = mc.ridgeMask;
      g.wetMasks[i] = mc.wetMask;
      g.shelterMasks[i] = mc.weathering.shelter;
      g.dripMasks[i] = mc.weathering.drip;
      g.wearMasks[i] = mc.weathering.wear;
      g.slopes[i] = s.slope;
      g.curvatures[i] = s.curvature;
      g.colors[i * 3] = mc.albedo[0];
      g.colors[i * 3 + 1] = mc.albedo[1];
      g.colors[i * 3 + 2] = mc.albedo[2];
      g.roughness[i] = mc.roughness;
      g.materialIds[i] = s.materialId;
      g.coveredMask[i] = 1;
    }
  }
  const mesh = buildMeshFromGrids(coord, res, g.heights, g.colors, g.wetMasks, g.ridgeMasks);
  const waterMesh = buildWaterMesh(coord, res, g.heights, g.waterLevels, g.waterMask, g.wetMasks);
  const edges = extractAllEdges(
    coord,
    res,
    g.heights,
    g.waterLevels,
    g.waterMask,
    g.ridgeMasks,
    g.wetMasks,
    g.shelterMasks,
    g.dripMasks,
    g.wearMasks,
    g.colors,
    g.roughness,
    g.materialIds,
  );
  const landmarkProxies = lod === 0 ? filterLandmarkProxies(coord, options?.landmarks) : [];
  const { boundsMin, boundsMax } = computeBounds(
    coord,
    g.minHeights,
    g.maxHeights,
    waterMesh,
    landmarkProxies,
  );
  const metricErrorM = measureQuadMidpointError(coord, res, g.heights, sampler);
  const referenceDistanceM = projectLodReferenceDistance(
    metricErrorM,
    levelTierIndex(coord.level, lod),
    quality,
  );
  const materialWeights = aggregateMaterialWeights(g.materialIds);
  const triangleCount = (mesh.indices.length + (waterMesh?.indices.length ?? 0)) / 3;
  const scratchBytes = g.count * 48;
  const { payloadBytes, hash } = measureAndHashTile({
    coord,
    lod,
    gridRes: res,
    metricErrorM,
    referenceDistanceM,
    coverage: 1,
    boundsMin,
    boundsMax,
    materialWeights,
    landmarkProxies,
    ...g,
    mesh,
    waterMesh,
    edges,
  });
  return {
    key: pcgTileKey(coord),
    coord,
    lod,
    gridRes: res,
    metricErrorM,
    referenceDistanceM,
    coverage: 1,
    boundsMin,
    boundsMax,
    materialWeights,
    ...g,
    edges,
    landmarkProxies,
    triangleCount,
    payloadBytes,
    scratchBytes,
    hash,
    mesh,
    waterMesh,
  };
};

/** Builds LOD0, LOD1 and LOD2 patches for one 64 m leaf tile. */
export const buildLeafLodChain = (
  coord: PcgTileCoord,
  sampler: PcgFieldSampler,
  options?: PcgHlodOptions,
): readonly [PcgHlodTile, PcgHlodTile, PcgHlodTile] => [
  buildLeafTile(coord, sampler, options, 0),
  buildLeafTile(coord, sampler, options, 1),
  buildLeafTile(coord, sampler, options, 2),
];

type ParentAcc = {
  sum: number;
  h: number;
  minH: number;
  maxH: number;
  water: number;
  waterSum: number;
  ridge: number;
  wet: number;
  shelter: number;
  drip: number;
  wear: number;
  slope: number;
  curv: number;
  r: number;
  g: number;
  b: number;
  rough: number;
  peakH: number;
  peakW: number;
  mat: number;
  matW: number;
};

const createParentAcc = (): ParentAcc => ({
  sum: 0,
  h: 0,
  minH: Infinity,
  maxH: -Infinity,
  water: 0,
  waterSum: 0,
  ridge: 0,
  wet: 0,
  shelter: 0,
  drip: 0,
  wear: 0,
  slope: 0,
  curv: 0,
  r: 0,
  g: 0,
  b: 0,
  rough: 0,
  peakH: -Infinity,
  peakW: 0,
  mat: 0,
  matW: 0,
});

const sampleParentGridCell = (
  child: PcgTileSummary,
  lx: number,
  lz: number,
  weightOut: ParentAcc,
): void => {
  const stride = child.gridRes + 1;
  const i = lz * stride + lx;
  if (child.coveredMask[i] === 0) return;
  const ridge = child.ridgeMasks[i]!;
  const w = 1;
  weightOut.sum += w;
  weightOut.h += child.heights[i]! * w;
  if (child.minHeights[i]! < weightOut.minH) weightOut.minH = child.minHeights[i]!;
  if (child.maxHeights[i]! > weightOut.maxH) weightOut.maxH = child.maxHeights[i]!;
  if (child.waterMask[i] === 1) {
    weightOut.water += child.waterLevels[i]! * w;
    weightOut.waterSum += w;
  }
  weightOut.ridge += ridge * w;
  weightOut.wet += child.wetMasks[i]! * w;
  weightOut.shelter += child.shelterMasks[i]! * w;
  weightOut.drip += child.dripMasks[i]! * w;
  weightOut.wear += child.wearMasks[i]! * w;
  weightOut.slope += child.slopes[i]! * w;
  weightOut.curv += child.curvatures[i]! * w;
  weightOut.r += child.colors[i * 3]! * w;
  weightOut.g += child.colors[i * 3 + 1]! * w;
  weightOut.b += child.colors[i * 3 + 2]! * w;
  weightOut.rough += child.roughness[i]! * w;
  // Ridge-preserving bias keeps crest silhouettes sharp across 256/1024/4096 m reductions.
  if (
    ridge > weightOut.peakW ||
    (ridge === weightOut.peakW && child.heights[i]! > weightOut.peakH)
  ) {
    weightOut.peakW = ridge;
    weightOut.peakH = child.heights[i]!;
  }
  if (w > weightOut.matW) {
    weightOut.matW = w;
    weightOut.mat = child.materialIds[i]!;
  }
};

const writeParentVertex = (
  grids: ReturnType<typeof allocGrids>,
  i: number,
  acc: ParentAcc,
): void => {
  if (acc.sum <= 0) return;
  const avgH = acc.h / acc.sum;
  const ridgeWeight = Math.min(0.45, acc.peakW * 0.45);
  grids.heights[i] = avgH * (1 - ridgeWeight) + acc.peakH * ridgeWeight;
  grids.minHeights[i] = acc.minH;
  grids.maxHeights[i] = Math.max(acc.maxH, grids.heights[i]!);
  const hasWater = acc.waterSum > 0;
  grids.waterMask[i] = hasWater ? 1 : 0;
  grids.waterLevels[i] = hasWater ? acc.water / acc.waterSum : grids.heights[i]!;
  grids.ridgeMasks[i] = acc.ridge / acc.sum;
  grids.wetMasks[i] = acc.wet / acc.sum;
  grids.shelterMasks[i] = acc.shelter / acc.sum;
  grids.dripMasks[i] = acc.drip / acc.sum;
  grids.wearMasks[i] = acc.wear / acc.sum;
  grids.slopes[i] = acc.slope / acc.sum;
  grids.curvatures[i] = acc.curv / acc.sum;
  grids.colors[i * 3] = acc.r / acc.sum;
  grids.colors[i * 3 + 1] = acc.g / acc.sum;
  grids.colors[i * 3 + 2] = acc.b / acc.sum;
  grids.roughness[i] = acc.rough / acc.sum;
  grids.materialIds[i] = acc.mat;
  grids.coveredMask[i] = 1;
};

const sampleChildNeighborhood = (
  child: PcgTileSummary,
  lx: number,
  lz: number,
  acc: ParentAcc,
): void => {
  const cx0 = Math.max(0, lx - 1);
  const cx1 = Math.min(child.gridRes, lx + 1);
  const cz0 = Math.max(0, lz - 1);
  const cz1 = Math.min(child.gridRes, lz + 1);
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) sampleParentGridCell(child, cx, cz, acc);
  }
};

const fillParentFromSparseChildren = (
  parentCoord: PcgTileCoord,
  res: number,
  sortedChildren: readonly PcgTileSummary[],
): { grids: ReturnType<typeof allocGrids>; childMap: Map<string, PcgTileSummary> } => {
  const grids = allocGrids(res);
  const childMap = new Map<string, PcgTileSummary>();
  for (const child of sortedChildren) childMap.set(`${child.coord.tx}:${child.coord.tz}`, child);
  const stride = res + 1;
  const subStep = res / PCG_LEVEL_RATIO;
  const baseX = parentCoord.tx * PCG_LEVEL_RATIO;
  const baseZ = parentCoord.tz * PCG_LEVEL_RATIO;
  for (let pz = 0; pz < stride; pz += 1) {
    const fz = Math.min(PCG_LEVEL_RATIO - 1, Math.floor((pz / res) * PCG_LEVEL_RATIO));
    for (let px = 0; px < stride; px += 1) {
      const fx = Math.min(PCG_LEVEL_RATIO - 1, Math.floor((px / res) * PCG_LEVEL_RATIO));
      const child = childMap.get(`${baseX + fx}:${baseZ + fz}`);
      if (!child) continue;
      const acc = createParentAcc();
      const lx = Math.min(
        child.gridRes,
        Math.round(((px - fx * subStep) / subStep) * child.gridRes),
      );
      const lz = Math.min(
        child.gridRes,
        Math.round(((pz - fz * subStep) / subStep) * child.gridRes),
      );
      sampleChildNeighborhood(child, lx, lz, acc);
      writeParentVertex(grids, pz * stride + px, acc);
    }
  }
  return { grids, childMap };
};

const findNearestCovered = (
  mask: Uint8Array,
  stride: number,
  x: number,
  z: number,
  fallback: number,
): number => {
  let best = fallback;
  let bestDist = Infinity;
  for (let oz = 0; oz < stride; oz += 1) {
    for (let ox = 0; ox < stride; ox += 1) {
      const j = oz * stride + ox;
      if (mask[j] === 0) continue;
      const d = (ox - x) * (ox - x) + (oz - z) * (oz - z);
      if (d < bestDist) {
        bestDist = d;
        best = j;
      }
    }
  }
  return best;
};

const copyGridVertex = (g: ReturnType<typeof allocGrids>, dst: number, src: number): void => {
  g.heights[dst] = g.heights[src]!;
  g.minHeights[dst] = g.minHeights[src]!;
  g.maxHeights[dst] = g.maxHeights[src]!;
  g.waterLevels[dst] = g.waterLevels[src]!;
  g.waterMask[dst] = g.waterMask[src]!;
  g.ridgeMasks[dst] = g.ridgeMasks[src]!;
  g.wetMasks[dst] = g.wetMasks[src]!;
  g.shelterMasks[dst] = g.shelterMasks[src]!;
  g.dripMasks[dst] = g.dripMasks[src]!;
  g.wearMasks[dst] = g.wearMasks[src]!;
  g.slopes[dst] = g.slopes[src]!;
  g.curvatures[dst] = g.curvatures[src]!;
  g.colors[dst * 3] = g.colors[src * 3]!;
  g.colors[dst * 3 + 1] = g.colors[src * 3 + 1]!;
  g.colors[dst * 3 + 2] = g.colors[src * 3 + 2]!;
  g.roughness[dst] = g.roughness[src]!;
  g.materialIds[dst] = g.materialIds[src]!;
};

const fillUncoveredFromNearest = (res: number, g: ReturnType<typeof allocGrids>): void => {
  const stride = res + 1;
  const fallback = g.coveredMask.indexOf(1);
  if (fallback < 0) return;
  for (let z = 0; z < stride; z += 1) {
    for (let x = 0; x < stride; x += 1) {
      const i = z * stride + x;
      if (g.coveredMask[i] === 1) continue;
      copyGridVertex(g, i, findNearestCovered(g.coveredMask, stride, x, z, fallback));
    }
  }
};

const sampleGridBilinear = (heights: Float32Array, res: number, fx: number, fz: number): number => {
  const cx = Math.max(0, Math.min(res, fx));
  const cz = Math.max(0, Math.min(res, fz));
  const x0 = Math.min(res - 1, Math.floor(cx));
  const z0 = Math.min(res - 1, Math.floor(cz));
  const tx = cx - x0;
  const tz = cz - z0;
  const s = res + 1;
  const h00 = heights[z0 * s + x0]!;
  const h10 = heights[z0 * s + x0 + 1]!;
  const h01 = heights[(z0 + 1) * s + x0]!;
  const h11 = heights[(z0 + 1) * s + x0 + 1]!;
  return (h00 + (h10 - h00) * tx) * (1 - tz) + (h01 + (h11 - h01) * tx) * tz;
};

const computeParentError = (
  parentCoord: PcgTileCoord,
  res: number,
  parentHeights: Float32Array,
  children: readonly PcgTileSummary[],
): number => {
  const pX0 = parentCoord.tx * parentCoord.level;
  const pZ0 = parentCoord.tz * parentCoord.level;
  let maxErr = 0;
  for (const child of children) {
    const cStep = child.coord.level / child.gridRes;
    const cX0 = child.coord.tx * child.coord.level;
    const cZ0 = child.coord.tz * child.coord.level;
    const cStride = child.gridRes + 1;
    let localMax = 0;
    for (let z = 0; z < cStride; z += 1) {
      const fz = ((cZ0 + z * cStep - pZ0) / parentCoord.level) * res;
      for (let x = 0; x < cStride; x += 1) {
        const i = z * cStride + x;
        if (child.coveredMask[i] === 0) continue;
        const fx = ((cX0 + x * cStep - pX0) / parentCoord.level) * res;
        const diff = Math.abs(sampleGridBilinear(parentHeights, res, fx, fz) - child.heights[i]!);
        if (diff > localMax) localMax = diff;
      }
    }
    const total = child.metricErrorM + localMax;
    if (total > maxErr) maxErr = total;
  }
  return maxErr;
};

const mergeLandmarks = (children: readonly PcgTileSummary[]): readonly PcgLandmarkProxy[] => {
  const seen = new Map<string, PcgLandmarkProxy>();
  for (const child of children) {
    for (const lm of child.landmarkProxies) seen.set(lm.id, lm);
  }
  return [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

/**
 * Reduces 1..16 sparse child summaries (two quadtree levels) into one parent HLOD tile without
 * retaining any child tile or mesh references.
 */
const reduceParentTile = (
  parentCoord: PcgTileCoord,
  children: readonly PcgTileSummary[],
  options?: PcgHlodOptions,
): PcgHlodTile => {
  if (children.length === 0) {
    throw new Error(`Cannot reduce empty parent ${pcgTileKey(parentCoord)}`);
  }
  const res = resolveGridRes(options);
  const quality = options?.lodQuality ?? 'balanced';
  // Canonical sort makes reduction strictly byte-identical regardless of input or worker order.
  const sorted = [...children].sort((a, b) => compareTileCoords(a.coord, b.coord));
  const { grids } = fillParentFromSparseChildren(parentCoord, res, sorted);
  fillUncoveredFromNearest(res, grids);
  const mesh = buildMeshFromGrids(
    parentCoord,
    res,
    grids.heights,
    grids.colors,
    grids.wetMasks,
    grids.ridgeMasks,
  );
  const waterMesh = buildWaterMesh(
    parentCoord,
    res,
    grids.heights,
    grids.waterLevels,
    grids.waterMask,
    grids.wetMasks,
  );
  const edges = extractAllEdges(
    parentCoord,
    res,
    grids.heights,
    grids.waterLevels,
    grids.waterMask,
    grids.ridgeMasks,
    grids.wetMasks,
    grids.shelterMasks,
    grids.dripMasks,
    grids.wearMasks,
    grids.colors,
    grids.roughness,
    grids.materialIds,
  );
  const landmarkProxies = mergeLandmarks(sorted);
  const childMinY = Math.min(...sorted.map((c) => c.boundsMin[1]));
  const childMaxY = Math.max(...sorted.map((c) => c.boundsMax[1]));
  const { boundsMin, boundsMax } = computeBounds(
    parentCoord,
    grids.minHeights,
    grids.maxHeights,
    waterMesh,
    landmarkProxies,
    [parentCoord.tx * parentCoord.level, childMinY, parentCoord.tz * parentCoord.level],
    [(parentCoord.tx + 1) * parentCoord.level, childMaxY, (parentCoord.tz + 1) * parentCoord.level],
  );
  const coverage = Math.min(
    1,
    sorted.reduce((acc, c) => acc + c.coverage, 0) / (PCG_LEVEL_RATIO * PCG_LEVEL_RATIO),
  );
  const metricErrorM = computeParentError(parentCoord, res, grids.heights, sorted);
  const referenceDistanceM = projectLodReferenceDistance(
    metricErrorM,
    levelTierIndex(parentCoord.level, 0),
    quality,
  );
  const materialWeights = mergeMaterialWeights(
    sorted.map((c) => c.materialWeights),
    sorted.map((c) => c.coverage),
  );
  const triangleCount = (mesh.indices.length + (waterMesh?.indices.length ?? 0)) / 3;
  const scratchBytes = grids.count * 56;
  const { payloadBytes, hash } = measureAndHashTile({
    coord: parentCoord,
    lod: 0,
    gridRes: res,
    metricErrorM,
    referenceDistanceM,
    coverage,
    boundsMin,
    boundsMax,
    materialWeights,
    landmarkProxies,
    ...grids,
    mesh,
    waterMesh,
    edges,
  });
  return {
    key: pcgTileKey(parentCoord),
    coord: parentCoord,
    lod: 0,
    gridRes: res,
    metricErrorM,
    referenceDistanceM,
    coverage,
    boundsMin,
    boundsMax,
    materialWeights,
    ...grids,
    edges,
    landmarkProxies,
    triangleCount,
    payloadBytes,
    scratchBytes,
    hash,
    mesh,
    waterMesh,
  };
};

/** Drops mesh buffers so ancestors only keep compact fixed-size summaries. */
const summarizeTile = (tile: PcgHlodTile): PcgTileSummary => {
  const { mesh: _m, waterMesh: _w, ...summary } = tile;
  return summary;
};

const reduceAncestorsBottomUp = (
  startLevel: PcgTileLevel,
  parentsToBuild: Set<string>,
  summaries: Map<string, PcgTileSummary>,
  tiles: Map<string, PcgHlodTile>,
  options: PcgHlodOptions | undefined,
  rebuiltTileKeys: string[],
): { peakScratchBytes: number; maxPayloadBytes: number; totalTriangles: number } => {
  let [peakScratchBytes, maxPayloadBytes, totalTriangles] = [0, 0, 0];
  let currentLevel: PcgTileLevel | null = startLevel;
  let pending = parentsToBuild;
  while (currentLevel !== null && pending.size > 0) {
    const nextPending = new Set<string>();
    const orderedKeys = [...pending].sort();
    for (const key of orderedKeys) {
      const [lv, tx, tz] = key.split(':').map(Number);
      const coord: PcgTileCoord = { level: lv as PcgTileLevel, tx: tx!, tz: tz! };
      const present: PcgTileSummary[] = [];
      for (const childCoord of pcgChildCoords(coord)) {
        const hit = summaries.get(pcgTileKey(childCoord));
        if (hit) present.push(hit);
      }
      if (present.length === 0) continue;
      const tile = reduceParentTile(coord, present, options);
      tiles.set(key, tile);
      summaries.set(key, summarizeTile(tile));
      rebuiltTileKeys.push(key);
      if (tile.scratchBytes > peakScratchBytes) peakScratchBytes = tile.scratchBytes;
      if (tile.payloadBytes > maxPayloadBytes) maxPayloadBytes = tile.payloadBytes;
      totalTriangles += tile.triangleCount;
      const parent = pcgParentCoord(coord);
      if (parent) nextPending.add(pcgTileKey(parent));
    }
    currentLevel = pcgNextLevel(currentLevel);
    pending = nextPending;
  }
  return { peakScratchBytes, maxPayloadBytes, totalTriangles };
};

/** Builds 64 m leaves and reduces 256, 1024 and 4096 m ancestors bottom-up in canonical order. */
export const buildHlodPyramid = (
  leafCoords: readonly PcgTileCoord[],
  sampler: PcgFieldSampler,
  options?: PcgHlodOptions,
): PcgHlodBuildResult => {
  const ordered = [...leafCoords].sort(compareTileCoords);
  const summaries = new Map<string, PcgTileSummary>();
  const tiles = new Map<string, PcgHlodTile>();
  const rebuiltTileKeys: string[] = [];
  const edgeKeys = new Set<string>();
  const parents = new Set<string>();
  let [peakScratchBytes, maxPayloadBytes, totalTriangles] = [0, 0, 0];
  for (const coord of ordered) {
    const key = pcgTileKey(coord);
    if (tiles.has(key)) continue;
    const tile = buildLeafTile(coord, sampler, options, 0);
    tiles.set(key, tile);
    summaries.set(key, summarizeTile(tile));
    rebuiltTileKeys.push(key);
    for (const ek of pcgAffectedEdgeKeys(coord)) edgeKeys.add(ek);
    const parent = pcgParentCoord(coord);
    if (parent) parents.add(pcgTileKey(parent));
    if (tile.scratchBytes > peakScratchBytes) peakScratchBytes = tile.scratchBytes;
    if (tile.payloadBytes > maxPayloadBytes) maxPayloadBytes = tile.payloadBytes;
    totalTriangles += tile.triangleCount;
  }
  const upper = reduceAncestorsBottomUp(256, parents, summaries, tiles, options, rebuiltTileKeys);
  return {
    summaries,
    tiles,
    rebuiltTileKeys,
    rebuiltEdgeKeys: [...edgeKeys].sort(),
    peakScratchBytes: Math.max(peakScratchBytes, upper.peakScratchBytes),
    maxPayloadBytes: Math.max(maxPayloadBytes, upper.maxPayloadBytes),
    totalTriangles: totalTriangles + upper.totalTriangles,
  };
};

/** Rebuilds only the edited leaf, its affected edges and its three ancestors (256/1024/4096). */
export const updateHlodLeaf = (
  prevSummaries: ReadonlyMap<string, PcgTileSummary>,
  leafCoord: PcgTileCoord,
  sampler: PcgFieldSampler,
  options?: PcgHlodOptions,
): PcgHlodBuildResult => {
  const summaries = new Map<string, PcgTileSummary>(prevSummaries);
  const tiles = new Map<string, PcgHlodTile>();
  const leaf = buildLeafTile(leafCoord, sampler, options, 0);
  const leafKey = pcgTileKey(leafCoord);
  tiles.set(leafKey, leaf);
  summaries.set(leafKey, summarizeTile(leaf));
  const rebuiltTileKeys: string[] = [leafKey];
  const parent = pcgParentCoord(leafCoord);
  const upper = reduceAncestorsBottomUp(
    256,
    parent ? new Set([pcgTileKey(parent)]) : new Set(),
    summaries,
    tiles,
    options,
    rebuiltTileKeys,
  );
  return {
    summaries,
    tiles,
    rebuiltTileKeys,
    rebuiltEdgeKeys: pcgAffectedEdgeKeys(leafCoord),
    peakScratchBytes: Math.max(leaf.scratchBytes, upper.peakScratchBytes),
    maxPayloadBytes: Math.max(leaf.payloadBytes, upper.maxPayloadBytes),
    totalTriangles: leaf.triangleCount + upper.totalTriangles,
  };
};

/** Produces a watertight tile mesh stitched to mixed neighbors and corners with updated bounds/error. */
export const stitchPyramidTile = (
  tile: PcgHlodTile,
  neighbors: PcgNeighborLevels,
  lookup: PcgEdgeLookup,
  options?: PcgHlodOptions,
): PcgHlodTile => {
  const mesh: PcgTileMesh = {
    positions: tile.mesh.positions.slice(),
    normals: tile.mesh.normals.slice(),
    uvs: tile.mesh.uvs.slice(),
    colors: tile.mesh.colors.slice(),
    weatherAux: tile.mesh.weatherAux.slice(),
    indices: tile.mesh.indices.slice(),
  };
  const waterLevels = tile.waterLevels.slice();
  const waterMask = tile.waterMask.slice();
  const roughness = tile.roughness.slice();
  const shelterMasks = tile.shelterMasks.slice();
  const dripMasks = tile.dripMasks.slice();
  const wearMasks = tile.wearMasks.slice();
  const stitch = stitchTileBoundary(tile.coord, tile.gridRes, mesh, neighbors, lookup, {
    waterLevels,
    waterMask,
    roughness,
    shelterMasks,
    dripMasks,
    wearMasks,
  });
  if (stitch.stitchedEdges === 0 && stitch.stitchedCorners === 0) return tile;
  const heights = tile.heights.slice();
  const colors = tile.colors.slice();
  const wetMasks = tile.wetMasks.slice();
  const ridgeMasks = tile.ridgeMasks.slice();
  const minHeights = tile.minHeights.slice();
  const maxHeights = tile.maxHeights.slice();
  for (let i = 0; i < heights.length; i += 1) {
    const y = mesh.positions[i * 3 + 1]!;
    heights[i] = y;
    if (y < minHeights[i]!) minHeights[i] = y;
    if (y > maxHeights[i]!) maxHeights[i] = y;
    colors[i * 3] = mesh.colors[i * 3]!;
    colors[i * 3 + 1] = mesh.colors[i * 3 + 1]!;
    colors[i * 3 + 2] = mesh.colors[i * 3 + 2]!;
    wetMasks[i] = mesh.weatherAux[i * 2]!;
    ridgeMasks[i] = mesh.weatherAux[i * 2 + 1]!;
  }
  const waterMesh = buildWaterMesh(
    tile.coord,
    tile.gridRes,
    heights,
    waterLevels,
    waterMask,
    wetMasks,
  );
  const edges = extractAllEdges(
    tile.coord,
    tile.gridRes,
    heights,
    waterLevels,
    waterMask,
    ridgeMasks,
    wetMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    colors,
    roughness,
    tile.materialIds,
  );
  const { boundsMin, boundsMax } = computeBounds(
    tile.coord,
    minHeights,
    maxHeights,
    waterMesh,
    tile.landmarkProxies,
    tile.boundsMin,
    tile.boundsMax,
  );
  const metricErrorM = Math.max(tile.metricErrorM, stitch.maxAdjustmentM);
  const referenceDistanceM = projectLodReferenceDistance(
    metricErrorM,
    levelTierIndex(tile.coord.level, tile.lod),
    options?.lodQuality ?? 'balanced',
  );
  const { payloadBytes, hash } = measureAndHashTile({
    coord: tile.coord,
    lod: tile.lod,
    gridRes: tile.gridRes,
    metricErrorM,
    referenceDistanceM,
    coverage: tile.coverage,
    boundsMin,
    boundsMax,
    materialWeights: tile.materialWeights,
    landmarkProxies: tile.landmarkProxies,
    minHeights,
    maxHeights,
    waterLevels,
    waterMask,
    shelterMasks,
    dripMasks,
    wearMasks,
    slopes: tile.slopes,
    curvatures: tile.curvatures,
    roughness,
    materialIds: tile.materialIds,
    coveredMask: tile.coveredMask,
    mesh,
    waterMesh,
    edges,
  });
  return {
    ...tile,
    heights,
    minHeights,
    maxHeights,
    waterLevels,
    waterMask,
    colors,
    roughness,
    wetMasks,
    ridgeMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    edges,
    boundsMin,
    boundsMax,
    metricErrorM,
    referenceDistanceM,
    payloadBytes,
    triangleCount: (mesh.indices.length + (waterMesh?.indices.length ?? 0)) / 3,
    hash,
    mesh,
    waterMesh,
  };
};

/** Encodes a tile deterministically to little-endian bytes for byte-level equality checks. */
export const encodeTileBinary = (tile: PcgHlodTile): Uint8Array => {
  const size = measurePayloadBytes(tile);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let off = 0;
  const reserve = (n: number): number => {
    if (off > bytes.byteLength - n) throw payloadLimitError();
    const pos = off;
    off += n;
    return pos;
  };
  const sink: TileBinarySink = {
    u8: (v) => {
      view.setUint8(reserve(1), v & 0xff);
    },
    u32: (v) => {
      view.setUint32(reserve(4), v >>> 0, true);
    },
    i32: (v) => {
      view.setInt32(reserve(4), v | 0, true);
    },
    f64: (v) => {
      view.setFloat64(reserve(8), v === 0 ? 0 : v, true);
    },
    bytes: (v) => {
      const pos = reserve(v.byteLength);
      bytes.set(v, pos);
    },
    str: (v) => {
      const byteLen = utf8ByteLengthBounded(v, bytes.byteLength - off - 4);
      const lenPos = reserve(4);
      const dataPos = reserve(byteLen);
      const { read, written } = UTF8_ENCODER.encodeInto(
        v,
        bytes.subarray(dataPos, dataPos + byteLen),
      );
      if (read !== v.length || written !== byteLen) {
        throw new Error('PCG tile string encoding length mismatch');
      }
      view.setUint32(lenPos, byteLen, true);
    },
  };
  writeTileFields(tile, sink);
  view.setUint32(reserve(4), tile.hash >>> 0, true);
  if (off !== bytes.byteLength) {
    throw new Error(`PCG tile payload wrote ${off} bytes, expected ${bytes.byteLength}`);
  }
  return bytes;
};
