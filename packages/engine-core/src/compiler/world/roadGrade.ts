import { smoothstep } from '../../math/scalar';
import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldRouteKind } from '../../project/world/contract';
import { gridWorldCoord } from './noise';

export type RoadProfileKind = 'road' | 'trail';

export interface RoadProfile {
  readonly kind: RoadProfileKind;
  readonly coreHalfWidth: number;
  readonly curbWidth: number;
  readonly vergeWidth: number;
  readonly embankmentWidth: number;
  readonly crownHeight: number;
  readonly vergeSurfaceIndex: number;
}

export interface RoadBridgeZone {
  readonly x: number;
  readonly z: number;
  readonly halfSpan: number;
  readonly halfWidth: number;
}

export interface RoadStampContext {
  readonly profile: RoadProfile;
  readonly gradeTerrain: boolean;
  readonly surfaceIndex: number;
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadDist: Float32Array;
  readonly riverMask: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly bridges: readonly RoadBridgeZone[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

const STONE_SURFACE_IDX = 2;
const GRAVEL_SURFACE_IDX = 3;
const DIRT_SURFACE_IDX = 1;

/** Maps authored road/route declarations to the paved `road` or soft `trail` profile strategy. */
export const resolveRoadProfileKind = (
  kind: 'road' | 'route',
  routeKind?: WorldRouteKind,
): RoadProfileKind =>
  kind === 'road' || routeKind === 'trade' || routeKind === 'caravan' ? 'road' : 'trail';

/** Constructs an immutable `RoadProfile` value object for 3-band cross-section grading. */
export const createRoadProfile = (
  kind: RoadProfileKind,
  width: number,
  cellSize: number,
): RoadProfile => {
  const coreHalfWidth = Math.max(0.5, width * 0.5);
  if (kind === 'road') {
    return {
      kind,
      coreHalfWidth,
      curbWidth: Math.min(0.65, Math.max(0.35, width * 0.12)),
      vergeWidth: Math.max(cellSize * 0.85, width * 0.28),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0.14,
      vergeSurfaceIndex: GRAVEL_SURFACE_IDX,
    };
  }
  return {
    kind,
    coreHalfWidth,
    curbWidth: 0,
    vergeWidth: Math.max(cellSize * 0.75, width * 0.24),
    embankmentWidth: Math.max(cellSize * 1.1, width * 0.38),
    crownHeight: 0,
    vergeSurfaceIndex: DIRT_SURFACE_IDX,
  };
};

interface BandSample {
  readonly mask: number;
  readonly surface: number;
  readonly heightWeight: number;
  readonly targetY: number;
}

const evaluateBandSample = (
  dist: number,
  py: number,
  profile: RoadProfile,
  coreSurface: number,
): BandSample | null => {
  const coreW = profile.coreHalfWidth;
  if (dist <= coreW) {
    const u = dist / coreW;
    return {
      mask: 1,
      surface: coreSurface,
      heightWeight: 1,
      targetY: py + profile.crownHeight * (1 - u * u),
    };
  }
  const vergeEnd = coreW + profile.vergeWidth;
  if (dist <= vergeEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, profile.vergeWidth));
    const isCurb = profile.curbWidth > 0 && dist <= coreW + profile.curbWidth;
    return {
      mask: 0.82 - t * 0.4,
      surface: isCurb ? STONE_SURFACE_IDX : profile.vergeSurfaceIndex,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.38,
      targetY: py,
    };
  }
  const totalW = vergeEnd + profile.embankmentWidth;
  if (dist > totalW) return null;
  const t = clamp01((dist - vergeEnd) / Math.max(1e-4, profile.embankmentWidth));
  return {
    mask: 0.28 * (1 - t),
    surface: profile.vergeSurfaceIndex,
    heightWeight: 0.62 * (1 - smoothstep(0, 1, t)),
    targetY: py,
  };
};

const isInBridgeZone = (wx: number, wz: number, bridges: readonly RoadBridgeZone[]): boolean => {
  for (let i = 0; i < bridges.length; i += 1) {
    const b = bridges[i]!;
    if (Math.hypot(wx - b.x, wz - b.z) <= b.halfSpan) return true;
  }
  return false;
};

const stampBandCell = (
  nIdx: number,
  wx: number,
  wz: number,
  dist: number,
  py: number,
  ctx: RoadStampContext,
): void => {
  if (!ctx.gradeTerrain || ctx.riverMask[nIdx]! >= 0.22) return;
  const sample = evaluateBandSample(dist, py, ctx.profile, ctx.surfaceIndex);
  if (!sample) return;
  const inBridge = ctx.bridges.length > 0 && isInBridgeZone(wx, wz, ctx.bridges);
  if (!inBridge && sample.mask >= ctx.roadMask[nIdx]!) {
    ctx.roadMask[nIdx] = sample.mask;
    ctx.roadSurface[nIdx] = sample.surface;
  }
  if (!ctx.lockedPads[nIdx] && dist < ctx.roadDist[nIdx]!) {
    ctx.roadDist[nIdx] = dist;
    ctx.heights[nIdx] =
      ctx.baseHeights[nIdx]! * (1 - sample.heightWeight) + sample.targetY * sample.heightWeight;
  }
};

const stampBandDisk = (px: number, py: number, pz: number, ctx: RoadStampContext): void => {
  const half = ctx.size * 0.5;
  const totalW = ctx.profile.coreHalfWidth + ctx.profile.vergeWidth + ctx.profile.embankmentWidth;
  const radCells = Math.ceil(totalW / ctx.cellSize);
  const cx = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((px + half) / ctx.cellSize)));
  const cz = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((pz + half) / ctx.cellSize)));
  const minZ = Math.max(0, cz - radCells);
  const maxZ = Math.min(ctx.gridSize - 1, cz + radCells);
  const minX = Math.max(0, cx - radCells);
  const maxX = Math.min(ctx.gridSize - 1, cx + radCells);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const wz = gridWorldCoord(nz, ctx.gridSize, ctx.size);
    const rowBase = nz * ctx.gridSize;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const wx = gridWorldCoord(nx, ctx.gridSize, ctx.size);
      stampBandCell(rowBase + nx, wx, wz, Math.hypot(wx - px, wz - pz), py, ctx);
    }
  }
};

/** Stamps 3-band road/trail grading (core + curb/verge + embankment) along one spline segment. */
export const stampRoadProfileSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  ctx: RoadStampContext,
): void => {
  const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
  const steps = Math.max(1, Math.ceil(segLen / (ctx.cellSize * 0.45)));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    stampBandDisk(
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
      ctx,
    );
  }
};
