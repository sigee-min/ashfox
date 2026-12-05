import type { WorldCompiledLane } from '../contract';
import { gridCellIndex, isWetCell, type PlannedVillage, type VillageTerrainEnv } from './contract';

const STONE_SURFACE = 2;
export const COBBLE_SURFACE = 0;
const GRAVEL_SURFACE = 3;

/** Stamps concentric stone plaza core, cobble curb border, and gravel yard verge. */
export const stampPlazaCell = (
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
    if (env.roadMask[idx]! < 1) {
      env.roadMask[idx] = 1;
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
