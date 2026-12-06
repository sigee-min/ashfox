import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldSettlementSpec, WorldSourceUnit } from '../../project/world/contract';
import { gridWorldCoord } from './noise';

const WATER_FLUSH_OFFSET = 0.88;
const FLOOD_DATUM_CLEARANCE_M = 1.25;
const FLOOD_SCAN_RADIUS_M = 3.0;

const isNearAuthoredBridge = (source: WorldSourceUnit, wx: number, wz: number): boolean =>
  source.bridges.some((b) => Math.hypot(wx - b.at[0], wz - b.at[1]) <= b.span * 0.5 + 4);

const sampleSiteMeanHeight = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  sx: number,
  sz: number,
  seaLevel: number,
): number => {
  const rad = Math.max(2, Math.ceil(6 / cellSize));
  const half = size * 0.5;
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((sx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((sz + half) / cellSize)));
  let [sum, count] = [0, 0];
  for (let dz = -rad; dz <= rad; dz += 1) {
    const nz = cz + dz;
    if (nz < 0 || nz >= gridSize) continue;
    for (let dx = -rad; dx <= rad; dx += 1) {
      const nx = cx + dx;
      if (nx < 0 || nx >= gridSize || Math.hypot(dx, dz) * cellSize > 6) continue;
      const h = heights[nz * gridSize + nx]!;
      if (h > seaLevel + 0.5) {
        sum += h;
        count += 1;
      }
    }
  }
  return count > 0 ? sum / count : seaLevel + 3;
};

const applyEnvelopeCell = (
  idx: number,
  dist: number,
  coreR: number,
  outerR: number,
  lockR: number,
  targetE: number,
  isHarbor: boolean,
  seaLevel: number,
  heights: Float32Array,
  siteLocked: Uint8Array,
): void => {
  const curH = heights[idx]!;
  if (isHarbor && curH <= seaLevel + 1.5) return;
  const t = dist <= coreR ? 1 : smoothstep(outerR, coreR, dist);
  const ringDist = Math.abs(dist - coreR);
  const deflectLift = curH < targetE && ringDist <= 5 ? (1 - ringDist / 5) * 1.2 : 0;
  const desired = targetE + deflectLift;
  if (curH < desired) heights[idx] = curH * (1 - t) + desired * t;
  if (dist <= lockR && heights[idx]! > seaLevel + 1.5) {
    siteLocked[idx] = 1;
  }
};

const applySingleSiteEnvelope = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  heights: Float32Array,
  siteLocked: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const isHarbor = spec.village?.districts?.includes('harbor_quay') ?? false;
  const smallPad =
    spec.radius <= 20
      ? spec.radius + Math.min(6, Math.max(2, spec.flatten.blend * 0.5))
      : spec.radius;
  const coreR = isHarbor
    ? Math.max(10, Math.min(spec.radius * 0.72, 22))
    : Math.max(10, Math.min(smallPad, 26));
  const lockR = isHarbor ? coreR * 0.85 : coreR;
  const outerR = coreR + Math.min(10, Math.max(5, spec.flatten.blend * 0.6));
  const seaLevel = source.terrain.seaLevel;
  const meanH = sampleSiteMeanHeight(
    heights,
    gridSize,
    size,
    cellSize,
    spec.at[0],
    spec.at[1],
    seaLevel,
  );
  const targetE = spec.flatten.elevation ?? Math.max(seaLevel + 2.5, Math.round(meanH));
  const half = size * 0.5;
  const minX = Math.max(0, Math.floor((spec.at[0] - outerR + half) / cellSize));
  const maxX = Math.min(gridSize - 1, Math.ceil((spec.at[0] + outerR + half) / cellSize));
  const minZ = Math.max(0, Math.floor((spec.at[1] - outerR + half) / cellSize));
  const maxZ = Math.min(gridSize - 1, Math.ceil((spec.at[1] + outerR + half) / cellSize));
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const row = gz * gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const dist = Math.hypot(wx - spec.at[0], wz - spec.at[1]);
      if (dist > outerR || isNearAuthoredBridge(source, wx, wz)) continue;
      applyEnvelopeCell(
        row + gx,
        dist,
        coreR,
        outerR,
        lockR,
        targetE,
        isHarbor,
        seaLevel,
        heights,
        siteLocked,
      );
    }
  }
};

/**
 * Applies a coarse pre-hydrology site envelope and deflection crown around settlements so rivers
 * route naturally around town cores and curtain walls while still kissing `harbor_quay` shores.
 */
export const applyPreHydrologySiteEnvelopes = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
): Uint8Array => {
  const siteLocked = new Uint8Array(gridSize * gridSize);
  for (const spec of source.settlements) {
    applySingleSiteEnvelope(source, spec, heights, siteLocked, gridSize, size, cellSize);
  }
  return siteLocked;
};

const snappedWaterSurface = (rawLevel: number, height: number, seaLevel: number): number => {
  if (height <= seaLevel && rawLevel <= seaLevel) return seaLevel + WATER_FLUSH_OFFSET;
  const qTop = Math.round(height);
  const step = Math.ceil(rawLevel - WATER_FLUSH_OFFSET - 1e-4);
  return Math.max(qTop + WATER_FLUSH_OFFSET, step + WATER_FLUSH_OFFSET);
};

const wetCellWaterSurface = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  nIdx: number,
): number => {
  const nh = heights[nIdx]!;
  const wl = waterLevel[nIdx]!;
  if (nh > seaLevel && wl <= Math.round(nh) + 0.05) return -Infinity;
  return snappedWaterSurface(wl, nh, seaLevel);
};

const maxNeighborWaterSurface = (
  gx: number,
  gz: number,
  radCells: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  _riverMask: Float32Array,
  seaLevel: number,
  gridSize: number,
  cellSize: number,
): number => {
  let maxWater = -Infinity;
  for (let dz = -radCells; dz <= radCells; dz += 1) {
    const nz = gz + dz;
    if (nz < 0 || nz >= gridSize) continue;
    const row = nz * gridSize;
    for (let dx = -radCells; dx <= radCells; dx += 1) {
      const nx = gx + dx;
      if (nx < 0 || nx >= gridSize || Math.hypot(dx, dz) * cellSize > FLOOD_SCAN_RADIUS_M) continue;
      maxWater = Math.max(maxWater, wetCellWaterSurface(heights, waterLevel, seaLevel, row + nx));
    }
  }
  return maxWater;
};

/**
 * Computes the hydrostatic flood-floor datum `maxNeighborWaterSurface(r=3m) + 1.25m` (honouring
 * `worldColumns.ts`'s `0.88m` flush snap) for every cell on the heightfield.
 */
export const computeFloodFloorGrid = (
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  seaLevel: number,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const out = new Float32Array(gridSize * gridSize).fill(-1e6);
  const radCells = Math.max(1, Math.ceil(FLOOD_SCAN_RADIUS_M / cellSize));
  for (let gz = 0; gz < gridSize; gz += 1) {
    const row = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const maxW = maxNeighborWaterSurface(
        gx,
        gz,
        radCells,
        heights,
        waterLevel,
        riverMask,
        seaLevel,
        gridSize,
        cellSize,
      );
      if (maxW > -1e5) out[row + gx] = maxW + FLOOD_DATUM_CLEARANCE_M;
    }
  }
  return out;
};
