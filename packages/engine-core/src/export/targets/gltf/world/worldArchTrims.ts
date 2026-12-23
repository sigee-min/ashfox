import { mapTrimQuad, type OrientedTrim } from '../../../../compiler/world/facade';
import { windowToneForBox } from '../../../../compiler/world/windowStyle';
import type { WindowTone, WorldProduct } from '../../../../compiler/world/contract';
import { DIRS6 } from '../../../../compiler/structure/spatial';
import {
  aabbContactOcclusion,
  CONTACT_VISIBILITY_REACH_M,
  FACE_BASIS,
  FACE_CORNER_TABLE,
  finalizeContactVisibility,
} from '../../../../compiler/structure/mesh/lighting';
import { placementWorldDirection, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import type { Vec3 } from '../../../../model/identity';
import type { CubeFaceDirection } from '../../../../model/scene';
import { sourceTable, trimSurfaceLayer } from './surfaceRegistry';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import type { FaceExposureSampler } from './worldSkyExposure';
import { sampleContactQuadUv1, type CornerAoSampler } from './worldVolumeAo';
import { getActiveChunkVolumeForBounds, isSolidAoVoxel } from './worldVolumeAo';

interface WorldBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly faces: readonly CubeFaceDirection[];
  readonly layer: number;
  readonly glass: boolean;
  readonly tone?: WindowTone;
}

type WorldTrim = WorldBoxTrim | OrientedTrim;

const TRIM_INDEX = new WeakMap<WorldProduct, WorldSpatialBins<WorldTrim>>();

export const faceForNormal = ([x, y, z]: Vec3): CubeFaceDirection =>
  y ? (y > 0 ? 'up' : 'down') : x ? (x > 0 ? 'east' : 'west') : z > 0 ? 'south' : 'north';

const indexWorldTrims = (product: WorldProduct): WorldSpatialBins<WorldTrim> => {
  const cached = TRIM_INDEX.get(product);
  if (cached) return cached;
  const index = new WorldSpatialBins<WorldTrim>(product.heightfield.chunkSize);
  const surface = sourceTable(product);
  for (const settlement of product.settlements) {
    for (const placement of stackedPlacements(settlement.placements)) {
      const ref = product.structures?.[placement.structure];
      if (!ref) continue;
      const directions = DIRS6.map((dir) =>
        faceForNormal(placementWorldDirection(placement, FACE_BASIS[dir].normal)),
      );
      for (const trim of ref.facadeTrim ?? []) {
        if (trim.kind === 'oriented') {
          const quad = mapTrimQuad(
            trim.quad,
            (p) => placementWorldPoint(placement, p),
            placementWorldDirection(placement, trim.quad.normal),
          );
          const x = (quad.v0[0] + quad.v2[0]) * 0.5;
          const z = (quad.v0[2] + quad.v2[2]) * 0.5;
          index.add({ minX: x, maxX: x, minZ: z, maxZ: z }, { ...trim, quad });
          continue;
        }
        const a = placementWorldPoint(placement, trim.low);
        const b = placementWorldPoint(placement, trim.high);
        const low: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
        const high: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
        const layer = trimSurfaceLayer(product, trim.tile);
        const rec = surface.records[layer]?.value;
        const glass =
          rec?.material === 'glass' ||
          rec?.finish === 'emissive_glass' ||
          surface.traits[layer]?.paneLod !== undefined;
        index.add(
          { minX: low[0], maxX: high[0], minZ: low[2], maxZ: high[2] },
          {
            kind: 'box',
            low,
            high,
            faces: directions.filter((_, bit) => (trim.skip & (1 << bit)) === 0),
            layer,
            glass,
            tone: glass
              ? windowToneForBox(settlement.windowStyle, low, high, placement.padElevation)
              : undefined,
          },
        );
      }
    }
  }
  TRIM_INDEX.set(product, index);
  return index;
};

/** Caller-local scratch buffers reused across arch face emissions (never global/shared). */
export interface ArchFaceScratch {
  readonly low: [number, number, number];
  readonly high: [number, number, number];
  readonly corners: number[];
  readonly uvs: number[];
  readonly center: [number, number, number];
}

export const createArchFaceScratch = (): ArchFaceScratch => ({
  low: [0, 0, 0],
  high: [0, 0, 0],
  corners: new Array<number>(12).fill(0),
  uvs: new Array<number>(8).fill(0),
  center: [0, 0, 0],
});

const TRIM_CELL_KEY = (gx: number, gy: number, gz: number): number =>
  ((gx + 65536) & 0x1ffff) * 0x400000000 +
  ((gy + 65536) & 0x1ffff) * 0x20000 +
  ((gz + 65536) & 0x1ffff);

const REACH_PAD = CONTACT_VISIBILITY_REACH_M - 1e-6;

const accumulateVoxelContact = (
  vol: ChunkVoxelVolume,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
): number => {
  const cx0 = Math.floor((px - REACH_PAD - vol.originX) / vol.stepM);
  const cx1 = Math.floor((px + REACH_PAD - vol.originX) / vol.stepM);
  const cy0 = Math.max(0, Math.floor((py - REACH_PAD - vol.minY) / vol.stepY));
  const cy1 = Math.min(vol.height - 1, Math.floor((py + REACH_PAD - vol.minY) / vol.stepY));
  const cz0 = Math.floor((pz - REACH_PAD - vol.originZ) / vol.stepM);
  const cz1 = Math.floor((pz + REACH_PAD - vol.originZ) / vol.stepM);
  let occ = 0;
  for (let cz = cz0; cz <= cz1; cz += 1) {
    const bz0 = vol.originZ + cz * vol.stepM;
    for (let cy = cy0; cy <= cy1; cy += 1) {
      const by0 = vol.minY + cy * vol.stepY;
      for (let cx = cx0; cx <= cx1; cx += 1) {
        if (!isSolidAoVoxel(vol, cx, cy, cz)) continue;
        const bx0 = vol.originX + cx * vol.stepM;
        occ += aabbContactOcclusion(
          bx0,
          by0,
          bz0,
          bx0 + vol.stepM,
          by0 + vol.stepY,
          bz0 + vol.stepM,
          px,
          py,
          pz,
          nx,
          ny,
          nz,
        );
        if (occ >= 1) return 1;
      }
    }
  }
  return occ;
};

const TRIM_TIERS = [1, 8, 64] as const;

const insertTrimIntoGrid = (
  grids: Map<number, number[]>[],
  idx: number,
  trim: WorldBoxTrim,
): void => {
  const { low, high } = trim;
  for (let t = 0; t < TRIM_TIERS.length; t += 1) {
    const span = TRIM_TIERS[t]!;
    const x0 = Math.floor(low[0] / span);
    const x1 = Math.floor(high[0] / span);
    const y0 = Math.floor(low[1] / span);
    const y1 = Math.floor(high[1] / span);
    const z0 = Math.floor(low[2] / span);
    const z1 = Math.floor(high[2] / span);
    const volCells = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
    if (t < TRIM_TIERS.length - 1 && volCells > 27) continue;
    const grid = grids[t]!;
    for (let gz = z0; gz <= z1; gz += 1) {
      for (let gy = y0; gy <= y1; gy += 1) {
        for (let gx = x0; gx <= x1; gx += 1) {
          const k = TRIM_CELL_KEY(gx, gy, gz);
          const list = grid.get(k);
          if (list) list.push(idx);
          else grid.set(k, [idx]);
        }
      }
    }
    return;
  }
};

const addTrimListOcc = (
  list: readonly number[] | undefined,
  opaqueTrims: readonly WorldBoxTrim[],
  stamps: Int32Array,
  stamp: number,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  occ: number,
): number => {
  if (!list) return occ;
  for (let j = 0; j < list.length && occ < 1; j += 1) {
    const idx = list[j]!;
    if (stamps[idx] === stamp) continue;
    stamps[idx] = stamp;
    const { low, high } = opaqueTrims[idx]!;
    occ += aabbContactOcclusion(
      low[0],
      low[1],
      low[2],
      high[0],
      high[1],
      high[2],
      px,
      py,
      pz,
      nx,
      ny,
      nz,
    );
  }
  return occ;
};

const sampleTrimTierOcc = (
  grid: Map<number, number[]>,
  span: number,
  opaqueTrims: readonly WorldBoxTrim[],
  stamps: Int32Array,
  stamp: number,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  occ: number,
): number => {
  const x0 = Math.floor((px - REACH_PAD) / span);
  const x1 = Math.floor((px + REACH_PAD) / span);
  const y0 = Math.floor((py - REACH_PAD) / span);
  const y1 = Math.floor((py + REACH_PAD) / span);
  const z0 = Math.floor((pz - REACH_PAD) / span);
  const z1 = Math.floor((pz + REACH_PAD) / span);
  for (let gz = z0; gz <= z1 && occ < 1; gz += 1) {
    for (let gy = y0; gy <= y1 && occ < 1; gy += 1) {
      for (let gx = x0; gx <= x1 && occ < 1; gx += 1) {
        const list = grid.get(TRIM_CELL_KEY(gx, gy, gz));
        occ = addTrimListOcc(list, opaqueTrims, stamps, stamp, px, py, pz, nx, ny, nz, occ);
      }
    }
  }
  return occ;
};

const createChunkTrimAoSampler = (
  vol: ChunkVoxelVolume | undefined,
  opaqueTrims: readonly WorldBoxTrim[],
): CornerAoSampler => {
  const grids: Map<number, number[]>[] = TRIM_TIERS.map(() => new Map<number, number[]>());
  for (let i = 0; i < opaqueTrims.length; i += 1) {
    insertTrimIntoGrid(grids, i, opaqueTrims[i]!);
  }
  const stamps = new Int32Array(opaqueTrims.length);
  let stamp = 0;
  const cache = new Map<string, number>();
  return (px, py, pz, normal) => {
    const [nx, ny, nz] = normal;
    const ck = `${px},${py},${pz},${nx},${ny},${nz}`;
    const hit = cache.get(ck);
    if (hit !== undefined) return hit;
    let occ = vol ? accumulateVoxelContact(vol, px, py, pz, nx, ny, nz) : 0;
    if (occ < 1) {
      stamp += 1;
      for (let t = 0; t < TRIM_TIERS.length && occ < 1; t += 1) {
        const grid = grids[t]!;
        if (grid.size === 0) continue;
        occ = sampleTrimTierOcc(
          grid,
          TRIM_TIERS[t]!,
          opaqueTrims,
          stamps,
          stamp,
          px,
          py,
          pz,
          nx,
          ny,
          nz,
          occ,
        );
      }
    }
    const vis = finalizeContactVisibility(occ);
    cache.set(ck, vis);
    return vis;
  };
};

/** Baked `_SKY_EXPOSURE` of a quad, or open sky when no exposure field is supplied. */
const quadExposure = (
  exposure: FaceExposureSampler | undefined,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  center?: [number, number, number],
): number => {
  if (!exposure) return 1;
  const c = center ?? [0, 0, 0];
  c[0] = (corners[0]! + corners[3]! + corners[6]! + corners[9]!) * 0.25;
  c[1] = (corners[1]! + corners[4]! + corners[7]! + corners[10]!) * 0.25;
  c[2] = (corners[2]! + corners[5]! + corners[8]! + corners[11]!) * 0.25;
  return exposure(c, normal);
};

/** Clips an axis-aligned face to the chunk with half-open ownership for coplanar faces. */
export const emitChunkArchFace = (
  buf: TerrainMeshBuffers,
  tile: number,
  low: Vec3,
  high: Vec3,
  dir: CubeFaceDirection,
  bounds: WorldXzBounds,
  exposure?: FaceExposureSampler,
  scratch?: ArchFaceScratch,
  sampleAo?: CornerAoSampler,
): boolean => {
  const normal = FACE_BASIS[dir].normal;
  let ax = Math.max(low[0], bounds.minX);
  let ay = low[1];
  let az = Math.max(low[2], bounds.minZ);
  let bx = Math.min(high[0], bounds.maxX);
  let by = high[1];
  let bz = Math.min(high[2], bounds.maxZ);
  if (normal[0] === 0) {
    if (bx <= ax) return false;
  } else if ((ax = bx = normal[0] < 0 ? low[0] : high[0]) < bounds.minX || ax >= bounds.maxX) {
    return false;
  }
  if (normal[1] === 0) {
    if (by <= ay) return false;
  } else if ((ay = by = normal[1] < 0 ? low[1] : high[1]) < -Infinity || ay >= Infinity) {
    return false;
  }
  if (normal[2] === 0) {
    if (bz <= az) return false;
  } else if ((az = bz = normal[2] < 0 ? low[2] : high[2]) < bounds.minZ || az >= bounds.maxZ) {
    return false;
  }
  const corners = scratch ? scratch.corners : new Array<number>(12);
  const uvs = scratch ? scratch.uvs : new Array<number>(8);
  const table = FACE_CORNER_TABLE[dir];
  for (let i = 0; i < 12; i += 3) {
    corners[i] = table[i] ? bx : ax;
    corners[i + 1] = table[i + 1] ? by : ay;
    corners[i + 2] = table[i + 2] ? bz : az;
  }
  // A face winding can start at its high corner. Integer rebasing from the low
  // bound preserves the repeat phase and keeps the chunk UV stream unsigned.
  const a = dir === 'east' || dir === 'west' ? 2 : 0;
  const b = dir === 'up' || dir === 'down' ? 2 : 1;
  const anchorU = Math.floor(a === 0 ? ax : az);
  const anchorV = Math.floor(b === 1 ? ay : az);
  for (let v = 0; v < 4; v += 1) {
    const i = v * 3;
    uvs[v * 2] = corners[i + a]! - anchorU;
    uvs[v * 2 + 1] = corners[i + b]! - anchorV;
  }
  const wet = quadExposure(exposure, corners, normal, scratch?.center);
  const { uv1, flipDiag } = sampleContactQuadUv1(corners, normal, tile, sampleAo);
  pushTerrainQuad(buf, corners, normal, uvs, uv1, flipDiag, undefined, wet);
  return true;
};

const emitOrientedTrim = (
  product: WorldProduct,
  terrain: TerrainMeshBuffers,
  trim: OrientedTrim,
  bounds: WorldXzBounds,
  exposure: FaceExposureSampler | undefined,
  scratch: ArchFaceScratch,
  sampleAo: CornerAoSampler,
): boolean => {
  const { v0, v1, v2, v3, normal, uvs } = trim.quad;
  const x = (v0[0] + v2[0]) * 0.5;
  const z = (v0[2] + v2[2]) * 0.5;
  if (x < bounds.minX || x >= bounds.maxX || z < bounds.minZ || z >= bounds.maxZ) return false;
  const { corners } = scratch;
  for (let k = 0; k < 3; k += 1) {
    corners[k] = v0[k]!;
    corners[k + 3] = v1[k]!;
    corners[k + 6] = v2[k]!;
    corners[k + 9] = v3[k]!;
  }
  const wet = quadExposure(exposure, corners, normal, scratch.center);
  const { uv1, flipDiag } = sampleContactQuadUv1(
    corners,
    normal,
    trimSurfaceLayer(product, trim.tile),
    sampleAo,
  );
  pushTerrainQuad(terrain, corners, normal, uvs, uv1, flipDiag, undefined, wet);
  return true;
};

/**
 * Emits compact trim faces into the owning LOD0 chunk, including crossing trim at chunk seams.
 * Opaque trims carry per-corner oriented contact visibility and baked `_SKY_EXPOSURE`.
 */
export const emitChunkArchTrims = (
  product: WorldProduct,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  bounds: WorldXzBounds,
  resolveGlassTarget?: (tone: WindowTone) => TerrainMeshBuffers,
  exposure?: FaceExposureSampler,
): number => {
  const index = indexWorldTrims(product);
  const trims = index.query(bounds);
  if (trims.length === 0) return 0;
  const vol = getActiveChunkVolumeForBounds(
    product,
    bounds.minX,
    bounds.minZ,
    bounds.maxX - bounds.minX,
  );
  const r = CONTACT_VISIBILITY_REACH_M;
  const opaqueTrims = index
    .query({
      minX: bounds.minX - r,
      maxX: bounds.maxX + r,
      minZ: bounds.minZ - r,
      maxZ: bounds.maxZ + r,
    })
    .filter((t): t is WorldBoxTrim => t.kind === 'box' && !t.glass);
  const sampleTrimAo = createChunkTrimAoSampler(vol, opaqueTrims);
  const scratch = createArchFaceScratch();
  let count = 0;
  for (const trim of trims) {
    const isGlass = trim.kind === 'box' && trim.glass;
    const sampleAo = isGlass ? undefined : sampleTrimAo;
    if (trim.kind === 'oriented') {
      count += Number(
        emitOrientedTrim(product, terrain, trim, bounds, exposure, scratch, sampleAo!),
      );
      continue;
    }
    const target = trim.glass ? (resolveGlassTarget?.(trim.tone ?? 'unlit') ?? windows) : terrain;
    const wet = trim.glass ? undefined : exposure;
    for (const dir of trim.faces) {
      count += Number(
        emitChunkArchFace(
          target,
          trim.layer,
          trim.low,
          trim.high,
          dir,
          bounds,
          wet,
          scratch,
          sampleAo,
        ),
      );
    }
  }
  return count;
};
