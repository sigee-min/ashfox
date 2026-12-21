/**
 * Canonical PCG chunk binary sidecar encoders/validators reusing existing
 * `column_top_u16`, `nav_bitmask_u8`, `ASUB` v1, `AGIB` v1, and `ARAY` v1 wire
 * layouts, plus terrain GLB packing and fail-closed orphan-pair validation.
 */

import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_CELL_COUNT,
  VOXEL_RAY_BRICK_SIZE,
  createVoxelRayBrick,
  encodeVoxelGiPayload,
  encodeVoxelRayPayload,
  voxelGiBrickKey,
  voxelRayBrickCoord,
  voxelRayCellIndex,
  type VoxelGiPayloadBrick,
  type VoxelRayBrick,
} from '../../../../../../../library/sdk/spec/voxelGi';
import {
  WORLD_HEIGHT_BIN_LAYOUT,
  type WorldHeightBinFormat,
} from '../../../../../../../library/sdk/spec/worldManifest';
import { ASUB_WIRE } from '../../../../../../../library/sdk/spec/worldWire';
import { type PcgArtifactKind } from '../../../../../../../library/sdk/spec/pcgTile';
import type { PcgRegionTile } from '../../../../../compiler/world/pcg/evaluate';
import { PCG_OCCUPANCY_FLAGS } from '../../../../../compiler/world/pcg/ownership';
import { encodeSingleMeshGlb } from './artifacts';
import type { PcgTileMesh } from './seams';

/** Encodes a tile heightfield as canonical little-endian `column_top_u16` bytes. */
export const encodePcgHeightSidecar = (
  heights: Float32Array,
  samplesPerAxis: number,
  spacing: number,
  decodeMin: number,
  decodeMax: number,
): { readonly bytes: Uint8Array; readonly format: WorldHeightBinFormat } => {
  const count = samplesPerAxis * samplesPerAxis;
  if (heights.length !== count) {
    throw new Error(`PCG height sidecar: expected ${count} samples, got ${heights.length}`);
  }
  const safeMax = Math.max(decodeMin + 1, decodeMax);
  const span = safeMax - decodeMin;
  const bytes = new Uint8Array(count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i += 1) {
    const u = Math.round(Math.max(0, Math.min(1, (heights[i]! - decodeMin) / span)) * 65535);
    view.setUint16(i * 2, u, true);
  }
  return {
    bytes,
    format: {
      layout: WORLD_HEIGHT_BIN_LAYOUT,
      samplesPerAxis,
      spacing,
      decodeMin,
      decodeMax: safeMax,
    },
  };
};

const isWalkableFlag = (occ: number): boolean =>
  ((occ & PCG_OCCUPANCY_FLAGS.WATER) === 0 || (occ & PCG_OCCUPANCY_FLAGS.BRIDGE) !== 0) &&
  (occ & PCG_OCCUPANCY_FLAGS.PARCEL) === 0;

/** Encodes a bit-packed 2.5D walkability mask matching `encodeChunkNavBin`. */
export const encodePcgNavSidecar = (
  occupancyFlags: Uint8Array,
  navRes: number,
): { readonly bytes: Uint8Array; readonly navRes: number } => {
  const bits = navRes * navRes;
  if (occupancyFlags.length !== bits) {
    throw new Error(`PCG nav sidecar: expected ${bits} flags, got ${occupancyFlags.length}`);
  }
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  for (let i = 0; i < bits; i += 1) {
    if (isWalkableFlag(occupancyFlags[i]!)) {
      bytes[i >> 3]! |= 1 << (i & 7);
    }
  }
  return { bytes, navRes };
};

/** Queries one cell's walkability bit from a canonical `nav_bitmask_u8` sidecar. */
export const decodePcgNavWalkable = (
  bytes: Uint8Array,
  navRes: number,
  lx: number,
  lz: number,
): boolean => {
  const expected = Math.ceil((navRes * navRes) / 8);
  if (bytes.byteLength !== expected) {
    throw new Error(`PCG nav sidecar: expected ${expected} bytes, got ${bytes.byteLength}`);
  }
  if (lx < 0 || lz < 0 || lx >= navRes || lz >= navRes) return false;
  const bitIdx = lz * navRes + lx;
  return ((bytes[bitIdx >> 3]! >>> (bitIdx & 7)) & 1) === 1;
};

/** Encodes tile cave portal spans into canonical `ASUB` v1 binary format when present. */
export const encodePcgSubSidecar = (tile: PcgRegionTile): Uint8Array | undefined => {
  if (tile.caves.length === 0) return undefined;
  const subRes = tile.tileVerts;
  const step = tile.tileSize / Math.max(1, subRes - 1);
  const x0 = tile.coord.tx * tile.tileSize;
  const z0 = tile.coord.tz * tile.tileSize;
  const spans: [number, number, number, number, number][] = [];
  for (let lz = 0; lz < subRes; lz += 1) {
    const wz = z0 + lz * step;
    for (let lx = 0; lx < subRes; lx += 1) {
      const i = lz * subRes + lx;
      if (tile.occupancyField.cavePortalMask[i] === 0) continue;
      const wx = x0 + lx * step;
      const cv = tile.caves.find(
        (c) =>
          Math.hypot(wx - c.entrance[0], wz - c.entrance[2]) <= c.radius + step ||
          (c.exit !== null && Math.hypot(wx - c.exit[0], wz - c.exit[2]) <= c.radius + step),
      );
      if (!cv) continue;
      const floorY = Math.min(cv.entrance[1], tile.parcelField.heights[i]!);
      const flags = ASUB_WIRE.walkable | ASUB_WIRE.portal;
      const skyByte = Math.round(
        Math.max(0, Math.min(1, tile.climate.sunExposure[i]!)) * ASUB_WIRE.skyScale,
      );
      spans.push([i, flags, skyByte, floorY, floorY + Math.max(1.8, cv.height)]);
    }
  }
  if (spans.length === 0) return undefined;
  const w = ASUB_WIRE;
  const bytes = new Uint8Array(w.headerBytes + spans.length * w.recordBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(w.magic, 0);
  view.setUint16(w.versionOff, w.version, true);
  view.setUint16(w.subResOff, subRes, true);
  view.setUint32(w.countOff, spans.length, true);
  for (let i = 0; i < spans.length; i += 1) {
    const [cellIdx, flags, sky, floorY, ceilY] = spans[i]!;
    const off = w.headerBytes + i * w.recordBytes;
    view.setUint16(off + w.cellOff, cellIdx, true);
    view.setUint8(off + w.flagsOff, flags);
    view.setUint8(off + w.skyOff, sky);
    view.setFloat32(off + w.floorOff, floorY, true);
    view.setFloat32(off + w.ceilingOff, ceilY, true);
  }
  return bytes;
};

/** Encodes paired `AGIB` v1 GI brick and `ARAY` v1 ray brick payloads for one region tile. */
export const encodePcgGiRayPair = (
  tile: PcgRegionTile,
): { readonly giBytes: Uint8Array; readonly rayBytes: Uint8Array } => {
  const { tx, tz } = tile.coord;
  const minY = tile.boundsMin[1];
  const maxY = Math.max(minY + 1, tile.boundsMax[1]);
  const opacity = new Float32Array(VOXEL_GI_CELL_COUNT);
  const transmittance = new Float32Array(VOXEL_GI_CELL_COUNT).fill(1);
  const skyVisibility = new Float32Array(VOXEL_GI_CELL_COUNT);
  const albedo = new Float32Array(VOXEL_GI_CELL_COUNT * 3);
  const shR = new Float32Array(VOXEL_GI_CELL_COUNT * 4);
  const shG = new Float32Array(VOXEL_GI_CELL_COUNT * 4);
  const shB = new Float32Array(VOXEL_GI_CELL_COUNT * 4);
  const stride = VOXEL_GI_BRICK_CORE + VOXEL_GI_BRICK_HALO * 2;
  const tv = tile.tileVerts;
  const meanShade = tile.habitat.meanTreeShade;
  for (let pz = 0; pz < stride; pz += 1) {
    const sz = Math.min(tv - 1, Math.floor((pz / stride) * tv));
    for (let px = 0; px < stride; px += 1) {
      const sx = Math.min(tv - 1, Math.floor((px / stride) * tv));
      const si = sz * tv + sx;
      const sun = Math.max(0, Math.min(1, tile.climate.sunExposure[si]! * (1 - meanShade * 0.5)));
      const moist = tile.climate.moisture[si]!;
      const solid = (tile.occupancyField.flags[si]! & PCG_OCCUPANCY_FLAGS.PARCEL) !== 0 ? 0.65 : 0;
      for (let py = 0; py < stride; py += 1) {
        const ci = (pz * stride + px) * stride + py;
        opacity[ci] = py === 0 ? 1 : solid;
        transmittance[ci] = Math.max(0, 1 - opacity[ci]!);
        skyVisibility[ci] = sun;
        albedo[ci * 3] = 0.25 + 0.25 * (1 - moist);
        albedo[ci * 3 + 1] = 0.3 + 0.2 * moist;
        albedo[ci * 3 + 2] = 0.22;
        shR[ci * 4] = sun * albedo[ci * 3]!;
        shG[ci * 4] = sun * albedo[ci * 3 + 1]!;
        shB[ci * 4] = sun * albedo[ci * 3 + 2]!;
      }
    }
  }
  const brick: VoxelGiPayloadBrick = {
    cx: tx,
    cy: 0,
    cz: tz,
    cellScaleM: tile.tileSize / VOXEL_GI_BRICK_CORE,
    boundsMin: tile.boundsMin,
    boundsMax: [tile.boundsMax[0], maxY, tile.boundsMax[2]],
    valid: true,
    staticBounceExcluded: true,
    opacity,
    transmittance,
    skyVisibility,
    albedo,
    shR,
    shG,
    shB,
  };
  const giBytes = encodeVoxelGiPayload(tx, tz, [brick]);
  const rayMap = new Map<string, VoxelRayBrick>();
  const mod8 = (n: number): number =>
    ((n % VOXEL_RAY_BRICK_SIZE) + VOXEL_RAY_BRICK_SIZE) % VOXEL_RAY_BRICK_SIZE;
  const x0 = Math.floor(tile.boundsMin[0]);
  const z0 = Math.floor(tile.boundsMin[2]);
  let minBy = Infinity;
  let maxBy = -Infinity;
  for (let i = 0; i < tv; i += 1) {
    const wx = x0 + Math.floor((i / Math.max(1, tv)) * tile.tileSize);
    const wz = z0 + Math.floor((i / Math.max(1, tv)) * tile.tileSize);
    const wy = Math.floor(
      tile.parcelField.heights[Math.min(tile.parcelField.heights.length - 1, i * tv + i)]!,
    );
    const [bx, by, bz] = [voxelRayBrickCoord(wx), voxelRayBrickCoord(wy), voxelRayBrickCoord(wz)];
    minBy = Math.min(minBy, by);
    maxBy = Math.max(maxBy, by);
    const key = voxelGiBrickKey(bx, by, bz);
    let rb = rayMap.get(key);
    if (!rb) {
      rb = createVoxelRayBrick(bx, by, bz);
      rayMap.set(key, rb);
    }
    const off = voxelRayCellIndex(mod8(wx), mod8(wy), mod8(wz)) * 4;
    rb.albedoOcc[off] = 128;
    rb.albedoOcc[off + 1] = 128;
    rb.albedoOcc[off + 2] = 120;
    rb.albedoOcc[off + 3] = 255;
  }
  const safeMinBy = Number.isFinite(minBy) ? minBy : 0;
  const safeMaxBy = Number.isFinite(maxBy) ? Math.max(safeMinBy, maxBy) : safeMinBy;
  const rayBricks = [...rayMap.values()].sort((a, b) => a.by - b.by || a.bz - b.bz || a.bx - b.bx);
  const rayBytes = encodeVoxelRayPayload(tx, tz, safeMinBy, safeMaxBy, rayBricks);
  return { giBytes, rayBytes };
};

/** Encodes a terrain or HLOD tile mesh into a canonical glTF 2.0 GLB (zero building geometry). */
export const encodePcgTileMeshGlb = (
  name: string,
  mesh: PcgTileMesh,
  level: number,
  hash: number,
): Uint8Array =>
  encodeSingleMeshGlb(
    name,
    {
      positions: mesh.positions,
      normals: mesh.normals,
      uvs: mesh.uvs,
      colors: mesh.colors,
      indices: mesh.indices,
    },
    { ashfoxRole: 'terrain', ashfoxLevel: level, ashfoxTileHash: hash >>> 0 },
  );

/**
 * Validates chunk or HLOD artifact presence and rejects orphan pairs
 * (`gi` <-> `ray`, `height` <-> `nav`, `sub` -> `height`).
 */
export const validatePcgArtifactSet = (
  kinds: ReadonlySet<PcgArtifactKind>,
  isChunk: boolean,
  label: string,
): void => {
  if (isChunk) {
    for (const req of ['mesh', 'height', 'nav'] as const) {
      if (!kinds.has(req)) {
        throw new Error(`PCG artifact set '${label}' missing required chunk artifact '${req}'`);
      }
    }
  } else if (!kinds.has('mesh')) {
    throw new Error(`PCG artifact set '${label}' missing required HLOD artifact 'mesh'`);
  }
  const pairs: ReadonlyArray<readonly [PcgArtifactKind, PcgArtifactKind]> = [
    ['height', 'nav'],
    ['nav', 'height'],
    ['gi', 'ray'],
    ['ray', 'gi'],
    ['sub', 'height'],
  ];
  for (const [a, b] of pairs) {
    if (kinds.has(a) && !kinds.has(b)) {
      throw new Error(`PCG artifact set '${label}' has orphan '${a}' without paired '${b}'`);
    }
  }
};
