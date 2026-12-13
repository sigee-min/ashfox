import { usesShorelineSite } from './village/districts';
import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldSettlementSpec, WorldSourceUnit } from '../../project/world/contract';
import { gridWorldCoord } from './noise';
import { waterSurface, DRY_WATER_LEVEL } from './waterSurface';
import { indexSiteExclusions, type SiteExclusions } from './siteExclusions';

const FLOOD_DATUM_CLEARANCE_M = 1.25;
const FLOOD_SCAN_RADIUS_M = 3.0;
const FLOOD_VALID_MIN = -1e5;

const quinticFade = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const u = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return u * u * u * (u * (u * 6 - 15) + 10);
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
  preserveShore: boolean,
  useDeflect: boolean,
  seaLevel: number,
  heights: Float32Array,
  siteLocked: Uint8Array,
): void => {
  const curH = heights[idx]!;
  if (preserveShore && curH <= seaLevel + 1.5) return;
  const t =
    dist <= coreR
      ? 1
      : useDeflect
        ? smoothstep(outerR, coreR, dist)
        : quinticFade(outerR, coreR, dist);
  const ringDist = Math.abs(dist - coreR);
  const deflectLift = useDeflect && curH < targetE && ringDist <= 5 ? (1 - ringDist / 5) * 1.2 : 0;
  const desired = targetE + deflectLift;
  const w = useDeflect && curH > desired ? 0 : t;
  if (w > 0) heights[idx] = curH * (1 - w) + desired * w;
  if (dist <= lockR && heights[idx]! > seaLevel + 1.5) {
    siteLocked[idx] = 1;
  }
};

interface EnvelopeStampArgs {
  readonly exclusions: SiteExclusions;
  readonly seaLevel: number;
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
  readonly preserveShore: boolean;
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
      if (dist > a.outerR || a.exclusions(row + gx, dist, a.coreR, a.spec.radius)) continue;
      applyEnvelopeCell(
        row + gx,
        dist,
        a.coreR,
        a.outerR,
        a.lockR,
        a.targetE,
        a.preserveShore,
        a.useDeflect,
        a.seaLevel,
        a.heights,
        a.siteLocked,
      );
    }
  }
};

const resolveEnvelopeRadii = (
  spec: WorldSettlementSpec,
  preserveShore: boolean,
  pioneer: boolean,
) => {
  const smallPad =
    !pioneer && spec.radius <= 20
      ? spec.radius + Math.min(6, Math.max(2, spec.flatten.blend * 0.5))
      : spec.radius;
  const capped = preserveShore
    ? Math.max(10, Math.min(spec.radius * 0.72, 22))
    : Math.max(10, Math.min(smallPad, 26));
  const coreR = pioneer
    ? preserveShore
      ? Math.max(10, Math.round(spec.radius * 0.85))
      : Math.max(10, spec.radius)
    : capped;
  const lockR = preserveShore ? coreR * 0.85 : coreR;
  const outerR = pioneer
    ? coreR + Math.max(10, Math.min(28, spec.flatten.blend))
    : coreR + Math.min(10, Math.max(5, spec.flatten.blend * 0.6));
  return { coreR, lockR, outerR };
};

const applySingleSiteEnvelope = (
  exclusions: SiteExclusions,
  seaLevel: number,
  spec: WorldSettlementSpec,
  preserveShore: boolean,
  heights: Float32Array,
  siteLocked: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const pioneer = spec.flatten.elevation !== undefined;
  const { coreR, lockR, outerR } = resolveEnvelopeRadii(spec, preserveShore, pioneer);
  const targetE =
    spec.flatten.elevation ??
    Math.max(
      seaLevel + 2.5,
      Math.round(
        sampleSiteMeanHeight(heights, gridSize, size, cellSize, spec.at[0], spec.at[1], seaLevel),
      ),
    );
  stampSiteEnvelopeGrid({
    exclusions,
    seaLevel,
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
    preserveShore,
    useDeflect: !pioneer,
  });
};

/**
 * Applies a coarse pre-hydrology site envelope and deflection crown around settlements so rivers
 * route naturally around town cores and curtain walls while still preserving shoreline districts.
 */
export const applyPreHydrologySiteEnvelopes = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
): Uint8Array => {
  const siteLocked = new Uint8Array(gridSize * gridSize);
  if (!source.settlements.length) return siteLocked;
  const exclusions = indexSiteExclusions(source, gridSize, size);
  const terrain = { seaLevel: source.terrain.seaLevel, heights, gridSize, size, cellSize };
  const shoreline = source.settlements.map((spec) => usesShorelineSite(spec, terrain));
  for (const [i, spec] of source.settlements.entries()) {
    applySingleSiteEnvelope(
      exclusions,
      source.terrain.seaLevel,
      spec,
      shoreline[i]!,
      heights,
      siteLocked,
      gridSize,
      size,
      cellSize,
    );
  }
  return siteLocked;
};

interface DiskSpanGroup {
  readonly halfSpan: number;
  readonly absDzList: number[];
}

const buildDiskSpanGroups = (
  radCells: number,
  gridSize: number,
  cellSize: number,
): readonly DiskSpanGroup[] => {
  const maxDz = Math.min(radCells, gridSize - 1);
  const maxDx = Math.min(radCells, gridSize - 1);
  const groups: DiskSpanGroup[] = [];
  let cursor = maxDx;
  for (let absDz = 0; absDz <= maxDz; absDz += 1) {
    while (cursor >= 0 && Math.hypot(cursor, absDz) * cellSize > FLOOD_SCAN_RADIUS_M) {
      cursor -= 1;
    }
    if (cursor < 0) break;
    const prev = groups[groups.length - 1];
    if (prev && prev.halfSpan === cursor) {
      prev.absDzList.push(absDz);
    } else {
      groups.push({ halfSpan: cursor, absDzList: [absDz] });
    }
  }
  return groups;
};

const fillWetFloodRow = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  rowOffset: number,
  gridSize: number,
  rowOut: Float32Array,
): readonly [number, number] => {
  let minWetX = gridSize;
  let maxWetX = -1;
  for (let x = 0; x < gridSize; x += 1) {
    const i = rowOffset + x;
    const v = waterSurface(waterLevel[i]!, heights[i]!, seaLevel);
    if (v > FLOOD_VALID_MIN) {
      rowOut[x] = v + FLOOD_DATUM_CLEARANCE_M;
      if (x < minWetX) minWetX = x;
      maxWetX = x;
    } else {
      rowOut[x] = DRY_WATER_LEVEL;
    }
  }
  return [minWetX, maxWetX];
};

const buildRowSparseTable = (table: Float32Array, gridSize: number, maxLog: number): void => {
  for (let k = 1; k <= maxLog; k += 1) {
    const step = 1 << (k - 1);
    const limit = gridSize - (1 << k);
    const prevBase = (k - 1) * gridSize;
    const currBase = k * gridSize;
    for (let x = 0; x <= limit; x += 1) {
      table[currBase + x] = Math.max(table[prevBase + x]!, table[prevBase + x + step]!);
    }
  }
};

const queryRowRangeMax = (
  table: Float32Array,
  gridSize: number,
  left: number,
  right: number,
): number => {
  const len = right - left + 1;
  const k = 31 - Math.clz32(len);
  const base = k * gridSize;
  return Math.max(table[base + left]!, table[base + right - (1 << k) + 1]!);
};

const computeRowWindowMax = (
  table: Float32Array,
  gridSize: number,
  halfSpan: number,
  xStart: number,
  xEnd: number,
  rowMax: Float32Array,
): void => {
  if (halfSpan === 0) {
    for (let x = xStart; x <= xEnd; x += 1) rowMax[x] = table[x]!;
    return;
  }
  const interiorStart = Math.max(xStart, halfSpan);
  const interiorEnd = Math.min(xEnd, gridSize - 1 - halfSpan);
  if (interiorStart > interiorEnd) {
    for (let x = xStart; x <= xEnd; x += 1) {
      const left = x > halfSpan ? x - halfSpan : 0;
      const right = x + halfSpan < gridSize ? x + halfSpan : gridSize - 1;
      rowMax[x] = queryRowRangeMax(table, gridSize, left, right);
    }
    return;
  }
  for (let x = xStart; x < interiorStart; x += 1) {
    rowMax[x] = queryRowRangeMax(table, gridSize, 0, x + halfSpan);
  }
  const k = 31 - Math.clz32(2 * halfSpan + 1);
  const base = k * gridSize;
  const rightShift = halfSpan - (1 << k) + 1;
  for (let x = interiorStart; x <= interiorEnd; x += 1) {
    rowMax[x] = Math.max(table[base + x - halfSpan]!, table[base + x + rightShift]!);
  }
  for (let x = interiorEnd + 1; x <= xEnd; x += 1) {
    rowMax[x] = queryRowRangeMax(table, gridSize, x - halfSpan, gridSize - 1);
  }
};

const applyRowMaxToTarget = (
  out: Float32Array,
  dstRowOffset: number,
  rowMax: Float32Array,
  xStart: number,
  xEnd: number,
): void => {
  for (let gx = xStart; gx <= xEnd; gx += 1) {
    const v = rowMax[gx]!;
    if (v > out[dstRowOffset + gx]!) out[dstRowOffset + gx] = v;
  }
};

const scatterRowSpans = (
  out: Float32Array,
  table: Float32Array,
  rowMax: Float32Array,
  groups: readonly DiskSpanGroup[],
  z: number,
  gridSize: number,
  minWetX: number,
  maxWetX: number,
): void => {
  for (const group of groups) {
    const xStart = Math.max(0, minWetX - group.halfSpan);
    const xEnd = Math.min(gridSize - 1, maxWetX + group.halfSpan);
    computeRowWindowMax(table, gridSize, group.halfSpan, xStart, xEnd, rowMax);
    for (const absDz of group.absDzList) {
      if (z - absDz >= 0) {
        applyRowMaxToTarget(out, (z - absDz) * gridSize, rowMax, xStart, xEnd);
      }
      if (absDz > 0 && z + absDz < gridSize) {
        applyRowMaxToTarget(out, (z + absDz) * gridSize, rowMax, xStart, xEnd);
      }
    }
  }
};

/**
 * Computes the hydrostatic flood-floor datum `maxNeighborWaterSurface(r=3m) + 1.25m` for every cell on the heightfield.
 */
export const computeFloodFloorGrid = (
  heights: Float32Array,
  waterLevel: Float32Array,
  _riverMask: Float32Array,
  seaLevel: number,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  if (gridSize <= 0) return new Float32Array(0);
  const out = new Float32Array(gridSize * gridSize).fill(DRY_WATER_LEVEL);
  const radCells = Math.max(1, Math.ceil(FLOOD_SCAN_RADIUS_M / cellSize));
  const groups = buildDiskSpanGroups(radCells, gridSize, cellSize);
  if (groups.length === 0) return out;
  const maxWin = Math.min(gridSize, 2 * groups[0]!.halfSpan + 1);
  const maxLog = 31 - Math.clz32(maxWin);
  const table = new Float32Array((maxLog + 1) * gridSize);
  const rowMax = new Float32Array(gridSize);
  for (let z = 0; z < gridSize; z += 1) {
    const [minWetX, maxWetX] = fillWetFloodRow(
      heights,
      waterLevel,
      seaLevel,
      z * gridSize,
      gridSize,
      table,
    );
    if (minWetX > maxWetX) continue;
    if (maxLog > 0) buildRowSparseTable(table, gridSize, maxLog);
    scatterRowSpans(out, table, rowMax, groups, z, gridSize, minWetX, maxWetX);
  }
  return out;
};
