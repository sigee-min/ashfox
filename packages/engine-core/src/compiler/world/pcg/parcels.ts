import { clamp01, compareText } from '@ashfox/internal-contracts';
import {
  distToPlacementBox,
  placementCorners,
  placementsOverlap,
  placementWorldPoint,
  type PlacementBox,
} from '../footprint';
import {
  comparePriorityId,
  ownerCell,
  PcgConstraintError,
  tileContains,
  type BridgeSpan,
  type GradedSample,
  type RouteField,
  type SourceSpan,
  type TileAddress,
  type Vec2,
  type Vec3,
} from './routes';

export type AccessMode = 'road' | 'water' | 'both' | 'any';
export type ElevationPolicy = 'dry' | 'shore' | 'water_surface';

export interface ParcelIntent {
  readonly id: string;
  readonly role: string;
  readonly priority: number;
  readonly position: Vec2;
  readonly footprint: readonly [number, number];
  readonly facingDeg: number;
  readonly setback?: number;
  readonly padFalloff?: number;
  readonly maxSlope?: number;
  readonly access: AccessMode;
  readonly maxRoadDist?: number;
  readonly maxWaterDist?: number;
  readonly minWaterDepth?: number;
  readonly dryMargin?: number;
  readonly elevationPolicy: ElevationPolicy;
  readonly entryLocal?: Vec2;
  readonly archetypeHint: string;
  readonly source: SourceSpan;
}

export interface ResolvedParcel {
  readonly id: string;
  readonly role: string;
  readonly priority: number;
  readonly position: Vec3;
  readonly footprint: readonly [number, number];
  readonly facingDeg: number;
  readonly setback: number;
  readonly padFalloff: number;
  readonly padElevation: number;
  readonly entryWorld: Vec3;
  readonly entryDryMargin: number;
  readonly roadDist: number;
  readonly roadStation: Vec3 | null;
  readonly waterDist: number;
  readonly waterDepth: number;
  readonly waterLevel: number;
  readonly slope: number;
  readonly isMacro: boolean;
  readonly ownerCell: readonly [number, number];
  readonly archetypeHint: string;
  readonly source: SourceSpan;
}

export interface ParcelSample extends GradedSample {
  readonly parcelInfluence: number;
  readonly parcelId: string | null;
  readonly parcelDist: number;
  readonly insideParcelClearance: boolean;
}

export interface ParcelField {
  readonly routes: RouteField;
  readonly tileSize: number;
  readonly parcels: readonly ResolvedParcel[];
  readonly macroParcels: readonly ResolvedParcel[];
  readonly sample: (wx: number, wz: number) => ParcelSample;
  readonly distanceToNearestParcel: (wx: number, wz: number, maxDist: number) => number;
}

const WATER_RINGS = 4;
const WATER_DIRS = 12;
const DIST_EPS = 1e-6;

const quinticTaper = (u: number): number => {
  const t = clamp01(u);
  return 1 - t * t * t * (t * (t * 6 - 15) + 10);
};

const PARCEL_DEFAULTS = {
  setback: 2,
  padFalloff: 3,
  maxSlope: 0.5,
  maxRoadDist: 20,
  maxWaterDist: 16,
  minWaterDepth: 0,
  dryMargin: 0.4,
} as const;

type ResolvedParcelIntent = Omit<ParcelIntent, 'entryLocal'> & {
  readonly setback: number;
  readonly padFalloff: number;
  readonly maxSlope: number;
  readonly maxRoadDist: number;
  readonly maxWaterDist: number;
  readonly minWaterDepth: number;
  readonly dryMargin: number;
  readonly entryLocal?: Vec2;
};

const resolveParcelIntent = (intent: ParcelIntent): ResolvedParcelIntent => ({
  ...PARCEL_DEFAULTS,
  ...intent,
});

const parcelHalfSpan = (
  p: Pick<ResolvedParcelIntent, 'footprint' | 'setback' | 'padFalloff'>,
): number => Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 + p.setback + p.padFalloff;

const validateParcelIntent = (intent: ResolvedParcelIntent, tileSize: number): void => {
  const fail = (code: string, msg: string): never => {
    throw new PcgConstraintError(code, intent.id, intent.source, msg);
  };
  const [w, d] = intent.footprint;
  if (!(w > 0) || !(d > 0) || !Number.isFinite(w) || !Number.isFinite(d)) {
    fail('invalid_parcel', 'footprint dimensions must be finite positive metres');
  }
  if (intent.setback < 0 || intent.padFalloff < 0 || intent.maxSlope < 0) {
    fail('invalid_parcel', 'setback, padFalloff and maxSlope must be non-negative');
  }
  if (intent.maxWaterDist > tileSize) {
    fail(
      'support_radius_exceeded',
      `maxWaterDist ${intent.maxWaterDist}m exceeds tileSize ${tileSize}m`,
    );
  }
  if (intent.maxRoadDist > tileSize) {
    fail(
      'support_radius_exceeded',
      `maxRoadDist ${intent.maxRoadDist}m exceeds tileSize ${tileSize}m`,
    );
  }
};

const findNearestWater = (routes: RouteField, wx: number, wz: number, maxDist: number): number => {
  const here = routes.sample(wx, wz);
  if (here.waterLevel > here.rawElevation) return 0;
  if (maxDist <= 0) return Infinity;
  let best = Infinity;
  for (let ring = 1; ring <= WATER_RINGS; ring += 1) {
    const r = (maxDist * ring) / WATER_RINGS;
    for (let k = 0; k < WATER_DIRS; k += 1) {
      const ang = (k / WATER_DIRS) * Math.PI * 2;
      const sx = wx + Math.cos(ang) * r;
      const sz = wz + Math.sin(ang) * r;
      const s = routes.sample(sx, sz);
      if (s.waterLevel > s.rawElevation && r < best) best = r;
    }
    if (best < Infinity) return best;
  }
  return best;
};

const sampleParcelBounds = (routes: RouteField, intent: ResolvedParcelIntent) => {
  const baseBox: PlacementBox = {
    position: [intent.position[0], 0, intent.position[1]],
    footprint: intent.footprint,
    facingDeg: intent.facingDeg,
  };
  const center = routes.sample(intent.position[0], intent.position[1]);
  const all = [center, ...placementCorners(baseBox).map(([cx, cz]) => routes.sample(cx, cz))];
  let maxGround = -Infinity;
  let maxWater = -Infinity;
  let maxSlope = 0;
  let touchesRoadCore = false;
  for (const s of all) {
    maxGround = Math.max(maxGround, s.roadY);
    maxWater = Math.max(maxWater, s.waterLevel);
    maxSlope = Math.max(maxSlope, Math.hypot(s.slopeX, s.slopeZ));
    if (s.roadInfluence >= 0.95) touchesRoadCore = true;
  }
  return { center, maxGround, maxWater, maxSlope, touchesRoadCore };
};

const resolvePadElevation = (
  intent: ResolvedParcelIntent,
  center: GradedSample,
  maxGround: number,
  maxWater: number,
  fail: (code: string, msg: string) => never,
): number => {
  const waterDepth = center.waterLevel - center.rawElevation;
  if (intent.elevationPolicy === 'water_surface') {
    if (waterDepth < intent.minWaterDepth) {
      fail(
        'insufficient_water_depth',
        `depth ${waterDepth.toFixed(2)}m < minWaterDepth ${intent.minWaterDepth}m`,
      );
    }
    return center.waterLevel;
  }
  if (intent.elevationPolicy === 'dry' && center.rawElevation < center.waterLevel) {
    fail('flooded_parcel', 'dry parcel center sits below waterLevel');
  }
  return Math.max(maxGround, maxWater + intent.dryMargin);
};

const assertNoParcelOverlap = (
  intent: ResolvedParcelIntent,
  position: Vec3,
  accepted: readonly ResolvedParcel[],
  fail: (code: string, msg: string) => never,
): void => {
  for (const prev of accepted) {
    const pad = Math.max(intent.setback, prev.setback);
    const expandedA: PlacementBox = {
      position,
      footprint: [intent.footprint[0] + pad * 2, intent.footprint[1] + pad * 2],
      facingDeg: intent.facingDeg,
    };
    if (placementsOverlap(expandedA, prev)) {
      fail('parcel_overlap', `footprint/setback overlaps higher-priority parcel ${prev.id}`);
    }
  }
};

const checkParcelPlacement = (
  routes: RouteField,
  intent: ResolvedParcelIntent,
  accepted: readonly ResolvedParcel[],
): ResolvedParcel => {
  const fail = (code: string, msg: string): never => {
    throw new PcgConstraintError(code, intent.id, intent.source, msg);
  };
  const b = sampleParcelBounds(routes, intent);
  if (b.touchesRoadCore && intent.elevationPolicy !== 'water_surface') {
    fail('road_clearance_violation', 'footprint intersects active road core');
  }
  if (b.maxSlope > intent.maxSlope) {
    fail('slope_exceeded', `slope ${b.maxSlope.toFixed(3)} exceeds maxSlope ${intent.maxSlope}`);
  }
  const padElevation = resolvePadElevation(intent, b.center, b.maxGround, b.maxWater, fail);
  const position: Vec3 = [intent.position[0], padElevation, intent.position[1]];
  const entryLocal: Vec2 = intent.entryLocal ?? [0, intent.footprint[1] * 0.5];
  const entryWorld = placementWorldPoint({ position, facingDeg: intent.facingDeg }, [
    entryLocal[0],
    0,
    entryLocal[1],
  ]);
  const entryDryMargin = entryWorld[1] - routes.sample(entryWorld[0], entryWorld[2]).waterLevel;
  if (intent.elevationPolicy !== 'water_surface' && entryDryMargin < intent.dryMargin - 1e-4) {
    fail(
      'flooded_door',
      `entry margin ${entryDryMargin.toFixed(2)}m below dryMargin ${intent.dryMargin}m`,
    );
  }
  assertNoParcelOverlap(intent, position, accepted, fail);
  const roadHit = routes.nearestStation(entryWorld[0], entryWorld[2], intent.maxRoadDist);
  if ((intent.access === 'road' || intent.access === 'both') && !roadHit) {
    fail('road_disconnected', `no road station within ${intent.maxRoadDist}m of entry`);
  }
  const waterDist = findNearestWater(
    routes,
    intent.position[0],
    intent.position[1],
    intent.maxWaterDist,
  );
  if ((intent.access === 'water' || intent.access === 'both') && !Number.isFinite(waterDist)) {
    fail('water_disconnected', `no water within ${intent.maxWaterDist}m`);
  }
  return {
    id: intent.id,
    role: intent.role,
    priority: intent.priority,
    position,
    footprint: intent.footprint,
    facingDeg: intent.facingDeg,
    setback: intent.setback,
    padFalloff: intent.padFalloff,
    padElevation,
    entryWorld,
    entryDryMargin,
    roadDist: roadHit ? roadHit.dist : Infinity,
    roadStation: roadHit ? [roadHit.station.x, roadHit.station.y, roadHit.station.z] : null,
    waterDist,
    waterDepth: b.center.waterLevel - b.center.rawElevation,
    waterLevel: b.center.waterLevel,
    slope: b.maxSlope,
    isMacro: parcelHalfSpan(intent) > routes.tileSize,
    ownerCell: ownerCell(intent.position[0], intent.position[1], routes.tileSize),
    archetypeHint: intent.archetypeHint,
    source: intent.source,
  };
};

const sampleParcelsAt = (
  routes: RouteField,
  parcels: readonly ResolvedParcel[],
  wx: number,
  wz: number,
): ParcelSample => {
  const graded = routes.sample(wx, wz);
  let bestInf = 0;
  let bestId: string | null = null;
  let bestPrio = -Infinity;
  let bestElev = graded.roadY;
  let bestDist = Infinity;
  let insideClearance = false;

  for (const p of parcels) {
    const d = distToPlacementBox(p, wx, wz);
    if (d < bestDist) bestDist = d;
    const clearR = p.setback;
    if (d <= clearR + DIST_EPS) insideClearance = true;
    const reach = clearR + p.padFalloff;
    if (d > reach) continue;
    const inf = d <= clearR ? 1 : quinticTaper(p.padFalloff > 0 ? (d - clearR) / p.padFalloff : 1);
    const better =
      inf > bestInf + DIST_EPS ||
      (Math.abs(inf - bestInf) <= DIST_EPS &&
        (p.priority > bestPrio ||
          (p.priority === bestPrio && compareText(p.id, bestId ?? '') < 0)));
    if (better) {
      bestInf = inf;
      bestId = p.id;
      bestPrio = p.priority;
      bestElev = p.padElevation;
    }
  }
  if (!bestId || bestInf <= 0) {
    return {
      ...graded,
      parcelInfluence: 0,
      parcelId: null,
      parcelDist: bestDist,
      insideParcelClearance: insideClearance,
    };
  }
  const elevation = graded.roadY + (bestElev - graded.roadY) * bestInf;
  return {
    ...graded,
    elevation,
    parcelInfluence: bestInf,
    parcelId: bestId,
    parcelDist: bestDist,
    insideParcelClearance: insideClearance,
  };
};

/** Resolves landmark stamps, pads and setbacks from the graded route field by stable ID priority. */
export const solveParcelField = (
  routes: RouteField,
  intents: readonly ParcelIntent[],
): ParcelField => {
  const sorted = [...intents].sort(comparePriorityId);
  const seenIds = new Set<string>();
  const parcels: ResolvedParcel[] = [];
  for (const raw of sorted) {
    if (seenIds.has(raw.id)) {
      throw new PcgConstraintError('duplicate_id', raw.id, raw.source, 'duplicate parcel id');
    }
    seenIds.add(raw.id);
    const intent = resolveParcelIntent(raw);
    validateParcelIntent(intent, routes.tileSize);
    parcels.push(checkParcelPlacement(routes, intent, parcels));
  }
  const macroParcels = parcels.filter((p) => p.isMacro);
  const sample = (wx: number, wz: number): ParcelSample => sampleParcelsAt(routes, parcels, wx, wz);
  const distanceToNearestParcel = (wx: number, wz: number, maxDist: number): number => {
    let best = maxDist;
    for (const p of parcels) {
      const d = distToPlacementBox(p, wx, wz);
      if (d < best) best = d;
    }
    return best;
  };
  return {
    routes,
    tileSize: routes.tileSize,
    parcels,
    macroParcels,
    sample,
    distanceToNearestParcel,
  };
};

/** Selects parcels and bridges owned strictly by the given half-open tile. */
export const tileOwnedPlacements = (
  tile: TileAddress,
  parcels: readonly ResolvedParcel[],
  bridges: readonly BridgeSpan[],
): { readonly parcels: readonly ResolvedParcel[]; readonly bridges: readonly BridgeSpan[] } => ({
  parcels: parcels.filter((p) => tileContains(tile, p.position[0], p.position[2])),
  bridges: bridges.filter((b) => tileContains(tile, b.mid[0], b.mid[2])),
});
