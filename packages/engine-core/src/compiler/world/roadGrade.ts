import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import type { WorldRouteKind } from '../../project/world/contract';
import { isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';
import { gridWorldCoord } from './noise';

type RoadProfileKind = 'road' | 'trail' | 'modern';

interface RoadProfile {
  readonly kind: RoadProfileKind;
  readonly coreHalfWidth: number;
  readonly curbWidth: number;
  readonly vergeWidth: number;
  readonly embankmentWidth: number;
  readonly crownHeight: number;
  readonly curbSurfaceIndex: number;
  readonly vergeSurfaceIndex: number;
}

/** Authored bridge on the road being graded; its deck axis follows the routed polyline. */
export interface RoadBridgeZone {
  readonly x: number;
  readonly z: number;
  readonly span: number;
  readonly width: number;
}

export interface RoadStampContext {
  readonly profile: RoadProfile;
  readonly gradeTerrain: boolean;
  readonly surfaceIndex: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadDist: Float32Array;
  readonly roadSegIdx?: Int32Array;
  readonly roadCoreY?: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly buildings?: Uint8Array;
  readonly tunnelSkip?: (wx: number, wz: number) => boolean;
  readonly bridges: readonly BridgeDeckFootprint[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

const STONE_SURFACE_IDX = 2;
const GRAVEL_SURFACE_IDX = 3;
const DIRT_SURFACE_IDX = 1;
const CONCRETE_SURFACE_IDX = 6;

/** Maps authored road/route declarations to paved `road`, `modern`, or soft `trail` profile strategy. */
export const resolveRoadProfileKind = (
  kind: 'road' | 'route',
  routeKind?: WorldRouteKind,
  isModern?: boolean,
): RoadProfileKind => {
  if (isModern && kind === 'road') return 'modern';
  return kind === 'road' || routeKind === 'trade' || routeKind === 'caravan' ? 'road' : 'trail';
};

/** Constructs an immutable `RoadProfile` value object for 3-band cross-section grading (0m cross-fall). */
export const createRoadProfile = (
  kind: RoadProfileKind,
  width: number,
  cellSize: number,
): RoadProfile => {
  const coreHalfWidth = Math.max(0.5, width * 0.5);
  if (kind === 'modern') {
    return {
      kind,
      coreHalfWidth,
      curbWidth: 1.4,
      vergeWidth: Math.max(1.5, width * 0.3),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: CONCRETE_SURFACE_IDX,
      vergeSurfaceIndex: CONCRETE_SURFACE_IDX,
    };
  }
  if (kind === 'road') {
    return {
      kind,
      coreHalfWidth,
      curbWidth: Math.min(0.65, Math.max(0.35, width * 0.12)),
      vergeWidth: Math.max(cellSize * 0.85, width * 0.28),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: STONE_SURFACE_IDX,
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
    curbSurfaceIndex: DIRT_SURFACE_IDX,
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
    return {
      mask: 1,
      surface: coreSurface,
      heightWeight: 1,
      targetY: py,
    };
  }
  const vergeEnd = coreW + profile.vergeWidth;
  if (dist <= vergeEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, profile.vergeWidth));
    const isCurb = profile.curbWidth > 0 && dist <= coreW + profile.curbWidth;
    return {
      mask: 0.82 - t * 0.4,
      surface: isCurb ? profile.curbSurfaceIndex : profile.vergeSurfaceIndex,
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

const isNearBridgeAbutment = (ctx: RoadStampContext, wx: number, wz: number): boolean =>
  ctx.bridges.some((b) => {
    const hs = b.span * 0.5;
    for (const s of [-1, 1]) {
      const ex = b.position[0] + b.direction[0] * hs * s;
      const ez = b.position[2] + b.direction[1] * hs * s;
      if (Math.hypot(wx - ex, wz - ez) <= 9.5) return true;
    }
    return false;
  });

const isSubmergedRiverOrWater = (
  ctx: RoadStampContext,
  nIdx: number,
  wx: number,
  wz: number,
): boolean => {
  const h = ctx.heights[nIdx]!;
  if (ctx.riverMask[nIdx]! > 0.25) return true;
  if (ctx.riverMask[nIdx]! >= 0.15 || ctx.waterLevel[nIdx]! > ctx.seaLevel + 0.9) {
    return ctx.waterLevel[nIdx]! > h + 0.05 || h <= ctx.seaLevel || ctx.riverMask[nIdx]! >= 0.2;
  }
  if (h > ctx.seaLevel && ctx.waterLevel[nIdx]! <= h + 0.05) return false;
  return h < ctx.seaLevel - 4.0 || !isNearBridgeAbutment(ctx, wx, wz);
};

const isSwitchbackSpilloverBlocked = (
  ctx: RoadStampContext,
  nIdx: number,
  segIdx: number,
  dist: number,
  targetY: number,
): boolean => {
  const prevSeg = ctx.roadSegIdx?.[nIdx] ?? -1;
  if (prevSeg < 0 || Math.abs(segIdx - prevSeg) < 10) return false;
  const prevY = ctx.roadCoreY?.[nIdx] ?? targetY;
  return Math.abs(prevY - targetY) >= 2.0 && dist > ctx.profile.coreHalfWidth + 0.4;
};

const stampBandCell = (
  nIdx: number,
  wx: number,
  wz: number,
  dist: number,
  py: number,
  segIdx: number,
  ctx: RoadStampContext,
): void => {
  if (!ctx.gradeTerrain || ctx.tunnelSkip?.(wx, wz) || isSubmergedRiverOrWater(ctx, nIdx, wx, wz)) {
    return;
  }
  const sample = evaluateBandSample(dist, py, ctx.profile, ctx.surfaceIndex);
  if (!sample) return;
  const inBridge = ctx.bridges.some((b) => isPointOnBridgeDeck(b, wx, wz));
  const ownedByCurrent = ctx.roadDist[nIdx]! < 1e8;
  const blockedPad =
    Boolean(ctx.buildings?.[nIdx]) ||
    Boolean(ctx.lockedPads[nIdx] && !ownedByCurrent && ctx.roadMask[nIdx]! >= 0.85);
  const lockedSlopeConflict = blockedPad && Math.abs(ctx.heights[nIdx]! - sample.targetY) > 0.6;
  if (!inBridge && !lockedSlopeConflict && sample.mask >= ctx.roadMask[nIdx]!) {
    ctx.roadMask[nIdx] = sample.mask;
    ctx.roadSurface[nIdx] = sample.surface;
  }
  if (blockedPad || dist >= ctx.roadDist[nIdx]!) return;
  if (isSwitchbackSpilloverBlocked(ctx, nIdx, segIdx, dist, sample.targetY)) return;
  const flood = ctx.floodFloor?.[nIdx] ?? -1e6;
  const localWl = ctx.waterLevel[nIdx]! > -1e5 ? ctx.waterLevel[nIdx]! + 1.0 : -1e6;
  const dryDatum = Math.max(flood, localWl, ctx.seaLevel + 1.0);
  const rawGraded =
    ctx.baseHeights[nIdx]! * (1 - sample.heightWeight) + sample.targetY * sample.heightWeight;
  ctx.heights[nIdx] = Math.max(rawGraded, dryDatum);
  ctx.roadDist[nIdx] = dist;
  if (ctx.roadSegIdx) ctx.roadSegIdx[nIdx] = segIdx;
  if (ctx.roadCoreY) ctx.roadCoreY[nIdx] = py;
};

const stampBandDisk = (
  px: number,
  py: number,
  pz: number,
  segIdx: number,
  ctx: RoadStampContext,
): void => {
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
      stampBandCell(rowBase + nx, wx, wz, Math.hypot(wx - px, wz - pz), py, segIdx, ctx);
    }
  }
};

/** Stamps 3-band road/trail grading (0m cross-fall + curb/verge + embankment) along one spline segment. */
export const stampRoadProfileSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  segIdx: number,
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
      segIdx,
      ctx,
    );
  }
};
