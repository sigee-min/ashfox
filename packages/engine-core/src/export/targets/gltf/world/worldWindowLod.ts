import type { StructureGrid } from '../../../../compiler/structure/contract';
import { structureFrameOffset } from '../../../../compiler/structure/meta/frame';
import type { WorldCompiledPlacement, WorldProduct } from '../../../../compiler/world/contract';
import { placementWorldDirection, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import type { Vec3 } from '../../../../model/identity';
import type { CubeFaceDirection } from '../../../../model/scene';
import type { CardinalFacing } from '../../../../project/structure/contract';
import type { GltfMaterial } from '../contract';
import { emitChunkArchFace, faceForNormal } from './worldArchTrims';
import { WORLD_WINDOW_GLOW_LAYER } from './worldAtlas';
import { createTerrainMeshBuffers, type TerrainMeshBuffers } from './worldBuffer';
import type { ChunkVoxelVolume, WorldWindowTone } from './worldChunkVolume';

export type { WorldWindowTone };
export type ModernWindowTone = Exclude<WorldWindowTone, 'amber'>;
export type WindowToneBufferMap = Partial<Record<ModernWindowTone, TerrainMeshBuffers>>;

export const MODERN_WINDOW_TONES: readonly ModernWindowTone[] = ['cool', 'warm', 'cyan', 'unlit'];

const WINDOW_TONE_EMISSIVE: Readonly<Record<WorldWindowTone, readonly [number, number, number]>> = {
  amber: [1, 0.37, 0.09],
  cool: [0.69, 0.86, 1],
  warm: [1, 0.67, 0.32],
  cyan: [0.33, 0.9, 1],
  unlit: [0, 0, 0],
};

/** Night weight of the authored default stage; the runtime worldLights stage re-schedules it. */
export const worldWindowNight = (product: WorldProduct): number => {
  const stage = product.worldState?.defaultStage;
  if (stage === 'night') return 1;
  return stage === 'golden_hour' ? 0.45 : 0;
};

/**
 * Emissive window response baked at `night` plus the unscaled `ashfoxWindowGlow` the runtime
 * worldLights stage scheduler rescales; the single owner of window glow night scaling.
 */
export const scheduledWindowGlow = (
  glow: readonly [number, number, number],
  night: number,
): Pick<GltfMaterial, 'emissiveFactor' | 'extras'> => ({
  emissiveFactor: [glow[0] * night, glow[1] * night, glow[2] * night],
  extras: { ashfoxWindowGlow: [...glow] },
});

/** Window response is independently scheduled by the Three world lighting controller. */
export const buildWorldWindowMaterial = (
  near: boolean,
  night: number,
  tone: WorldWindowTone = 'amber',
): GltfMaterial => {
  const strength = near ? 0.17 : 0.85;
  const emissive = WINDOW_TONE_EMISSIVE[tone];
  const baseName = near ? 'world_window_glass' : 'world_window_distant';
  const isUnlit = tone === 'unlit';
  return {
    name: tone === 'amber' ? baseName : `${baseName}_${tone}`,
    pbrMetallicRoughness: {
      baseColorFactor: near
        ? isUnlit
          ? [0.16, 0.2, 0.24, 0.42]
          : [0.59, 0.76, 0.79, 0.29]
        : isUnlit
          ? [0.02, 0.025, 0.032, 1]
          : [0.033, 0.043, 0.052, 1],
      metallicFactor: near ? 0.03 : 0.32,
      roughnessFactor: near ? 0.22 : 0.31,
    },
    ...(near ? { alphaMode: 'BLEND', doubleSided: true } : {}),
    ...(isUnlit
      ? { emissiveFactor: [0, 0, 0] }
      : scheduledWindowGlow(
          [emissive[0] * strength, emissive[1] * strength, emissive[2] * strength],
          night,
        )),
  };
};

/**
 * Deterministic per-room/per-cell window occupancy for `modern_urban` structures:
 * ~35% unlit, plus cool office fluorescent, warm residential/cafe, and soft cyan storefront tones.
 */
export const classifyModernWindowTone = (
  worldX: number,
  worldY: number,
  worldZ: number,
  groundFloor = false,
): ModernWindowTone => {
  const cx = Math.floor(worldX / 3);
  const cy = Math.floor(worldY / 3);
  const cz = Math.floor(worldZ / 3);
  let h = (Math.imul(cx, 374761393) + Math.imul(cy, 668265263) + Math.imul(cz, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  const bucket = ((h ^ (h >>> 16)) >>> 0) % 100;
  if (bucket < 35) return 'unlit';
  if (groundFloor) return bucket < 68 ? 'cyan' : 'warm';
  if (bucket < 72) return 'cool';
  return bucket < 94 ? 'warm' : 'cyan';
};

export const getWindowToneBuffer = (
  map: WindowToneBufferMap,
  tone: ModernWindowTone,
): TerrainMeshBuffers => {
  let buf = map[tone];
  if (!buf) {
    buf = createTerrainMeshBuffers();
    map[tone] = buf;
  }
  return buf;
};

const OUT: Readonly<Record<CardinalFacing, Vec3>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

interface FacadeWindow {
  readonly min: Vec3;
  readonly max: Vec3;
  readonly axis: 0 | 2;
  readonly sign: number;
  readonly face: CubeFaceDirection;
  readonly tone: WorldWindowTone;
}

const FACADE_WINDOWS = new WeakMap<WorldProduct, WorldSpatialBins<FacadeWindow>>();

/** Computes the canonical window tone for one exterior facade opening. */
const computeOpeningWindowTone = (
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
  opening: StructureGrid['openings'][number],
  modernUrban: boolean,
): WorldWindowTone => {
  if (!modernUrban) return 'amber';
  const [dx, dy, dz] = structureFrameOffset(grid);
  const a = placementWorldPoint(placement, [
    opening.from[0] + dx,
    opening.from[1] + dy,
    opening.from[2] + dz,
  ]);
  const b = placementWorldPoint(placement, [
    opening.to[0] + 1 + dx,
    opening.to[1] + 1 + dy,
    opening.to[2] + 1 + dz,
  ]);
  return classifyModernWindowTone(
    (a[0] + b[0]) * 0.5,
    (a[1] + b[1]) * 0.5,
    (a[2] + b[2]) * 0.5,
    a[1] - placement.padElevation <= 4,
  );
};

const fillOpeningTone = (
  map: Map<number, WorldWindowTone>,
  w: number,
  d: number,
  opening: StructureGrid['openings'][number],
  tone: WorldWindowTone,
): void => {
  for (let gy = opening.from[1]; gy <= opening.to[1]; gy += 1) {
    for (let gz = opening.from[2]; gz <= opening.to[2]; gz += 1) {
      for (let gx = opening.from[0]; gx <= opening.to[0]; gx += 1) {
        map.set((gy * d + gz) * w + gx, tone);
      }
    }
  }
};

/**
 * Builds a local voxel-index -> canonical opening tone map for one placement so fine LOD0
 * pane stamping carries the exact owning opening tone with zero reverse-query tolerance drift.
 */
export const buildPlacementWindowToneGrid = (
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
  modernUrban: boolean,
): ReadonlyMap<number, WorldWindowTone> | undefined => {
  if (!modernUrban) return undefined;
  const [w, , d] = grid.size;
  const map = new Map<number, WorldWindowTone>();
  for (const opening of grid.openings) {
    if (
      (opening.kind !== 'window' && opening.kind !== 'bay_window') ||
      opening.connectsRooms?.length
    ) {
      continue;
    }
    fillOpeningTone(map, w, d, opening, computeOpeningWindowTone(placement, grid, opening, true));
  }
  return map.size > 0 ? map : undefined;
};

function indexPlacementWindows(
  index: WorldSpatialBins<FacadeWindow>,
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
  modernUrban: boolean,
): void {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const point = ([x, y, z]: Vec3) => placementWorldPoint(placement, [x + dx, y + dy, z + dz]);
  for (const opening of grid.openings) {
    if (opening.kind !== 'window' && opening.kind !== 'bay_window') continue;
    if (opening.connectsRooms?.length) continue;
    const [x, y, z] = opening.to;
    const a = point(opening.from);
    const b = point([x + 1, y + 1, z + 1]);
    const normal = placementWorldDirection(placement, OUT[opening.wall]);
    const [nx, , nz] = normal;
    const axis = nx ? 0 : 2;
    const sign = nx || nz;
    const face = faceForNormal(normal);
    const min: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
    const max: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
    const tone = computeOpeningWindowTone(placement, grid, opening, modernUrban);
    index.add(
      { minX: min[0], maxX: max[0], minZ: min[2], maxZ: max[2] },
      { min, max, axis, sign, face, tone },
    );
  }
}

function facadeWindows(product: WorldProduct): WorldSpatialBins<FacadeWindow> {
  const cached = FACADE_WINDOWS.get(product);
  if (cached) return cached;
  const index = new WorldSpatialBins<FacadeWindow>(product.heightfield.chunkSize);
  for (const settlement of product.settlements) {
    const modernUrban = settlement.regime === 'modern_urban';
    for (const placement of stackedPlacements(settlement.placements)) {
      const grid = product.structures?.[placement.structure]?.grid;
      if (!grid) continue;
      indexPlacementWindows(index, placement, grid, modernUrban);
    }
  }
  FACADE_WINDOWS.set(product, index);
  return index;
}

/** Projects window glow panels onto the containing coarse voxel's outer face. */
export function emitDistantWindows(
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  windows: TerrainMeshBuffers,
  windowTones?: WindowToneBufferMap,
): void {
  const { originX, originZ, n, stepM } = vol;
  const bounds = {
    minX: originX,
    maxX: originX + n * stepM,
    minZ: originZ,
    maxZ: originZ + n * stepM,
  };
  const candidates = facadeWindows(product).query({
    minX: bounds.minX - stepM,
    maxX: bounds.maxX + stepM,
    minZ: bounds.minZ - stepM,
    maxZ: bounds.maxZ + stepM,
  });
  for (const window of candidates) {
    const { min, max, axis, sign, face, tone } = window;
    const origin = axis === 0 ? originX : originZ;
    const center = (min[axis] + max[axis]) * 0.5;
    const cell = Math.floor((center - origin) / stepM);
    const plane = origin + (cell + (sign > 0 ? 1 : 0)) * stepM + sign * 0.01;
    const low: [number, number, number] = [min[0] + 0.1, min[1] + 0.12, min[2] + 0.1];
    const high: [number, number, number] = [max[0] - 0.1, max[1] - 0.12, max[2] - 0.1];
    low[axis] = high[axis] = plane;
    const target =
      tone !== 'amber' && windowTones ? getWindowToneBuffer(windowTones, tone) : windows;
    emitChunkArchFace(target, WORLD_WINDOW_GLOW_LAYER, low, high, face, bounds);
  }
}
