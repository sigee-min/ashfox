import { clamp01 } from '@ashfox/internal-contracts';
import type { CivilRegime, WorldCompiledLane, WorldCompiledRoad } from '../contract';
import { gridWorldCoord } from '../noise';
import { enforceVoxelStepAlongLane } from './padSeal';
import { URBAN_ROAD_SURFACE_CODES } from './regime';
import { bakeModernUrbanCurbBorders } from './urbanCurb';
import {
  COBBLE_SURFACE,
  GRAVEL_SURFACE,
  PLAZA_CORE,
  STONE_SURFACE,
  borderSurfaceOf,
  isPlazaCobble,
  laneSurfaceOf,
  plazaSurface,
} from './paving';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';

const applyRoadLayer = (
  env: VillageTerrainEnv,
  idx: number,
  mask: number,
  surface: number,
): void => {
  if (env.roadMask[idx]! < mask) {
    env.roadMask[idx] = mask;
    env.roadSurface[idx] = surface;
  }
};

/** Stamps the plaza: patterned core, a contrasting kerb ring, and a yard verge. */
const stampPlazaCell = (
  idx: number,
  dx: number,
  dz: number,
  village: PlannedVillage,
  env: VillageTerrainEnv,
): void => {
  if (isWetCell(env, idx)) return;
  const dist = Math.hypot(dx, dz);
  const coreSurf = plazaSurface(village);
  const border = borderSurfaceOf(coreSurf);
  const hasCenter = village.center !== 'none';
  const [inner, curb, verge] = hasCenter
    ? [village.plazaRadius * PLAZA_CORE, village.plazaRadius + 1.05, village.plazaRadius + 1.85]
    : [village.plazaRadius * 0.68, village.plazaRadius + 0.95, village.plazaRadius + 1.65];
  if (dist <= inner) {
    applyRoadLayer(env, idx, 0.97, isPlazaCobble(village, dx, dz) ? border : coreSurf);
    return;
  }
  if (dist <= curb) {
    applyRoadLayer(env, idx, hasCenter ? 0.84 : 0.72, border);
    return;
  }
  if (dist <= verge) {
    const t = (dist - curb) / Math.max(0.1, verge - curb);
    applyRoadLayer(
      env,
      idx,
      0.18 + 0.14 * (1 - t),
      village.regime === 'modern_urban' ? border : GRAVEL_SURFACE,
    );
  }
};

const stampForecourtCell = (
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  wx: number,
  wz: number,
  maskVal: number,
  surface: number,
): void => {
  const idx = gridCellIndex(env, wx, wz);
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  if (env.roadMask[idx]! < maskVal) {
    env.roadMask[idx] = maskVal;
    env.roadSurface[idx] = surface;
  }
};

const resolveForecourtSample = (
  d: number,
  l: number,
  depthStart: number,
  depthEnd: number,
  halfLat: number,
  regime?: CivilRegime,
): { readonly maskVal: number; readonly surface: number } => {
  const inCore = d <= depthEnd && Math.abs(l) <= halfLat;
  if (regime === 'modern_urban') {
    if (inCore) return { maskVal: 0.88, surface: URBAN_ROAD_SURFACE_CODES.sidewalkPaver };
    if (Math.abs(l) <= halfLat + 0.35) {
      return { maskVal: 0.48, surface: URBAN_ROAD_SURFACE_CODES.curbStone };
    }
    return { maskVal: 0.24, surface: URBAN_ROAD_SURFACE_CODES.sidewalkPaver };
  }
  if (inCore && d <= depthStart + 1.6) return { maskVal: 0.94, surface: STONE_SURFACE };
  if (inCore) return { maskVal: 0.82, surface: COBBLE_SURFACE };
  if (Math.abs(l) <= halfLat + 0.35) return { maskVal: 0.42, surface: COBBLE_SURFACE };
  return { maskVal: 0.23, surface: GRAVEL_SURFACE };
};

/** Stamps stone/cobble door forecourt apron with a feathered gravel verge border. */
export const bakeEntryForecourt = (
  entry: PlannedVillage['entries'][number],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  regime?: CivilRegime,
): void => {
  const p = entry.placement;
  const rad = (p.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
  const halfLat = Math.min(2.4, Math.max(1.4, p.footprint[0] * 0.3));
  const depthStart = p.footprint[1] * 0.5 + 0.4;
  const depthEnd = p.footprint[1] * 0.5 + 3.2;
  const step = Math.max(0.5, env.cellSize * 0.5);
  for (let d = depthStart; d <= depthEnd + 0.75; d += step) {
    for (let l = -halfLat - 0.75; l <= halfLat + 0.75; l += step) {
      const { maskVal, surface } = resolveForecourtSample(
        d,
        l,
        depthStart,
        depthEnd,
        halfLat,
        regime,
      );
      stampForecourtCell(
        env,
        buildingsMask,
        p.position[0] + fx * d + rx * l,
        p.position[2] + fz * d + rz * l,
        maskVal,
        surface,
      );
    }
  }
};

const lockRoadSample = (lock: Uint8Array, env: VillageTerrainEnv, px: number, pz: number): void => {
  const half = env.size * 0.5;
  const fx = (px + half) / env.cellSize;
  const fz = (pz + half) / env.cellSize;
  const x0 = Math.max(0, Math.min(env.gridSize - 1, Math.floor(fx)));
  const x1 = Math.max(0, Math.min(env.gridSize - 1, Math.ceil(fx)));
  const z0 = Math.max(0, Math.min(env.gridSize - 1, Math.floor(fz)));
  const z1 = Math.max(0, Math.min(env.gridSize - 1, Math.ceil(fz)));
  lock[z0 * env.gridSize + x0] = 1;
  lock[z0 * env.gridSize + x1] = 1;
  lock[z1 * env.gridSize + x0] = 1;
  lock[z1 * env.gridSize + x1] = 1;
};

/** Marks 2x2 grid vertices surrounding external world road segments so village grading preserves road slopes. */
export const buildRoadCoreLock = (
  roads: readonly WorldCompiledRoad[],
  env: VillageTerrainEnv,
): Uint8Array => {
  const lock = new Uint8Array(env.gridSize * env.gridSize);
  for (const road of roads) {
    for (let i = 0; i < road.points.length; i += 1) {
      const b = road.points[i]!;
      if (i === 0) {
        lockRoadSample(lock, env, b[0], b[2]);
        continue;
      }
      const a = road.points[i - 1]!;
      const segs = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.6));
      for (let s = 1; s <= segs; s += 1) {
        const t = s / segs;
        lockRoadSample(lock, env, a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t);
      }
    }
  }
  return lock;
};

/** Flattens plaza core and stamps stone/cobble plaza surface rings. */
export const bakePlazaSurface = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  roadCoreLock?: Uint8Array,
): void => {
  const rad = village.plazaRadius + 2.0;
  const flatCore = Math.min(4.2, village.plazaRadius * 0.65);
  const half = env.size * 0.5;
  const minX = Math.max(0, Math.floor((village.plazaCenter[0] - rad + half) / env.cellSize));
  const maxX = Math.min(
    env.gridSize - 1,
    Math.ceil((village.plazaCenter[0] + rad + half) / env.cellSize),
  );
  const minZ = Math.max(0, Math.floor((village.plazaCenter[1] - rad + half) / env.cellSize));
  const maxZ = Math.min(
    env.gridSize - 1,
    Math.ceil((village.plazaCenter[1] + rad + half) / env.cellSize),
  );
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    for (let gx = minX; gx <= maxX; gx += 1) {
      const idx = gz * env.gridSize + gx;
      if (buildingsMask[idx]) continue;
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const [dx, dz] = [wx - village.plazaCenter[0], wz - village.plazaCenter[1]];
      if (
        Math.hypot(dx, dz) <= flatCore &&
        !isWetCell(env, idx) &&
        !env.lockedPads[idx] &&
        !roadCoreLock?.[idx]
      ) {
        env.heights[idx] = clampAboveNeighborWater(env, idx, village.plazaElevation);
      }
      stampPlazaCell(idx, dx, dz, village, env);
    }
  }
};

const sampleNeighborHeightBand = (
  env: VillageTerrainEnv,
  gx: number,
  gz: number,
  roadCoreLock?: Uint8Array,
): readonly [number, number] => {
  let [lo, hi] = [Infinity, -Infinity];
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ] as const) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
    const nIdx = nz * env.gridSize + nx;
    if (env.roadMask[nIdx]! < 0.9 && !roadCoreLock?.[nIdx]) continue;
    const nh = Math.round(env.heights[nIdx]!);
    lo = Math.min(lo, nh);
    hi = Math.max(hi, nh);
  }
  return [lo, hi];
};

const isLaneCellLocked = (
  env: VillageTerrainEnv,
  idx: number,
  buildingsMask?: Uint8Array,
  roadCoreLock?: Uint8Array,
): boolean => {
  if (isWetCell(env, idx) || roadCoreLock?.[idx] || buildingsMask?.[idx]) return true;
  return Boolean(env.lockedPads[idx]) && env.roadMask[idx]! < 0.9;
};

const clampLaneNeighbors = (
  env: VillageTerrainEnv,
  idx: number,
  buildingsMask?: Uint8Array,
  roadCoreLock?: Uint8Array,
): void => {
  if (isLaneCellLocked(env, idx, buildingsMask, roadCoreLock)) return;
  const gx = idx % env.gridSize;
  const gz = (idx - gx) / env.gridSize;
  const cur = Math.round(env.heights[idx]!);
  const [lo, hi] = sampleNeighborHeightBand(env, gx, gz, roadCoreLock);
  if (lo > hi) {
    env.heights[idx] = cur;
    return;
  }
  const clamped =
    hi - lo > 2 ? Math.round((lo + hi) * 0.5) : Math.max(hi - 1, Math.min(lo + 1, cur));
  env.heights[idx] = clampAboveNeighborWater(env, idx, clamped);
};

const addCellWindow = (
  env: VillageTerrainEnv,
  px: number,
  pz: number,
  halfCells: number,
  seen: Set<number>,
  ordered: number[],
): void => {
  const center = gridCellIndex(env, px, pz);
  const gx = center % env.gridSize;
  const gz = (center - gx) / env.gridSize;
  for (let dz = -halfCells; dz <= halfCells; dz += 1) {
    for (let dx = -halfCells; dx <= halfCells; dx += 1) {
      const [nx, nz] = [gx + dx, gz + dz];
      if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
      const idx = nz * env.gridSize + nx;
      if (!seen.has(idx)) {
        seen.add(idx);
        ordered.push(idx);
      }
    }
  }
};

const collectLaneCells = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  halfCells = 2,
): number[] => {
  const ordered: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < points.length; i += 1) {
    const b = points[i]!;
    if (i === 0) {
      addCellWindow(env, b[0], b[2], halfCells, seen, ordered);
      continue;
    }
    const a = points[i - 1]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      addCellWindow(
        env,
        a[0] + (b[0] - a[0]) * t,
        a[2] + (b[2] - a[2]) * t,
        halfCells,
        seen,
        ordered,
      );
    }
  }
  return ordered;
};

/** Grades lane cells iteratively so adjacent street elevation steps stay within <= 1 block. */
export const gradeLaneOneBlockSteps = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  buildingsMask?: Uint8Array,
  roadCoreLock?: Uint8Array,
): void => {
  const ordered = collectLaneCells(points, env, 2);
  for (const idx of ordered) {
    if (!isLaneCellLocked(env, idx, buildingsMask, roadCoreLock)) {
      env.heights[idx] = Math.round(env.heights[idx]!);
    }
  }
  const passes = Math.max(48, Math.ceil(points.length * 3));
  for (let pass = 0; pass < passes; pass += 1) {
    const fwd = pass % 2 === 0;
    for (let k = 0; k < ordered.length; k += 1) {
      clampLaneNeighbors(
        env,
        ordered[fwd ? k : ordered.length - 1 - k]!,
        buildingsMask,
        roadCoreLock,
      );
    }
  }
  enforceVoxelStepAlongLane(points, env, buildingsMask);
};

const applyLaneCurbIdx = (
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  idx: number,
  isCurb: boolean,
  isSpine: boolean,
  curbSurface: number,
): void => {
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  const curbMask = isSpine ? 0.78 : 0.72;
  const targetMask = isCurb ? curbMask : 0.24;
  if (env.roadMask[idx]! >= targetMask) return;
  env.roadMask[idx] = targetMask;
  env.roadSurface[idx] = curbSurface;
};

const stampLaneCurbSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  halfW: number,
  isSpine: boolean,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  sidewalkW: number,
  curbSurface: number,
): void => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const len2 = vx * vx + vz * vz;
  const len = Math.sqrt(len2);
  const diagPad = len > 1e-4 ? 0.22 * ((Math.abs(vx) + Math.abs(vz)) / len - 1) * env.cellSize : 0;
  const innerW = halfW + diagPad;
  const curbEnd = innerW + Math.max(env.cellSize * 1.08, sidewalkW);
  const outer = curbEnd + 0.55;
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  const minX = Math.max(0, Math.floor((Math.min(a[0], b[0]) - outer + half) / env.cellSize));
  const maxX = Math.min(maxG, Math.ceil((Math.max(a[0], b[0]) + outer + half) / env.cellSize));
  const minZ = Math.max(0, Math.floor((Math.min(a[2], b[2]) - outer + half) / env.cellSize));
  const maxZ = Math.min(maxG, Math.ceil((Math.max(a[2], b[2]) + outer + half) / env.cellSize));
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const t = len2 > 1e-8 ? clamp01(((wx - a[0]) * vx + (wz - a[2]) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (a[0] + vx * t), wz - (a[2] + vz * t));
      if (dist < innerW - 0.12 || dist > outer) continue;
      applyLaneCurbIdx(env, buildingsMask, row + gx, dist <= curbEnd, isSpine, curbSurface);
    }
  }
};

/** Lays the kerb or gutter course and the verge along a village lane, cardinal or diagonal. */
export const bakeLaneCurbBorders = (
  village: PlannedVillage,
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const halfW = lane.width * 0.5;
  const sidewalkW = lane.sidewalkWidthM ?? 0;
  const isSpine = !lane.targetAlias;
  if (village.regime === 'modern_urban' && isSpine) {
    bakeModernUrbanCurbBorders(lane, env, buildingsMask);
    return;
  }
  const curbSurface =
    village.regime === 'modern_urban'
      ? URBAN_ROAD_SURFACE_CODES.sidewalkPaver
      : borderSurfaceOf(laneSurfaceOf(village, lane));
  for (let i = 1; i < lane.points.length; i += 1) {
    stampLaneCurbSegment(
      lane.points[i - 1]!,
      lane.points[i]!,
      halfW,
      isSpine,
      env,
      buildingsMask,
      sidewalkW,
      curbSurface,
    );
  }
};
