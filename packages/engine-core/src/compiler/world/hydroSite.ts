import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldSettlementSpec, WorldSourceUnit } from '../../project/world/contract';
import { gridWorldCoord } from './noise';

const WATER_FLUSH_OFFSET = 0.88;
const FLOOD_DATUM_CLEARANCE_M = 1.25;
const FLOOD_SCAN_RADIUS_M = 3.0;

const quinticFade = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const u = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return u * u * u * (u * (u * 6 - 15) + 10);
};

const isNearProtectedPortal = (
  source: WorldSourceUnit,
  self: WorldSettlementSpec,
  dist: number,
  coreR: number,
  wx: number,
  wz: number,
): boolean => {
  if (source.bridges.some((b) => Math.hypot(wx - b.at[0], wz - b.at[1]) <= b.span * 0.5 + 4)) {
    return true;
  }
  if (
    source.caves.some((c) => Math.hypot(wx - c.entrance[0], wz - c.entrance[2]) <= c.radius + 6)
  ) {
    return true;
  }
  if (dist > coreR) {
    return source.settlements.some(
      (o) => o !== self && Math.hypot(wx - o.at[0], wz - o.at[1]) <= o.radius + 1,
    );
  }
  return false;
};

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
  cutWeight: number,
  useDeflect: boolean,
  seaLevel: number,
  heights: Float32Array,
  siteLocked: Uint8Array,
): void => {
  const curH = heights[idx]!;
  if (isHarbor && curH <= seaLevel + 1.5) return;
  const t =
    dist <= coreR
      ? 1
      : useDeflect
        ? smoothstep(outerR, coreR, dist)
        : quinticFade(outerR, coreR, dist);
  const ringDist = Math.abs(dist - coreR);
  const deflectLift = useDeflect && curH < targetE && ringDist <= 5 ? (1 - ringDist / 5) * 1.2 : 0;
  const desired = targetE + deflectLift;
  const w = t * (curH > desired ? cutWeight : 1);
  if (w > 0) heights[idx] = curH * (1 - w) + desired * w;
  if (dist <= lockR && heights[idx]! > seaLevel + 1.5) {
    siteLocked[idx] = 1;
  }
};

const sampleCoreRelief = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  sx: number,
  sz: number,
  coreR: number,
  seaLevel: number,
): number => {
  const half = size * 0.5;
  const rad = Math.max(2, Math.ceil(coreR / cellSize));
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((sx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((sz + half) / cellSize)));
  let [minH, maxH] = [Infinity, -Infinity];
  for (let dz = -rad; dz <= rad; dz += 2) {
    const nz = cz + dz;
    if (nz < 0 || nz >= gridSize) continue;
    for (let dx = -rad; dx <= rad; dx += 2) {
      const nx = cx + dx;
      if (nx < 0 || nx >= gridSize || Math.hypot(dx, dz) * cellSize > coreR) continue;
      const h = heights[nz * gridSize + nx]!;
      if (h > seaLevel + 0.5) {
        minH = Math.min(minH, h);
        maxH = Math.max(maxH, h);
      }
    }
  }
  return maxH > minH ? maxH - minH : 0;
};

interface EnvelopeStampArgs {
  readonly source: WorldSourceUnit;
  readonly spec: WorldSettlementSpec;
  readonly heights: Float32Array;
  readonly siteLocked: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly coreR: number;
  readonly lockR: number;
  readonly outerR: number;
  readonly targetE: number;
  readonly isHarbor: boolean;
  readonly cutWeight: number;
  readonly useDeflect: boolean;
}

const stampSiteEnvelopeGrid = (a: EnvelopeStampArgs): void => {
  const half = a.size * 0.5;
  const minX = Math.max(0, Math.floor((a.spec.at[0] - a.outerR + half) / a.cellSize));
  const maxX = Math.min(a.gridSize - 1, Math.ceil((a.spec.at[0] + a.outerR + half) / a.cellSize));
  const minZ = Math.max(0, Math.floor((a.spec.at[1] - a.outerR + half) / a.cellSize));
  const maxZ = Math.min(a.gridSize - 1, Math.ceil((a.spec.at[1] + a.outerR + half) / a.cellSize));
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, a.gridSize, a.size);
    const row = gz * a.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, a.gridSize, a.size);
      const dist = Math.hypot(wx - a.spec.at[0], wz - a.spec.at[1]);
      if (dist > a.outerR || isNearProtectedPortal(a.source, a.spec, dist, a.coreR, wx, wz))
        continue;
      applyEnvelopeCell(
        row + gx,
        dist,
        a.coreR,
        a.outerR,
        a.lockR,
        a.targetE,
        a.isHarbor,
        a.cutWeight,
        a.useDeflect,
        a.source.terrain.seaLevel,
        a.heights,
        a.siteLocked,
      );
    }
  }
};

const resolveEnvelopeRadii = (spec: WorldSettlementSpec, isHarbor: boolean, pioneer: boolean) => {
  const smallPad =
    !pioneer && spec.radius <= 20
      ? spec.radius + Math.min(6, Math.max(2, spec.flatten.blend * 0.5))
      : spec.radius;
  const capped = isHarbor
    ? Math.max(10, Math.min(spec.radius * 0.72, 22))
    : Math.max(10, Math.min(smallPad, 26));
  const coreR = pioneer
    ? isHarbor
      ? Math.max(10, Math.round(spec.radius * 0.85))
      : Math.max(10, spec.radius)
    : capped;
  const lockR = isHarbor ? coreR * 0.85 : coreR;
  const outerR = pioneer
    ? coreR + Math.max(10, Math.min(28, spec.flatten.blend))
    : coreR + Math.min(10, Math.max(5, spec.flatten.blend * 0.6));
  return { coreR, lockR, outerR };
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
  const pioneer = spec.flatten.elevation !== undefined;
  const { coreR, lockR, outerR } = resolveEnvelopeRadii(spec, isHarbor, pioneer);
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
  const relief =
    spec.flatten.elevation !== undefined || !pioneer
      ? 0
      : sampleCoreRelief(
          heights,
          gridSize,
          size,
          cellSize,
          spec.at[0],
          spec.at[1],
          coreR,
          seaLevel,
        );
  const cutWeight =
    pioneer && (spec.flatten.elevation !== undefined || relief < coreR * 0.2) ? 1 : 0;
  stampSiteEnvelopeGrid({
    source,
    spec,
    heights,
    siteLocked,
    gridSize,
    size,
    cellSize,
    coreR,
    lockR,
    outerR,
    targetE,
    isHarbor,
    cutWeight,
    useDeflect: !pioneer,
  });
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
