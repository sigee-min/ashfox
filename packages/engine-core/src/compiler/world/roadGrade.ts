import { clamp01 } from '@ashfox/internal-contracts';
import { roadSurfaceAt, surfaceIndexOf } from './roadSurface';
import type { ResolvedRoadProfile, RoadTileOverride } from './roadProfile';
import type { RoadBindings } from './biomeProfiles';
import {
  evaluateCorridorCrossSection,
  normalizeCorridorSection,
  type CorridorSection,
} from './corridor';
import {
  CLEARANCE_HARD_CORE,
  CLEARANCE_PAVED,
  markCorridorClearanceCell,
} from './corridorClearance';
import { evaluateCorridorWinner } from './corridorGrade';
import { deckCandidates, isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';
import { gridWorldCoord } from './noise';

export type RoadProfile = CorridorSection;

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
  readonly clearanceTags?: readonly string[];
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

const surfaceCodeFromInput = (
  kindOrCode: number | 'road' | 'trail' | 'modern',
  section?: ResolvedRoadProfile,
): number => {
  if (typeof kindOrCode === 'number') return kindOrCode;
  if (section) return section.code;
  if (kindOrCode === 'modern') return surfaceIndexOf('asphalt');
  return kindOrCode === 'road' ? surfaceIndexOf('stone') : surfaceIndexOf('dirt');
};

/**
 * Constructs a normalized `RoadProfile` from surface table data and any authored
 * `road_profile`. Zero style-name geometry dispatch.
 */
export const createRoadProfile = (
  kindOrCode: number | 'road' | 'trail' | 'modern',
  width: number,
  cellSize: number,
  section?: ResolvedRoadProfile,
): RoadProfile =>
  normalizeCorridorSection(surfaceCodeFromInput(kindOrCode, section), width, cellSize, section);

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

const applyRoadTileOverride = (
  roadTiles: Record<number, RoadTileOverride> | undefined,
  idx: number,
  override: RoadTileOverride | undefined,
): void => {
  if (!roadTiles) return;
  if (override) roadTiles[idx] = override;
  else if (roadTiles[idx]) delete roadTiles[idx];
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
  const sample = evaluateCorridorCrossSection(
    dist,
    py,
    ctx.profile,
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
  if (isSwitchbackSpilloverBlocked(ctx, nIdx, segIdx, dist, sample.targetY)) return;
  const decision = evaluateCorridorWinner(ctx, nIdx, dist, segIdx, sample.targetY, sample.mask);
  if (!decision.acceptMaterial && !decision.acceptTerrain) return;
  const inBridge = ctx.decksAt(wx, wz).some(({ value: b }) => isPointOnBridgeDeck(b, wx, wz));
  if (!inBridge && decision.acceptMaterial) {
    ctx.roadMask[nIdx] = sample.mask;
    ctx.roadSurface[nIdx] = sample.surface;
    applyRoadTileOverride(ctx.roadTiles, nIdx, sample.tileOverride);
    ctx.roadDist[nIdx] = dist;
    ctx.roadSegIdx[nIdx] = segIdx;
    ctx.roadCoreY[nIdx] = py;
    if (sample.hardClearance) {
      markCorridorClearanceCell(
        ctx.roadMask,
        nIdx,
        sample.mask >= 0.85 ? CLEARANCE_PAVED | CLEARANCE_HARD_CORE : CLEARANCE_PAVED,
        ctx.heights[nIdx]!,
        `seg:${segIdx}`,
        ctx.clearanceTags,
      );
    }
  }
  if (!decision.acceptTerrain) return;
  const flood = ctx.floodFloor?.[nIdx] ?? -1e6;
  const localWl = ctx.waterLevel[nIdx]! > -1e5 ? ctx.waterLevel[nIdx]! + 1.0 : -1e6;
  const dryDatum = Math.max(flood, localWl, ctx.seaLevel + 1.0);
  const rawGraded =
    ctx.baseHeights[nIdx]! * (1 - sample.heightWeight) + sample.targetY * sample.heightWeight;
  ctx.heights[nIdx] = Math.max(rawGraded, dryDatum);
  ctx.roadDist[nIdx] = dist;
  ctx.roadSegIdx[nIdx] = segIdx;
  ctx.roadCoreY[nIdx] = py;
  if (!inBridge && sample.hardClearance) {
    markCorridorClearanceCell(
      ctx.roadMask,
      nIdx,
      sample.mask >= 0.85 ? CLEARANCE_PAVED | CLEARANCE_HARD_CORE : CLEARANCE_PAVED,
      ctx.heights[nIdx]!,
      `seg:${segIdx}`,
      ctx.clearanceTags,
    );
  }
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

/** Stamps exact linear cross-section corridor grading (core + curb/shoulder + embankment). */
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
