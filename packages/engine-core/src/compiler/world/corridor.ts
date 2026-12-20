import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import type { WorldGradeMode } from '../../project/world/contract';
import type { ResolvedRoadProfile, RoadTileOverride } from './roadProfile';
import { resolveRoadEdgeCell, selectRoadLane } from './roadProfile';
import { roadSurfaceAt, surfaceIndexOf } from './roadSurface';

/** Explicit physical feasibility bounds enforced per `grade_mode` without silent substitution. */
const CORRIDOR_FEASIBILITY_BOUNDS = {
  maxCutDepthM: 6,
  maxFillHeightM: 6,
  maxRetainingHeightM: 10,
  maxStairRiserM: 1,
  maxStairsPerLanding: 12,
  minLandingLengthM: 1.5,
  maxBridgeSpanM: 128,
  minBridgeHeadroomM: 2,
  maxBridgeApproachSlope: 0.24,
} as const;

export class CorridorFeasibilityError extends Error {
  readonly code: string;
  readonly corridorId: string;

  constructor(corridorId: string, code: string, message: string) {
    super(`Corridor ${corridorId}: ${message}`);
    this.name = 'CorridorFeasibilityError';
    this.code = code;
    this.corridorId = corridorId;
  }
}

export interface CorridorEdgeSpec {
  readonly kind: 'none' | 'shoulder' | 'curb' | 'gutter';
  readonly height: number;
  readonly surface?: string;
}

export interface CorridorLaneStrip {
  readonly use: string;
  readonly width: number;
  readonly offset: number;
  readonly surface: string;
}

/** Single normalized cross-section derived purely from data (`road_profile` + surface table). */
export interface CorridorSection {
  readonly width: number;
  readonly coreHalfWidth: number;
  readonly curbWidth: number;
  readonly vergeWidth: number;
  readonly embankmentWidth: number;
  readonly crownHeight: number;
  readonly surfaceIndex: number;
  readonly curbSurfaceIndex: number;
  readonly vergeSurfaceIndex: number;
  readonly lanes: readonly CorridorLaneStrip[];
  readonly edge: CorridorEdgeSpec;
  readonly wear: number;
}

/** Directed centerline sample carrying full frame, grade, level, and clearance metadata. */
interface CorridorSample {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly arcLength: number;
  readonly tangent: readonly [number, number];
  readonly right: readonly [number, number];
  readonly level: number;
  readonly finishedGrade: number;
  readonly isStep: boolean;
  readonly isLanding: boolean;
  readonly isBridge: boolean;
  readonly hardClearance: boolean;
}

interface CorridorBandSample {
  readonly mask: number;
  readonly surface: number;
  readonly heightWeight: number;
  readonly targetY: number;
  readonly signedLateral: number;
  readonly tileOverride?: RoadTileOverride;
  readonly curbHeightM?: number;
  readonly hardClearance: boolean;
}

/**
 * Normalizes a corridor cross-section strictly from numeric/material surface data and any
 * authored `road_profile`. Zero style-name or domain-theme branching.
 */
export const normalizeCorridorSection = (
  surfaceIndex: number,
  width: number,
  cellSize: number,
  profile?: ResolvedRoadProfile,
): CorridorSection => {
  const decl = roadSurfaceAt(surfaceIndex).slope;
  const coreHalfWidth = Math.max(0.5, width * 0.5);
  const rawCurb = decl.curbWidthM > 0 ? Math.max(decl.curbWidthM, cellSize * 1.08) : 0;
  const baseVerge = Math.max(rawCurb || cellSize * 1.05, width * decl.vergeScale);
  const embankmentWidth = Math.max(cellSize * 1.1, width * decl.embankmentScale);
  const curbSurfaceIndex = surfaceIndexOf(decl.curbSurface);
  const vergeSurfaceIndex = surfaceIndexOf(decl.vergeSurface);

  const edge: CorridorEdgeSpec = profile
    ? profile.edge
    : rawCurb > 0
      ? { kind: 'curb', height: 0.18 }
      : { kind: 'none', height: 0 };
  const curbWidth =
    edge.kind === 'none'
      ? 0
      : rawCurb > 0
        ? rawCurb
        : Math.max(cellSize * 1.08, Math.min(1.3, width * 0.22));
  const lanes: readonly CorridorLaneStrip[] = profile
    ? profile.lanes
    : [{ use: 'core', width, offset: 0, surface: '' }];

  return {
    width,
    coreHalfWidth,
    curbWidth,
    vergeWidth: Math.max(curbWidth, baseVerge),
    embankmentWidth,
    crownHeight: 0,
    surfaceIndex,
    curbSurfaceIndex,
    vergeSurfaceIndex,
    lanes,
    edge,
    wear: profile?.wear ?? 0,
  };
};

const evaluateSectionCoreTile = (
  profile: ResolvedRoadProfile | undefined,
  coreSurface: number,
  defaultCoreTile: string | undefined,
  lateral: number,
  verge?: 'none',
): RoadTileOverride | undefined => {
  if (!profile) return undefined;
  const strip = selectRoadLane(profile, lateral, profile.width);
  if (strip.surface === defaultCoreTile && !verge) return undefined;
  return { code: coreSurface, tile: strip.surface, ...(verge ? { verge } : {}) };
};

const evaluateSectionCurbTile = (
  profile: ResolvedRoadProfile | undefined,
  section: CorridorSection,
  along: number,
  totalLen: number,
): Pick<CorridorBandSample, 'surface' | 'tileOverride' | 'curbHeightM'> => {
  if (!profile) return { surface: section.curbSurfaceIndex };
  const edge = profile.edge;
  if (edge.kind === 'shoulder') {
    return {
      surface: section.curbSurfaceIndex,
      ...(edge.surface
        ? { tileOverride: { code: section.curbSurfaceIndex, tile: edge.surface, verge: 'none' } }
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

/** Evaluates one cross-section sample at signed lateral distance `lateral` and arc `along`. */
export const evaluateCorridorCrossSection = (
  dist: number,
  py: number,
  section: CorridorSection,
  diagPad: number,
  profile: ResolvedRoadProfile | undefined,
  defaultCoreTile: string | undefined,
  lateral: number,
  along: number,
  totalLen: number,
): CorridorBandSample | null => {
  const coreW = section.coreHalfWidth + diagPad;
  if (dist <= coreW) {
    const tileOverride = evaluateSectionCoreTile(
      profile,
      section.surfaceIndex,
      defaultCoreTile,
      lateral,
    );
    return {
      mask: 1,
      surface: section.surfaceIndex,
      heightWeight: 1,
      targetY: py,
      signedLateral: lateral,
      hardClearance: true,
      ...(tileOverride ? { tileOverride } : {}),
    };
  }
  const curbEnd = coreW + section.curbWidth + (section.curbWidth > 0 ? diagPad : 0);
  if (section.curbWidth > 0 && dist <= curbEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, curbEnd - coreW));
    const curb = evaluateSectionCurbTile(profile, section, along, totalLen);
    return {
      mask: 0.8 - t * 0.12,
      surface: curb.surface,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.28,
      targetY: py,
      signedLateral: lateral,
      hardClearance: true,
      ...(curb.tileOverride ? { tileOverride: curb.tileOverride } : {}),
      ...(curb.curbHeightM !== undefined ? { curbHeightM: curb.curbHeightM } : {}),
    };
  }
  const vergeEnd = coreW + Math.max(section.curbWidth, section.vergeWidth) + diagPad;
  if (section.curbWidth === 0 && dist <= vergeEnd) {
    const t = clamp01((dist - coreW) / Math.max(1e-4, vergeEnd - coreW));
    const tileOverride = profile?.edge.surface
      ? { code: section.surfaceIndex, tile: profile.edge.surface, verge: 'none' as const }
      : evaluateSectionCoreTile(profile, section.surfaceIndex, defaultCoreTile, lateral, 'none');
    return {
      mask: 0.56 - t * 0.18,
      surface: section.surfaceIndex,
      heightWeight: 1 - smoothstep(0, 1, t) * 0.38,
      targetY: py,
      signedLateral: lateral,
      hardClearance: t <= 0.5,
      ...(tileOverride ? { tileOverride } : {}),
    };
  }
  const embStart = section.curbWidth > 0 ? curbEnd : vergeEnd;
  const totalW = vergeEnd + section.embankmentWidth;
  if (dist > totalW) return null;
  const t = clamp01((dist - embStart) / Math.max(1e-4, totalW - embStart));
  return {
    mask: 0.28 * (1 - t),
    surface: section.vergeSurfaceIndex,
    heightWeight: 0.62 * (1 - smoothstep(0, 1, t)),
    targetY: py,
    signedLateral: lateral,
    hardClearance: false,
  };
};

/** Computes directed centerline frames, arc lengths, levels, and step/landing flags. */
export const buildCorridorSamples = (
  points: readonly (readonly [number, number, number])[],
  opts: {
    readonly level?: number;
    readonly isBridgeAt?: (x: number, z: number) => boolean;
    readonly maxRiserM?: number;
    readonly stairsPerLanding?: number;
  } = {},
): readonly CorridorSample[] => {
  if (points.length === 0) return [];
  const baseLevel = opts.level ?? 0;
  const maxRiser = opts.maxRiserM ?? CORRIDOR_FEASIBILITY_BOUNDS.maxStairRiserM;
  const landingEvery = opts.stairsPerLanding ?? CORRIDOR_FEASIBILITY_BOUNDS.maxStairsPerLanding;
  const out: CorridorSample[] = [];
  let arcLength = 0;
  let riserRun = 0;

  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    const prev = i > 0 ? points[i - 1]! : p;
    const next = i + 1 < points.length ? points[i + 1]! : p;
    if (i > 0) arcLength += Math.hypot(p[0] - prev[0], p[2] - prev[2]);
    const tx = next[0] - prev[0];
    const tz = next[2] - prev[2];
    const tLen = Math.hypot(tx, tz) || 1;
    const tangent: readonly [number, number] = [tx / tLen, tz / tLen];
    const right: readonly [number, number] = [-tangent[1], tangent[0]];
    const dy = i > 0 ? Math.abs(p[1] - prev[1]) : 0;
    const isBridge = opts.isBridgeAt ? opts.isBridgeAt(p[0], p[2]) : false;
    const isStep = !isBridge && dy >= 0.45 && dy <= maxRiser + 1e-4;
    if (isStep) riserRun += 1;
    else riserRun = 0;
    const isLanding = isStep && riserRun >= landingEvery;
    if (isLanding) riserRun = 0;
    out.push({
      x: p[0],
      y: p[1],
      z: p[2],
      arcLength,
      tangent,
      right,
      level: baseLevel,
      finishedGrade: p[1],
      isStep,
      isLanding,
      isBridge,
      hardClearance: true,
    });
  }
  return out;
};

/**
 * Domain-neutral `contour_bias` `[0, 1]` edge-cost term trading path length against elevation
 * change. Never relaxes hard slope, water, or clearance constraints.
 */
export const contourBiasMultiplier = (
  contourBias: number,
  absDeltaH: number,
  distM: number,
): number => {
  const bias = clamp01(contourBias);
  if (bias <= 0 || distM <= 1e-6) return 1;
  const localSlope = absDeltaH / distM;
  return 1 + bias * (localSlope * 8 + absDeltaH * 0.45);
};

interface GradeFeasibilityInput {
  readonly corridorId: string;
  readonly gradeMode: WorldGradeMode;
  readonly samples: readonly CorridorSample[];
  readonly rawElevationAt: (x: number, z: number) => number;
  readonly maxSlope: number;
  readonly retainingThreshold?: number;
  readonly bridgeSpanM?: number;
  readonly bridgeHeadroomM?: number;
  readonly isOverWater?: (x: number, z: number) => boolean;
}

const checkStairsFeasibility = (input: GradeFeasibilityInput): void => {
  let run = 0;
  for (let i = 1; i < input.samples.length; i += 1) {
    const a = input.samples[i - 1]!;
    const b = input.samples[i]!;
    const riser = Math.abs(b.finishedGrade - a.finishedGrade);
    if (riser > CORRIDOR_FEASIBILITY_BOUNDS.maxStairRiserM + 1e-4) {
      throw new CorridorFeasibilityError(
        input.corridorId,
        'corridor.stairs.riser',
        `stair riser ${riser.toFixed(2)}m exceeds max ${CORRIDOR_FEASIBILITY_BOUNDS.maxStairRiserM}m`,
      );
    }
    if (riser >= 0.45) {
      if (b.isLanding) run = 0;
      else run += 1;
      if (run > CORRIDOR_FEASIBILITY_BOUNDS.maxStairsPerLanding) {
        throw new CorridorFeasibilityError(
          input.corridorId,
          'corridor.stairs.landing',
          `stair run exceeds ${CORRIDOR_FEASIBILITY_BOUNDS.maxStairsPerLanding} risers without landing`,
        );
      }
    } else {
      run = 0;
    }
  }
};

const checkBridgeFeasibility = (input: GradeFeasibilityInput): void => {
  if (
    input.bridgeSpanM !== undefined &&
    input.bridgeSpanM > CORRIDOR_FEASIBILITY_BOUNDS.maxBridgeSpanM
  ) {
    throw new CorridorFeasibilityError(
      input.corridorId,
      'corridor.bridge.span',
      `bridge span ${input.bridgeSpanM}m exceeds max ${CORRIDOR_FEASIBILITY_BOUNDS.maxBridgeSpanM}m`,
    );
  }
  if (
    input.bridgeHeadroomM !== undefined &&
    input.bridgeHeadroomM < CORRIDOR_FEASIBILITY_BOUNDS.minBridgeHeadroomM
  ) {
    throw new CorridorFeasibilityError(
      input.corridorId,
      'corridor.bridge.headroom',
      `bridge headroom ${input.bridgeHeadroomM.toFixed(2)}m below min ${CORRIDOR_FEASIBILITY_BOUNDS.minBridgeHeadroomM}m`,
    );
  }
};

const checkCutFillFeasibility = (input: GradeFeasibilityInput): void => {
  const { gradeMode, samples, rawElevationAt, corridorId } = input;
  const maxCut =
    gradeMode === 'retaining'
      ? CORRIDOR_FEASIBILITY_BOUNDS.maxRetainingHeightM
      : CORRIDOR_FEASIBILITY_BOUNDS.maxCutDepthM;
  const maxFill =
    gradeMode === 'retaining'
      ? CORRIDOR_FEASIBILITY_BOUNDS.maxRetainingHeightM
      : CORRIDOR_FEASIBILITY_BOUNDS.maxFillHeightM;
  for (const s of samples) {
    if (s.isBridge) continue;
    const raw = rawElevationAt(s.x, s.z);
    const delta = s.finishedGrade - raw;
    if (gradeMode === 'cut' && delta < -maxCut - 1e-4) {
      throw new CorridorFeasibilityError(
        corridorId,
        'corridor.cut.depth',
        `cut depth ${(-delta).toFixed(2)}m exceeds max ${maxCut}m`,
      );
    }
    if (gradeMode === 'fill' && delta > maxFill + 1e-4) {
      throw new CorridorFeasibilityError(
        corridorId,
        'corridor.fill.height',
        `fill height ${delta.toFixed(2)}m exceeds max ${maxFill}m`,
      );
    }
    if (gradeMode === 'retaining' && Math.abs(delta) > maxCut + 1e-4) {
      throw new CorridorFeasibilityError(
        corridorId,
        'corridor.retaining.height',
        `retaining delta ${Math.abs(delta).toFixed(2)}m exceeds max ${maxCut}m`,
      );
    }
  }
};

/** Validates explicit grade_mode constraints without silent fallback or substitution. */
export const assertCorridorGradeFeasibility = (input: GradeFeasibilityInput): void => {
  if (input.gradeMode === 'stairs') {
    checkStairsFeasibility(input);
    return;
  }
  if (input.gradeMode === 'bridge') {
    checkBridgeFeasibility(input);
    return;
  }
  checkCutFillFeasibility(input);
};

/**
 * Verifies post-quantization traversable slope against the corridor's `max_slope` limit.
 * Bridge deck segments are excluded because decks are continuous structures above terrain.
 */
export const measurePostQuantizeSlope = (
  samples: readonly CorridorSample[],
  quantizedHeightAt: (x: number, z: number) => number,
): number => {
  let maxSlope = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a.isBridge || b.isBridge) continue;
    const ds = Math.hypot(b.x - a.x, b.z - a.z);
    if (ds <= 1e-4) continue;
    const ya = quantizedHeightAt(a.x, a.z);
    const yb = quantizedHeightAt(b.x, b.z);
    maxSlope = Math.max(maxSlope, Math.abs(yb - ya) / ds);
  }
  return maxSlope;
};
