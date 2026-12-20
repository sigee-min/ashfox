import {
  applyCivilGrading,
  CIVIL_GRADE_DEFAULTS,
  classifyGradeSupport,
  type CivilGradeGrid,
  type CivilGradeOptions,
  type CivilGradeParams,
  type CivilGradeRequest,
  type CivilGradeResult,
} from './civilGrade';
import { distPointToSeg } from './footprint';
import { isCorridorHardProtected } from './corridorClearance';

interface CorridorWinnerState {
  readonly roadDist: Float32Array;
  readonly roadSegIdx: Int32Array;
  readonly roadCoreY: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly lockedPads: Uint8Array;
  readonly heights: Float32Array;
}

const WINNER_TIE_EPS = 1e-6;
const LOCKED_SLOPE_CONFLICT_M = 0.6;

/**
 * Single deterministic winning-sample decision shared by direct corridors and generated lanes.
 *
 * Rules:
 * 1. Strictly nearer perpendicular distance wins (`dist < prevDist - eps`).
 * 2. Exact distance ties break deterministically on `segIdx < prevSeg` so visitation order
 *    `[A, B]` vs `[B, A]` always produces the identical winner.
 * 3. On a locked pad, recording a winning material sample records `roadDist`/`roadSegIdx`/
 *    `roadCoreY` WITHOUT unlocking terrain height grading, and rejects slope conflicts
 *    (`|heights[idx] - targetY| > 0.6m`).
 */
export const evaluateCorridorWinner = (
  state: CorridorWinnerState,
  idx: number,
  dist: number,
  segIdx: number,
  targetY: number,
  sampleMask: number,
): {
  readonly acceptMaterial: boolean;
  readonly acceptTerrain: boolean;
  readonly blockedPad: boolean;
} => {
  const prevDist = state.roadDist[idx]!;
  if (dist > prevDist + WINNER_TIE_EPS) {
    return { acceptMaterial: false, acceptTerrain: false, blockedPad: false };
  }
  if (Math.abs(dist - prevDist) <= WINNER_TIE_EPS && prevDist < Infinity) {
    if (segIdx >= state.roadSegIdx[idx]!) {
      return { acceptMaterial: false, acceptTerrain: false, blockedPad: false };
    }
  }
  const locked = state.lockedPads[idx] === 1;
  const blockedPad = locked && state.roadMask[idx]! >= 0.85;
  if (blockedPad && Math.abs(state.heights[idx]! - targetY) > LOCKED_SLOPE_CONFLICT_M) {
    return { acceptMaterial: false, acceptTerrain: false, blockedPad: true };
  }
  const acceptMaterial = sampleMask >= state.roadMask[idx]!;
  return {
    acceptMaterial,
    acceptTerrain: !blockedPad,
    blockedPad,
  };
};

interface CorridorCivilRequestInput extends Partial<CivilGradeParams> {
  readonly id: string;
  readonly width: number;
  readonly priority?: number;
  readonly points: readonly (readonly [number, number, number])[];
}

const polylineBounds = (points: readonly (readonly [number, number, number])[], halfW: number) => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, , z] of points) {
    if (x - halfW < minX) minX = x - halfW;
    if (x + halfW > maxX) maxX = x + halfW;
    if (z - halfW < minZ) minZ = z - halfW;
    if (z + halfW > maxZ) maxZ = z + halfW;
  }
  return { minX, maxX, minZ, maxZ };
};

const buildCorridorCivilRequest = (input: CorridorCivilRequestInput): CivilGradeRequest | null => {
  const noiseDamp = input.noiseDamp ?? CIVIL_GRADE_DEFAULTS.noiseDamp;
  if (noiseDamp <= 0 || input.points.length < 2) return null;
  const halfW = Math.max(0.5, input.width * 0.5);
  return {
    id: `corridor:${input.id}`,
    priority: input.priority ?? 20,
    noiseDamp,
    smoothRadius: input.smoothRadius ?? CIVIL_GRADE_DEFAULTS.smoothRadius,
    falloffRadius: input.falloffRadius ?? CIVIL_GRADE_DEFAULTS.falloffRadius,
    retainingThreshold: input.retainingThreshold ?? CIVIL_GRADE_DEFAULTS.retainingThreshold,
    edgeBlend: input.edgeBlend ?? CIVIL_GRADE_DEFAULTS.edgeBlend,
    bounds: polylineBounds(input.points, halfW),
    signedDistance: (wx, wz) => {
      let best = Infinity;
      for (let i = 1; i < input.points.length; i += 1) {
        const a = input.points[i - 1]!;
        const b = input.points[i]!;
        const d = distPointToSeg(wx, wz, a[0], a[2], b[0], b[2]);
        if (d < best) best = d;
      }
      return best - halfW;
    },
  };
};

/**
 * Applies S2's canonical `applyCivilGrading` operator directly to the corridor buffer with zero
 * duplicated filter logic. Strictly preserves hard cores, steps, bridge decks, locked pads,
 * water, and any caller-provided exclusions so shoulder smoothing cannot erase steps or cores.
 */
export const applyCorridorCivilGrading = (
  preGrade: Float32Array,
  grid: CivilGradeGrid,
  roadMask: Float32Array,
  corridors: readonly CorridorCivilRequestInput[],
  options: CivilGradeOptions = {},
): CivilGradeResult => {
  const requests: CivilGradeRequest[] = [];
  for (const c of corridors) {
    const req = buildCorridorCivilRequest(c);
    if (req) requests.push(req);
  }
  const baseExcluded = options.isExcluded;
  return applyCivilGrading(preGrade, grid, requests, {
    ...options,
    isExcluded: (idx) =>
      Boolean(baseExcluded?.(idx)) ||
      roadMask[idx]! >= 0.52 ||
      isCorridorHardProtected(roadMask, idx),
  });
};

export { classifyGradeSupport };
