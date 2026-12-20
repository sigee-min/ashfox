import { roadSurfaceAt, surfaceIndexOf } from './roadSurface';
import {
  resolveRoadEdgeCell,
  selectRoadLane,
  writeRoadCellOverrides,
  type ResolvedRoadProfile,
  type RoadCurbProfile,
  type RoadTileOverride,
} from './roadProfile';
import type { RoadBindings } from './biomeProfiles';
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
  readonly section?: ResolvedRoadProfile;
  readonly roadBindings?: RoadBindings;
  readonly roadTiles?: Record<number, RoadTileOverride>;
  readonly curbProfile?: RoadCurbProfile;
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
  section?: ResolvedRoadProfile,
): RoadProfile => {
  const coreHalfWidth = Math.max(0.5, width * 0.5);
  let base: RoadProfile;
  if (kind === 'modern') {
    const curbWidth = Math.max(1.4, cellSize * 1.15);
    base = {
      kind,
      coreHalfWidth,
      curbWidth,
      vergeWidth: Math.max(curbWidth, width * 0.3),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('concrete'),
      vergeSurfaceIndex: surfaceIndexOf('concrete'),
    };
  } else if (kind === 'road') {
    const curbWidth = Math.max(cellSize * 1.08, Math.min(1.3, width * 0.22));
    base = {
      kind,
      coreHalfWidth,
      curbWidth,
      vergeWidth: Math.max(curbWidth, width * 0.28),
      embankmentWidth: Math.max(cellSize * 1.4, width * 0.55),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('stone'),
      vergeSurfaceIndex: surfaceIndexOf('gravel'),
    };
  } else {
    base = {
      kind,
      coreHalfWidth,
      curbWidth: 0,
      vergeWidth: Math.max(cellSize * 1.05, width * 0.28),
      embankmentWidth: Math.max(cellSize * 1.1, width * 0.38),
      crownHeight: 0,
      curbSurfaceIndex: surfaceIndexOf('dirt'),
      vergeSurfaceIndex: surfaceIndexOf('dirt'),
    };
  }
  if (!section) return base;
  if (section.edge.kind === 'none') return { ...base, curbWidth: 0 };
  const curbWidth =
    base.curbWidth > 0 ? base.curbWidth : Math.max(cellSize * 1.08, Math.min(1.3, width * 0.22));
  return { ...base, curbWidth, vergeWidth: Math.max(curbWidth, base.vergeWidth) };
};

interface BandSample {
  readonly mask: number;
  readonly surface: number;
  readonly heightWeight: number;
  readonly targetY: number;
  readonly tileOverride?: RoadTileOverride;
  readonly curbHeightM?: number;
}

const sectionCoreOverride = (
  section: ResolvedRoadProfile,
  coreSurface: number,
  defaultCoreTile: string | undefined,
  lateral: number,
  verge?: 'none',
): RoadTileOverride | undefined => {
  const strip = selectRoadLane(section, lateral, section.width);
  if (strip.surface === defaultCoreTile && !verge) return undefined;
  return { code: coreSurface, tile: strip.surface, ...(verge ? { verge } : {}) };
};

const evaluateSectionCurb = (
  section: ResolvedRoadProfile,
  profile: RoadProfile,
  along: number,
  totalLen: number,
): Pick<BandSample, 'surface' | 'tileOverride' | 'curbHeightM'> => {
  const edge = section.edge;
  if (edge.kind === 'shoulder') {
    const surface = profile.curbSurfaceIndex;
    return {
      surface,
      ...(edge.surface
        ? { tileOverride: { code: surface, tile: edge.surface, verge: 'none' } }
        : {}),
    };
  }
  const edgeCell = resolveRoadEdgeCell(edge, along, totalLen)!;
  const core = roadSurfaceAt(edgeCell.code).section.coreTile;
  const needsOverride = edgeCell.tile !== core || edgeCell.verge === 'none';
  return {
    surface: edgeCell.code,
    ...(needsOverride
      ? { tileOverride: { code: edgeCell.code, tile: edgeCell.tile, verge: edgeCell.verge } }
      : {}),
    ...(edgeCell.verge === 'curb' ? { curbHeightM: edge.height } : {}),
  };
};

const evaluateSectionVerge = (
  section: ResolvedRoadProfile | undefined,
  coreSurface: number,
  defaultCoreTile: string | undefined,
  lateral: number,
): RoadTileOverride | undefined => {
  if (!section) return undefined;
  if (section.edge.surface) {
    return { code: coreSurface, tile: section.edge.surface, verge: 'none' };
  }
  return sectionCoreOverride(section, coreSurface, defaultCoreTile, lateral, 'none');
};

const evaluateCoreBand = (
  py: number,
  coreSurface: number,
  section?: ResolvedRoadProfile,
  defaultCoreTile?: string,
  lateral = 0,
): BandSample => {
  const tileOverride = section
    ? sectionCoreOverride(section, coreSurface, defaultCoreTile, lateral)
    : undefined;
  return {
    mask: 1,
    surface: coreSurface,
    heightWeight: 1,
    targetY: py,
    ...(tileOverride ? { tileOverride } : {}),
  };
};

const evaluateCurbBand = (
  t: number,
  py: number,
  profile: RoadProfile,
  section: ResolvedRoadProfile | undefined,
  along: number,
  totalLen: number,
): BandSample => {
  const curb = section ? evaluateSectionCurb(section, profile, along, totalLen) : undefined;
  return {
    mask: 0.8 - t * 0.12,
    surface: curb ? curb.surface : profile.curbSurfaceIndex,
    heightWeight: 1 - smoothstep(0, 1, t) * 0.28,
    targetY: py,
    ...(curb?.tileOverride ? { tileOverride: curb.tileOverride } : {}),
    ...(curb?.curbHeightM !== undefined ? { curbHeightM: curb.curbHeightM } : {}),
  };
};

const evaluateBandSample = (
  dist: number,
  py: number,
  profile: RoadProfile,
  coreSurface: number,
  diagPad: number,
  section?: ResolvedRoadProfile,
  defaultCoreTile?: string,
  lateral = 0,
  along = 0,
  totalLen = 0,
): BandSample | null => {
  const coreW = profile.coreHalfWidth + diagPad;
  if (dist <= coreW) return evaluateCoreBand(py, coreSurface, section, defaultCoreTile, lateral);
  const curbEnd = coreW + profile.curbWidth + (profile.curbWidth > 0 ? diagPad : 0);
  if (profile.curbWidth > 0 && dist <= curbEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, curbEnd - coreW));
    return evaluateCurbBand(t, py, profile, section, along, totalLen);
  }
  const vergeEnd = coreW + Math.max(profile.curbWidth, profile.vergeWidth) + diagPad;
  if (profile.curbWidth === 0 && dist <= vergeEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, vergeEnd - coreW));
    const tileOverride = evaluateSectionVerge(section, coreSurface, defaultCoreTile, lateral);
    return {
      mask: 0.56 - t * 0.18,
      surface: coreSurface,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.38,
      targetY: py,
      ...(tileOverride ? { tileOverride } : {}),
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
  defaultCoreTile: string | undefined,
  lateral: number,
  along: number,
  totalLen: number,
): void => {
  if (ctx.blocked(nIdx)) return;
  if (!ctx.gradeTerrain || ctx.tunnelSkip?.(wx, wz) || isSubmergedRiverOrWater(ctx, nIdx, wx, wz)) {
    return;
  }
  const sample = evaluateBandSample(
    dist,
    py,
    ctx.profile,
    ctx.surfaceIndex,
    diagPad,
    ctx.section,
    defaultCoreTile,
    lateral,
    along,
    totalLen,
  );
  if (!sample) return;
  // First touch sees the terrain left by previous roads, before any write by this road.
  if (ctx.tags[nIdx] !== ctx.generation) {
    ctx.tags[nIdx] = ctx.generation;
    ctx.baseHeights[nIdx] = ctx.heights[nIdx]!;
    ctx.roadDist[nIdx] = Infinity;
    ctx.roadSegIdx[nIdx] = -1;
  }
  if (dist >= ctx.roadDist[nIdx]!) return;
  if (isSwitchbackSpilloverBlocked(ctx, nIdx, segIdx, dist, sample.targetY)) return;
  const inBridge = ctx.decksAt(wx, wz).some(({ value: b }) => isPointOnBridgeDeck(b, wx, wz));
  const ownedByCurrent = ctx.roadDist[nIdx]! < 1e8;
  const blockedPad = Boolean(
    ctx.lockedPads[nIdx] && !ownedByCurrent && ctx.roadMask[nIdx]! >= 0.85,
  );
  const lockedSlopeConflict = blockedPad && Math.abs(ctx.heights[nIdx]! - sample.targetY) > 0.6;
  if (!inBridge && !lockedSlopeConflict && sample.mask >= ctx.roadMask[nIdx]!) {
    ctx.roadMask[nIdx] = sample.mask;
    ctx.roadSurface[nIdx] = sample.surface;
    writeRoadCellOverrides(
      ctx.roadTiles,
      ctx.curbProfile,
      nIdx,
      sample.surface,
      sample.tileOverride,
      sample.curbHeightM,
    );
  }
  if (blockedPad) return;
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
  alongStart = 0,
  totalLen = 0,
): void => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const len2 = vx * vx + vz * vz;
  const len = Math.sqrt(len2);
  const defaultCoreTile = ctx.roadBindings?.[roadSurfaceAt(ctx.surfaceIndex).slope.coreTile];
  const { minX, maxX, minZ, maxZ, totalW, diagPad } = gradeBounds(a, b, ctx);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const wz = gridWorldCoord(nz, ctx.gridSize, ctx.size);
    const rowBase = nz * ctx.gridSize;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const wx = gridWorldCoord(nx, ctx.gridSize, ctx.size);
      const t = len2 > 1e-8 ? clamp01(((wx - a[0]) * vx + (wz - a[2]) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (a[0] + vx * t), wz - (a[2] + vz * t));
      if (dist > totalW) continue;
      const lateral = len > 1e-8 ? ((wz - a[2]) * vx - (wx - a[0]) * vz) / len : 0;
      stampBandCell(
        rowBase + nx,
        wx,
        wz,
        dist,
        a[1] + (b[1] - a[1]) * t,
        segIdx,
        diagPad,
        ctx,
        defaultCoreTile,
        lateral,
        alongStart + t * len,
        totalLen,
      );
    }
  }
};
