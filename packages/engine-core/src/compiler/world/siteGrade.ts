import type { WorldCompiledRoad } from './contract';
import {
  applyCivilGrading,
  CIVIL_GRADE_DEFAULTS,
  type CivilGradeGrid,
  type CivilGradeOptions,
  type CivilGradeRequest,
  type CivilGradeResult,
} from './civilGrade';
import { distPointToSeg } from './footprint';
import type {
  WorldRoadSpec,
  WorldSettlementSpec,
  WorldSourceUnit,
} from '../../project/world/contract';
import { failWorld } from '../../project/world/parseSpec';

/**
 * Single consumption gate at plan finalization: rejects any explicitly authored pending
 * S1/S3/S4 option with its exact source span until its downstream solver consumes it.
 */
export const assertConsumedWorldOptions = (
  source: WorldSourceUnit,
  file: string,
  consumed: ReadonlySet<string> = new Set(),
): void => {
  for (const c of source.pendingConstraints ?? []) {
    if (consumed.has(`${c.track}:${c.field}`) || consumed.has(c.field)) continue;
    failWorld(
      file,
      c.span,
      `option supported by current solver (${c.owner})`,
      `${c.field} (unconsumed ${c.track} constraint)`,
    );
  }
};

/** Builds a domain-neutral civil grading request for a settlement zone. */
const settlementGradeRequest = (
  spec: WorldSettlementSpec,
  coreRadius = spec.radius,
  priority = 10,
): CivilGradeRequest => ({
  id: `settlement:${spec.name}`,
  priority,
  levelGroup: spec.flatten.elevation !== undefined ? `elev:${spec.flatten.elevation}` : undefined,
  ...(spec.flatten.elevation !== undefined ? { targetElevation: spec.flatten.elevation } : {}),
  noiseDamp: spec.flatten.noiseDamp,
  smoothRadius: spec.flatten.smoothRadius,
  falloffRadius: spec.flatten.falloffRadius,
  retainingThreshold: spec.flatten.retainingThreshold,
  edgeBlend: spec.flatten.edgeBlend,
  bounds: {
    minX: spec.at[0] - coreRadius,
    maxX: spec.at[0] + coreRadius,
    minZ: spec.at[1] - coreRadius,
    maxZ: spec.at[1] + coreRadius,
  },
  signedDistance: (wx, wz) => Math.hypot(wx - spec.at[0], wz - spec.at[1]) - coreRadius,
});

const roadBounds = (points: readonly (readonly [number, number, number])[], halfW: number) => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, , z] of points) {
    minX = Math.min(minX, x - halfW);
    maxX = Math.max(maxX, x + halfW);
    minZ = Math.min(minZ, z - halfW);
    maxZ = Math.max(maxZ, z + halfW);
  }
  return { minX, maxX, minZ, maxZ };
};

/** Builds a domain-neutral civil grading request for a compiled corridor polyline. */
const corridorGradeRequest = (
  spec: Pick<
    WorldRoadSpec,
    | 'name'
    | 'width'
    | 'noiseDamp'
    | 'smoothRadius'
    | 'falloffRadius'
    | 'retainingThreshold'
    | 'edgeBlend'
  >,
  points: readonly (readonly [number, number, number])[],
  priority = 20,
): CivilGradeRequest | null => {
  const noiseDamp = spec.noiseDamp ?? 0;
  if (noiseDamp <= 0 || points.length < 2) return null;
  const halfW = spec.width * 0.5;
  return {
    id: `corridor:${spec.name}`,
    priority,
    noiseDamp,
    smoothRadius: spec.smoothRadius ?? CIVIL_GRADE_DEFAULTS.smoothRadius,
    falloffRadius: spec.falloffRadius ?? CIVIL_GRADE_DEFAULTS.falloffRadius,
    retainingThreshold: spec.retainingThreshold ?? CIVIL_GRADE_DEFAULTS.retainingThreshold,
    edgeBlend: spec.edgeBlend ?? CIVIL_GRADE_DEFAULTS.edgeBlend,
    bounds: roadBounds(points, halfW),
    signedDistance: (wx, wz) => {
      let best = Infinity;
      for (let i = 1; i < points.length; i += 1) {
        const a = points[i - 1]!;
        const b = points[i]!;
        const d = distPointToSeg(wx, wz, a[0], a[2], b[0], b[2]);
        if (d < best) best = d;
      }
      return best - halfW;
    },
  };
};

/** Runs the shared Low-Pass Civil Grading operator over authorized zones and corridors once. */
export const applySiteGrading = (
  preGrade: Float32Array,
  grid: CivilGradeGrid,
  settlements: readonly WorldSettlementSpec[],
  corridors: readonly { readonly spec: WorldRoadSpec; readonly road: WorldCompiledRoad }[],
  options: CivilGradeOptions = {},
): CivilGradeResult => {
  const requests: CivilGradeRequest[] = [];
  for (const spec of settlements) {
    if (spec.flatten.noiseDamp > 0 || spec.flatten.elevation !== undefined) {
      requests.push(settlementGradeRequest(spec));
    }
  }
  for (const { spec, road } of corridors) {
    const req = corridorGradeRequest(spec, road.points);
    if (req) requests.push(req);
  }
  return applyCivilGrading(preGrade, grid, requests, options);
};
