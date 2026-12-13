import { roadSurfaceAt, surfaceIndexOf } from './roadSurface';
import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import type { WorldRouteKind } from '../../project/world/contract';
import { deckCandidates, isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';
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
  readonly roadSegIdx: Int32Array;
  readonly roadCoreY: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly blocked: (index: number) => boolean;
  readonly generation: number;
  readonly tags: Uint32Array;
  readonly tunnelSkip?: (wx: number, wz: number) => boolean;
  readonly decksAt: ReturnType<typeof indexGradeDecks>;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

/** Maps authored road/route declarations to paved `road`, `modern`, or soft `trail` profile strategy. */
export const resolveRoadProfileKind = (
  kind: 'road' | 'route',
  routeKind?: WorldRouteKind,
  isModern?: boolean,
  surfaceIndex?: number,
): RoadProfileKind => {
  const profile =
    surfaceIndex === undefined ? undefined : roadSurfaceAt(surfaceIndex).slope.profile;
  if ((isModern && kind === 'road') || profile === 'modern') return 'modern';
  if (profile === 'trail') return 'trail';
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
    const curbWidth = Math.max(1.4, cellSize * 1.15);
    return {
      kind,
      coreHalfWidth,
      curbWidth,
      vergeWidth: Math.max(curbWidth, width * 0.3),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('concrete'),
      vergeSurfaceIndex: surfaceIndexOf('concrete'),
    };
  }
  if (kind === 'road') {
    const curbWidth = Math.max(cellSize * 1.08, Math.min(1.3, width * 0.22));
    return {
      kind,
      coreHalfWidth,
      curbWidth,
      vergeWidth: Math.max(curbWidth, width * 0.28),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('stone'),
      vergeSurfaceIndex: surfaceIndexOf('gravel'),
    };
  }
  return {
    kind,
    coreHalfWidth,
    curbWidth: 0,
    vergeWidth: Math.max(cellSize * 1.05, width * 0.28),
    embankmentWidth: Math.max(cellSize * 1.1, width * 0.38),
    crownHeight: 0,
    curbSurfaceIndex: surfaceIndexOf('dirt'),
    vergeSurfaceIndex: surfaceIndexOf('dirt'),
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
  diagPad: number,
): BandSample | null => {
  const coreW = profile.coreHalfWidth + diagPad;
  if (dist <= coreW) {
    return { mask: 1, surface: coreSurface, heightWeight: 1, targetY: py };
  }
  const curbEnd = coreW + profile.curbWidth + (profile.curbWidth > 0 ? diagPad : 0);
  if (profile.curbWidth > 0 && dist <= curbEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, curbEnd - coreW));
    return {
      mask: 0.8 - t * 0.12,
      surface: profile.curbSurfaceIndex,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.28,
      targetY: py,
    };
  }
  const vergeEnd = coreW + Math.max(profile.curbWidth, profile.vergeWidth) + diagPad;
  if (profile.curbWidth === 0 && dist <= vergeEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, vergeEnd - coreW));
    return {
      mask: 0.56 - t * 0.18,
      surface: coreSurface,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.38,
      targetY: py,
    };
  }
  const embStart = profile.curbWidth > 0 ? curbEnd : vergeEnd;
  const totalW = vergeEnd + profile.embankmentWidth;
  if (dist > totalW) return null;
  const t = clamp01((dist - embStart) / Math.max(1e-4, totalW - embStart));
  return {
    mask: 0.28 * (1 - t),
    surface: profile.vergeSurfaceIndex,
    heightWeight: 0.62 * (1 - smoothstep(0, 1, t)),
    targetY: py,
  };
};

const ABUTMENT_RADIUS = 9.5;
export const indexGradeDecks = (decks: readonly BridgeDeckFootprint[]) =>
  deckCandidates(decks, ABUTMENT_RADIUS);

const isNearBridgeAbutment = (ctx: RoadStampContext, wx: number, wz: number): boolean =>
  ctx.decksAt(wx, wz).some(({ value: b }) => {
    const hs = b.span * 0.5;
    for (const s of [-1, 1]) {
      const ex = b.position[0] + b.direction[0] * hs * s;
      const ez = b.position[2] + b.direction[1] * hs * s;
      if (Math.hypot(wx - ex, wz - ez) <= ABUTMENT_RADIUS) return true;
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
  const prevSeg = ctx.roadSegIdx[nIdx]!;
  if (prevSeg < 0 || Math.abs(segIdx - prevSeg) < 10) return false;
  const prevY = ctx.roadCoreY[nIdx]!;
  return Math.abs(prevY - targetY) >= 2.0 && dist > ctx.profile.coreHalfWidth + 0.4;
};

const stampBandCell = (
  nIdx: number,
  wx: number,
  wz: number,
  dist: number,
  py: number,
  segIdx: number,
  diagPad: number,
  ctx: RoadStampContext,
): void => {
  if (ctx.blocked(nIdx)) return;
  if (!ctx.gradeTerrain || ctx.tunnelSkip?.(wx, wz) || isSubmergedRiverOrWater(ctx, nIdx, wx, wz)) {
    return;
  }
  const sample = evaluateBandSample(dist, py, ctx.profile, ctx.surfaceIndex, diagPad);
  if (!sample) return;
  // First touch sees the terrain left by previous roads, before any write by this road.
  if (ctx.tags[nIdx] !== ctx.generation) {
    ctx.tags[nIdx] = ctx.generation;
    ctx.baseHeights[nIdx] = ctx.heights[nIdx]!;
    ctx.roadDist[nIdx] = Infinity;
    ctx.roadSegIdx[nIdx] = -1;
  }
  const inBridge = ctx.decksAt(wx, wz).some(({ value: b }) => isPointOnBridgeDeck(b, wx, wz));
  const ownedByCurrent = ctx.roadDist[nIdx]! < 1e8;
  const blockedPad = Boolean(
    ctx.lockedPads[nIdx] && !ownedByCurrent && ctx.roadMask[nIdx]! >= 0.85,
  );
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
  ctx.roadSegIdx[nIdx] = segIdx;
  ctx.roadCoreY[nIdx] = py;
};

const segmentDiagonalPad = (vx: number, vz: number, cellSize: number): number => {
  const len = Math.hypot(vx, vz);
  if (len <= 1e-4) return 0;
  return 0.22 * ((Math.abs(vx) + Math.abs(vz)) / len - 1) * cellSize;
};

type RoadPoint = readonly [number, number, number];

export const gradeBounds = (
  a: RoadPoint,
  b: RoadPoint,
  ctx: Pick<RoadStampContext, 'profile' | 'size' | 'cellSize' | 'gridSize'>,
) => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const diagPad = segmentDiagonalPad(vx, vz, ctx.cellSize);
  const totalW =
    ctx.profile.coreHalfWidth +
    Math.max(ctx.profile.curbWidth, ctx.profile.vergeWidth) +
    ctx.profile.embankmentWidth +
    diagPad;
  const half = ctx.size * 0.5;
  const maxG = ctx.gridSize - 1;
  const minX = Math.max(0, Math.floor((Math.min(a[0], b[0]) - totalW + half) / ctx.cellSize));
  const maxX = Math.min(maxG, Math.ceil((Math.max(a[0], b[0]) + totalW + half) / ctx.cellSize));
  const minZ = Math.max(0, Math.floor((Math.min(a[2], b[2]) - totalW + half) / ctx.cellSize));
  const maxZ = Math.min(maxG, Math.ceil((Math.max(a[2], b[2]) + totalW + half) / ctx.cellSize));
  return { minX, maxX, minZ, maxZ, totalW, diagPad };
};

/** Stamps exact linear cross-section road/trail grading (core + continuous curb/shoulder + embankment). */
export const stampRoadProfileSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  segIdx: number,
  ctx: RoadStampContext,
): void => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const len2 = vx * vx + vz * vz;
  const { minX, maxX, minZ, maxZ, totalW, diagPad } = gradeBounds(a, b, ctx);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const wz = gridWorldCoord(nz, ctx.gridSize, ctx.size);
    const rowBase = nz * ctx.gridSize;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const wx = gridWorldCoord(nx, ctx.gridSize, ctx.size);
      const t = len2 > 1e-8 ? clamp01(((wx - a[0]) * vx + (wz - a[2]) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (a[0] + vx * t), wz - (a[2] + vz * t));
      if (dist > totalW) continue;
      stampBandCell(rowBase + nx, wx, wz, dist, a[1] + (b[1] - a[1]) * t, segIdx, diagPad, ctx);
    }
  }
};
