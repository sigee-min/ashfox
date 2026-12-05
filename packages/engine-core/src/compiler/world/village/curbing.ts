import type { WorldCompiledLane, WorldCompiledRoad } from '../contract';
import { gridWorldCoord } from '../noise';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';

const STONE_SURFACE = 2;
export const COBBLE_SURFACE = 0;
const GRAVEL_SURFACE = 3;

/** Stamps concentric stone plaza core, cobble curb border, and gravel yard verge. */
const stampPlazaCell = (
  idx: number,
  dist: number,
  village: PlannedVillage,
  env: VillageTerrainEnv,
): void => {
  if (isWetCell(env, idx)) return;
  const hasCenter = village.center !== 'none';
  const inner = hasCenter ? village.plazaRadius * 0.86 : village.plazaRadius * 0.65;
  const curb = hasCenter ? village.plazaRadius + 0.65 : village.plazaRadius + 0.4;
  const verge = hasCenter ? village.plazaRadius + 1.85 : village.plazaRadius + 1.35;
  if (dist <= inner) {
    if (env.roadMask[idx]! < 0.97) {
      env.roadMask[idx] = 0.97;
      env.roadSurface[idx] = STONE_SURFACE;
    }
    return;
  }
  const curbMask = hasCenter ? 0.84 : 0.7;
  if (dist <= curb) {
    if (env.roadMask[idx]! < curbMask) {
      env.roadMask[idx] = curbMask;
      env.roadSurface[idx] = COBBLE_SURFACE;
    }
    return;
  }
  if (dist <= verge) {
    const t = (dist - curb) / Math.max(0.1, verge - curb);
    const vergeMask = 0.23 + 0.24 * (1 - t);
    if (env.roadMask[idx]! < vergeMask) {
      env.roadMask[idx] = vergeMask;
      env.roadSurface[idx] = GRAVEL_SURFACE;
    }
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
): { readonly maskVal: number; readonly surface: number } => {
  const inCore = d <= depthEnd && Math.abs(l) <= halfLat;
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
      const { maskVal, surface } = resolveForecourtSample(d, l, depthStart, depthEnd, halfLat);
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
      const dist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
      if (
        dist <= flatCore &&
        !isWetCell(env, idx) &&
        !env.lockedPads[idx] &&
        !roadCoreLock?.[idx]
      ) {
        env.heights[idx] = clampAboveNeighborWater(env, idx, village.plazaElevation);
      }
      stampPlazaCell(idx, dist, village, env);
    }
  }
};

const sampleNeighborHeightBand = (
  env: VillageTerrainEnv,
  gx: number,
  gz: number,
): readonly [number, number] => {
  let [lo, hi] = [Infinity, -Infinity];
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
    const nIdx = nz * env.gridSize + nx;
    if (env.roadMask[nIdx]! < 0.9) continue;
    const nh = Math.round(env.heights[nIdx]!);
    lo = Math.min(lo, nh);
    hi = Math.max(hi, nh);
  }
  return [lo, hi];
};

const clampLaneNeighbors = (
  env: VillageTerrainEnv,
  idx: number,
  locked: Uint8Array,
  roadCoreLock?: Uint8Array,
): void => {
  if (locked[idx] || isWetCell(env, idx) || roadCoreLock?.[idx]) return;
  const gx = idx % env.gridSize;
  const gz = (idx - gx) / env.gridSize;
  const cur = Math.round(env.heights[idx]!);
  const [lo, hi] = sampleNeighborHeightBand(env, gx, gz);
  if (lo > hi) {
    env.heights[idx] = cur;
    return;
  }
  const clamped =
    hi - lo > 2 ? Math.round((lo + hi) * 0.5) : Math.max(hi - 1, Math.min(lo + 1, cur));
  env.heights[idx] = clampAboveNeighborWater(env, idx, clamped);
};

const collectLaneCells = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  halfCells = 2,
): number[] => {
  const ordered: number[] = [];
  const seen = new Set<number>();
  for (const [px, , pz] of points) {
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
  }
  return ordered;
};

/** Grades lane cells iteratively so adjacent street elevation steps stay within <= 1 block. */
export const gradeLaneOneBlockSteps = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  roadCoreLock?: Uint8Array,
): void => {
  const ordered = collectLaneCells(points, env, 2);
  for (const idx of ordered) {
    if (!env.lockedPads[idx] && !roadCoreLock?.[idx] && !isWetCell(env, idx)) {
      env.heights[idx] = Math.round(env.heights[idx]!);
    }
  }
  const passes = Math.max(24, points.length * 2);
  for (let pass = 0; pass < passes; pass += 1) {
    const fwd = pass % 2 === 0;
    for (let k = 0; k < ordered.length; k += 1) {
      clampLaneNeighbors(
        env,
        ordered[fwd ? k : ordered.length - 1 - k]!,
        env.lockedPads,
        roadCoreLock,
      );
    }
  }
};

const applyLaneCurbCell = (
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  wx: number,
  wz: number,
  isCurb: boolean,
  isSpine: boolean,
): void => {
  const idx = gridCellIndex(env, wx, wz);
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  const curbMask = isSpine ? 0.72 : 0.64;
  const targetMask = isCurb ? curbMask : 0.23;
  if (env.roadMask[idx]! >= targetMask) return;
  env.roadMask[idx] = targetMask;
  const curbSurface = isSpine ? STONE_SURFACE : COBBLE_SURFACE;
  env.roadSurface[idx] = isCurb ? curbSurface : GRAVEL_SURFACE;
};

const stampLaneCurbPoint = (
  px: number,
  pz: number,
  halfW: number,
  isSpine: boolean,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const outer = halfW + 1.05;
  const curbEnd = halfW + 0.42;
  const step = Math.max(0.5, env.cellSize * 0.5);
  for (let dz = -outer; dz <= outer; dz += step) {
    for (let dx = -outer; dx <= outer; dx += step) {
      const dist = Math.hypot(dx, dz);
      if (dist < halfW - 0.1 || dist > outer) continue;
      applyLaneCurbCell(env, buildingsMask, px + dx, pz + dz, dist <= curbEnd, isSpine);
    }
  }
};

/** Stamps stone/cobble curbing and `<0.25` gravel shoulder verges along village lanes. */
export const bakeLaneCurbBorders = (
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const halfW = lane.width * 0.5;
  const isSpine = !lane.targetAlias;
  for (let i = 1; i < lane.points.length; i += 1) {
    const a = lane.points[i - 1]!;
    const b = lane.points[i]!;
    const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const steps = Math.max(1, Math.ceil(segLen / 0.75));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      stampLaneCurbPoint(
        a[0] + (b[0] - a[0]) * t,
        a[2] + (b[2] - a[2]) * t,
        halfW,
        isSpine,
        env,
        buildingsMask,
      );
    }
  }
};
