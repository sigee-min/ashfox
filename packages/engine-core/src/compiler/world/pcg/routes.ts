import { clamp01, compareText, smoothstep01 } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import type { Vec2, Vec3 } from '../../../model/identity';
import type { PcgFieldTileCoord } from './graph';

export interface PcgSourceSpan {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export class PcgConstraintError extends Error {
  readonly code: string;
  readonly source: PcgSourceSpan;
  readonly subjectId: string;

  constructor(code: string, subjectId: string, source: PcgSourceSpan, detail: string) {
    super(`${source.file}:${source.line}:${source.column} [${code}] ${subjectId}: ${detail}`);
    this.name = 'PcgConstraintError';
    this.code = code;
    this.source = source;
    this.subjectId = subjectId;
  }
}

export interface TileAddress extends PcgFieldTileCoord {
  readonly tileSize: number;
}

export interface Bounds2 {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface TerrainSample {
  readonly elevation: number;
  readonly waterLevel: number;
  readonly flowFlux: number;
  readonly moisture: number;
  readonly sun: number;
  readonly slopeX: number;
  readonly slopeZ: number;
  readonly soilDepth: number;
}

export interface TerrainField {
  readonly seed: number;
  readonly seaLevel: number;
  readonly sample: (wx: number, wz: number) => TerrainSample;
}

export interface RouteIntent {
  readonly id: string;
  readonly priority: number;
  readonly waypoints: readonly Vec2[];
  readonly width: number;
  readonly shoulder?: number;
  readonly maxGrade?: number;
  readonly maxCut?: number;
  readonly maxFill?: number;
  readonly bridgeClearance?: number;
  readonly ditchDepth?: number;
  readonly sampleStep?: number;
  readonly allowBridge?: boolean;
  readonly source: PcgSourceSpan;
}

export interface RouteStation {
  readonly s: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly terrainY: number;
  readonly waterLevel: number;
  readonly tx: number;
  readonly tz: number;
  readonly grade: number;
  readonly cut: number;
  readonly fill: number;
  readonly drainageY: number;
  readonly drainageFlow: number;
  readonly isBridge: boolean;
  readonly ownerCell: readonly [number, number];
}

export interface BridgeSpan {
  readonly id: string;
  readonly routeId: string;
  readonly startS: number;
  readonly endS: number;
  readonly start: Vec3;
  readonly end: Vec3;
  readonly mid: Vec3;
  readonly width: number;
  readonly clearance: number;
  readonly waterLevel: number;
  readonly ownerCell: readonly [number, number];
  readonly priority: number;
  readonly source: PcgSourceSpan;
}

export interface CompiledCorridor {
  readonly id: string;
  readonly priority: number;
  readonly width: number;
  readonly shoulder: number;
  readonly length: number;
  readonly bounds: Bounds2;
  readonly isMacro: boolean;
  readonly stations: readonly RouteStation[];
  readonly bridges: readonly BridgeSpan[];
  readonly totalCut: number;
  readonly totalFill: number;
  readonly totalCost: number;
  readonly drainageOutlets: readonly Vec3[];
  readonly source: PcgSourceSpan;
}

export interface GradedSample extends TerrainSample {
  readonly rawElevation: number;
  readonly roadInfluence: number;
  readonly roadY: number;
  readonly drainageY: number;
  readonly vergeDist: number;
  readonly corridorId: string | null;
  readonly onBridge: boolean;
  readonly cut: number;
  readonly fill: number;
}

export interface StationQuery {
  readonly corridorId: string;
  readonly station: RouteStation;
  readonly dist: number;
}

export interface RouteField {
  readonly base: TerrainField;
  readonly tileSize: number;
  readonly corridors: readonly CompiledCorridor[];
  readonly macroCorridors: readonly CompiledCorridor[];
  readonly bridges: readonly BridgeSpan[];
  readonly sample: (wx: number, wz: number) => GradedSample;
  readonly nearestStation: (wx: number, wz: number, maxDist: number) => StationQuery | null;
  readonly vergeDistance: (wx: number, wz: number, maxDist: number) => number;
}

export interface RouteSolveOptions {
  readonly tileSize: number;
  readonly dryMargin?: number;
  readonly bridgePenalty?: number;
}

const DEFAULT_DRY_MARGIN_M = 0.5;
const DEFAULT_BRIDGE_PENALTY = 8;
const WATER_DEPTH_EPS = 0.05;
const DIST_EPS = 1e-6;
const isPos = (v: number): boolean => Number.isFinite(v) && v > 0;
const isNonNeg = (v: number): boolean => Number.isFinite(v) && v >= 0;

/** Half-open floor-negative cell owner for world `(wx, wz)`. */
export const ownerCell = (wx: number, wz: number, tileSize: number): readonly [number, number] => [
  Math.floor(wx / tileSize) || 0,
  Math.floor(wz / tileSize) || 0,
];

/** True when `(wx, wz)` lies inside the half-open tile `[min, max)`. */
export const tileContains = (tile: TileAddress, wx: number, wz: number): boolean => {
  const [cx, cz] = ownerCell(wx, wz, tile.tileSize);
  return cx === tile.tx && cz === tile.tz;
};

export const hashCoord = (seed: number, layer: number, ix: number, iz: number): number =>
  hash2d(ix, iz, (seed ^ Math.imul(layer | 0, 0x9e3779b1)) | 0);

export const comparePriorityId = (
  a: { readonly priority: number; readonly id: string },
  b: { readonly priority: number; readonly id: string },
): number => b.priority - a.priority || compareText(a.id, b.id);

export const quinticTaper = (u: number): number => {
  const t = clamp01(u);
  return 1 - t * t * t * (t * (t * 6 - 15) + 10);
};

export const isBetterInfluence = (
  inf: number,
  prio: number,
  id: string,
  bestInf: number,
  bestPrio: number,
  bestId: string | null,
): boolean =>
  inf > bestInf + DIST_EPS ||
  (Math.abs(inf - bestInf) <= DIST_EPS &&
    (prio > bestPrio || (prio === bestPrio && compareText(id, bestId ?? '') < 0)));

const boundsContains = (b: Bounds2, wx: number, wz: number, pad = 0): boolean =>
  wx >= b.minX - pad && wx <= b.maxX + pad && wz >= b.minZ - pad && wz <= b.maxZ + pad;

const cm1 = (
  a: number,
  b: number,
  c: number,
  d: number,
  t: number,
  t2: number,
  t3: number,
): number =>
  0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);

const catmullRom = (p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: number): Vec2 => {
  const t2 = t * t;
  const t3 = t2 * t;
  return [cm1(p0[0], p1[0], p2[0], p3[0], t, t2, t3), cm1(p0[1], p1[1], p2[1], p3[1], t, t2, t3)];
};

const ROUTE_DEFAULTS = {
  shoulder: 3,
  maxGrade: 0.25,
  maxCut: 6,
  maxFill: 6,
  bridgeClearance: 2,
  ditchDepth: 0.3,
  sampleStep: 2,
  allowBridge: true,
} as const;

type ResolvedRouteIntent = Required<RouteIntent>;

const resolveRouteIntent = (intent: RouteIntent): ResolvedRouteIntent => ({
  ...ROUTE_DEFAULTS,
  ...intent,
});

const validateRouteIntent = (intent: ResolvedRouteIntent, tileSize: number): void => {
  const fail = (code: string, msg: string): never => {
    throw new PcgConstraintError(code, intent.id, intent.source, msg);
  };
  if (intent.waypoints.length < 2) fail('invalid_route', 'requires at least 2 waypoints');
  if (!isPos(intent.width) || !isPos(intent.sampleStep)) {
    fail('invalid_route', 'width and sampleStep must be finite positive metres');
  }
  if (!isNonNeg(intent.shoulder) || !isNonNeg(intent.maxGrade)) {
    fail('invalid_route', 'shoulder and maxGrade must be finite non-negative');
  }
  if (intent.shoulder > tileSize) {
    fail('support_radius_exceeded', `shoulder ${intent.shoulder}m exceeds tileSize ${tileSize}m`);
  }
  if (intent.maxCut < 0 || intent.maxFill < 0) {
    fail('invalid_route', 'maxCut and maxFill must be non-negative');
  }
};

const sampleSplineArcLength = (
  waypoints: readonly Vec2[],
  step: number,
): { readonly points: Vec2[]; readonly arc: number[] } => {
  const dense: Vec2[] = [];
  const cum: number[] = [0];
  const n = waypoints.length;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = waypoints[Math.max(0, i - 1)]!;
    const p1 = waypoints[i]!;
    const p2 = waypoints[i + 1]!;
    const p3 = waypoints[Math.min(n - 1, i + 2)]!;
    const segLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const sub = Math.max(4, Math.ceil((segLen / step) * 4));
    for (let k = i === 0 ? 0 : 1; k <= sub; k += 1) {
      const pt = catmullRom(p0, p1, p2, p3, k / sub);
      if (dense.length > 0) {
        const prev = dense[dense.length - 1]!;
        cum.push(cum[cum.length - 1]! + Math.hypot(pt[0] - prev[0], pt[1] - prev[1]));
      }
      dense.push(pt);
    }
  }
  const total = cum[cum.length - 1]!;
  const count = Math.max(2, Math.ceil(total / step) + 1);
  const points: Vec2[] = [];
  const arc: number[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const targetS = (total * i) / (count - 1);
    while (cursor < cum.length - 2 && cum[cursor + 1]! < targetS) cursor += 1;
    const s0 = cum[cursor]!;
    const s1 = cum[cursor + 1]!;
    const u = s1 > s0 ? (targetS - s0) / (s1 - s0) : 0;
    const a = dense[cursor]!;
    const b = dense[cursor + 1]!;
    points.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]);
    arc.push(targetS);
  }
  return { points, arc };
};

const clampEnvelope = (
  arc: readonly number[],
  out: Float64Array,
  maxGrade: number,
  up: boolean,
): void => {
  const n = arc.length;
  const sign = up ? -1 : 1;
  const pick = up ? Math.max : Math.min;
  for (let i = 1; i < n; i += 1) {
    out[i] = pick(out[i]!, out[i - 1]! + sign * maxGrade * (arc[i]! - arc[i - 1]!));
  }
  for (let i = n - 2; i >= 0; i -= 1) {
    out[i] = pick(out[i]!, out[i + 1]! + sign * maxGrade * (arc[i + 1]! - arc[i]!));
  }
};

const solveGradeEnvelope = (
  arc: readonly number[],
  lower: readonly number[],
  target: readonly number[],
  maxGrade: number,
): Float64Array => {
  const env = Float64Array.from(lower);
  clampEnvelope(arc, env, maxGrade, true);
  const graded = new Float64Array(arc.length);
  for (let i = 0; i < arc.length; i += 1) graded[i] = Math.max(env[i]!, target[i]!);
  clampEnvelope(arc, graded, maxGrade, false);
  return graded;
};

const buildCorridorStations = (
  intent: ResolvedRouteIntent,
  points: readonly Vec2[],
  arc: readonly number[],
  samples: readonly TerrainSample[],
  isWet: readonly boolean[],
  graded: Float64Array,
  tileSize: number,
): {
  readonly stations: RouteStation[];
  readonly bounds: Bounds2;
  readonly totalCut: number;
  readonly totalFill: number;
  readonly drainageOutlets: Vec3[];
} => {
  const n = points.length;
  const effW = intent.width + intent.shoulder;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let totalCut = 0;
  let totalFill = 0;
  const stations: RouteStation[] = [];
  for (let i = 0; i < n; i += 1) {
    const [x, z] = points[i]!;
    const pPrev = points[Math.max(0, i - 1)]!;
    const pNext = points[Math.min(n - 1, i + 1)]!;
    const len = Math.hypot(pNext[0] - pPrev[0], pNext[1] - pPrev[1]) || 1;
    const raw = samples[i]!;
    const y = graded[i]!;
    const cut = Math.max(0, raw.elevation - y);
    const fill = Math.max(0, y - raw.elevation);
    if (!isWet[i] && cut > intent.maxCut + 1e-4) {
      throw new PcgConstraintError(
        'route_cut_exceeded',
        intent.id,
        intent.source,
        `cut ${cut.toFixed(2)}m exceeds maxCut ${intent.maxCut}m`,
      );
    }
    if (!isWet[i] && fill > intent.maxFill + 1e-4) {
      throw new PcgConstraintError(
        'route_fill_exceeded',
        intent.id,
        intent.source,
        `fill ${fill.toFixed(2)}m exceeds maxFill ${intent.maxFill}m`,
      );
    }
    const ds = i > 0 ? arc[i]! - arc[i - 1]! : 0;
    const grade = ds > 1e-6 ? (y - graded[i - 1]!) / ds : 0;
    if (i > 0) {
      totalCut += (cut + stations[i - 1]!.cut) * 0.5 * effW * ds;
      totalFill += (fill + stations[i - 1]!.fill) * 0.5 * effW * ds;
    }
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
    stations.push({
      s: arc[i]!,
      x,
      y,
      z,
      terrainY: raw.elevation,
      waterLevel: raw.waterLevel,
      tx: (pNext[0] - pPrev[0]) / len,
      tz: (pNext[1] - pPrev[1]) / len,
      grade,
      cut,
      fill,
      drainageY: isWet[i] ? raw.waterLevel : Math.min(raw.elevation, y - intent.ditchDepth),
      drainageFlow: raw.flowFlux + Math.abs(grade) * 0.25,
      isBridge: isWet[i]!,
      ownerCell: ownerCell(x, z, tileSize),
    });
  }
  const drainageOutlets: Vec3[] = [];
  for (let i = 1; i < n - 1; i += 1) {
    const cur = stations[i]!.drainageY;
    if (cur <= stations[i - 1]!.drainageY && cur <= stations[i + 1]!.drainageY) {
      drainageOutlets.push([stations[i]!.x, cur, stations[i]!.z]);
    }
  }
  return { stations, bounds: { minX, maxX, minZ, maxZ }, totalCut, totalFill, drainageOutlets };
};

const extractBridges = (
  intent: ResolvedRouteIntent,
  stations: readonly RouteStation[],
  tileSize: number,
): BridgeSpan[] => {
  const bridges: BridgeSpan[] = [];
  let startIdx = -1;
  for (let i = 0; i <= stations.length; i += 1) {
    const isB = i < stations.length && stations[i]!.isBridge;
    if (isB && startIdx < 0) startIdx = i;
    if (!isB && startIdx >= 0) {
      const a = stations[startIdx]!;
      const b = stations[i - 1]!;
      const midIdx = (startIdx + i - 1) >> 1;
      const midSt = stations[midIdx]!;
      let maxWater = -Infinity;
      for (let k = startIdx; k < i; k += 1) {
        if (stations[k]!.waterLevel > maxWater) maxWater = stations[k]!.waterLevel;
      }
      bridges.push({
        id: `${intent.id}:bridge:${bridges.length}`,
        routeId: intent.id,
        startS: a.s,
        endS: b.s,
        start: [a.x, a.y, a.z],
        end: [b.x, b.y, b.z],
        mid: [midSt.x, midSt.y, midSt.z],
        width: intent.width,
        clearance: intent.bridgeClearance,
        waterLevel: maxWater,
        ownerCell: ownerCell(midSt.x, midSt.z, tileSize),
        priority: intent.priority,
        source: intent.source,
      });
      startIdx = -1;
    }
  }
  return bridges;
};

const compileCorridor = (
  base: TerrainField,
  rawIntent: RouteIntent,
  tileSize: number,
  dryMargin: number,
  bridgePenalty: number,
): CompiledCorridor => {
  const intent = resolveRouteIntent(rawIntent);
  validateRouteIntent(intent, tileSize);
  const { points, arc } = sampleSplineArcLength(intent.waypoints, intent.sampleStep);
  const samples: TerrainSample[] = points.map(([x, z]) => base.sample(x, z));
  const isWet = samples.map((s) => s.waterLevel > s.elevation - WATER_DEPTH_EPS);
  if (!intent.allowBridge && isWet.some(Boolean)) {
    throw new PcgConstraintError(
      'route_water_blocked',
      intent.id,
      intent.source,
      'corridor crosses water with allowBridge=false',
    );
  }
  const lower = samples.map((s, i) =>
    isWet[i] ? s.waterLevel + intent.bridgeClearance : s.waterLevel + dryMargin,
  );
  const target = samples.map((s, i) => Math.max(lower[i]!, s.elevation));
  const graded = solveGradeEnvelope(arc, lower, target, intent.maxGrade);
  const built = buildCorridorStations(intent, points, arc, samples, isWet, graded, tileSize);
  const bridges = extractBridges(intent, built.stations, tileSize);
  const bridgeLen = bridges.reduce((acc, b) => acc + (b.endS - b.startS), 0);
  const length = arc[points.length - 1]!;
  return {
    id: intent.id,
    priority: intent.priority,
    width: intent.width,
    shoulder: intent.shoulder,
    length,
    bounds: built.bounds,
    isMacro: length > tileSize || intent.width + intent.shoulder > tileSize,
    stations: built.stations,
    bridges,
    totalCut: built.totalCut,
    totalFill: built.totalFill,
    totalCost: built.totalCut + built.totalFill + bridgeLen * bridgePenalty,
    drainageOutlets: built.drainageOutlets,
    source: intent.source,
  };
};

interface SegmentHit {
  readonly dist: number;
  readonly y: number;
  readonly drainageY: number;
  readonly isBridge: boolean;
  readonly cut: number;
  readonly fill: number;
}

const nearestOnCorridor = (corridor: CompiledCorridor, wx: number, wz: number): SegmentHit => {
  const sts = corridor.stations;
  let bestDist = Infinity;
  let bestT = 0;
  let bestI = 0;
  for (let i = 1; i < sts.length; i += 1) {
    const a = sts[i - 1]!;
    const b = sts[i]!;
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const len2 = vx * vx + vz * vz;
    const t = len2 > 1e-12 ? clamp01(((wx - a.x) * vx + (wz - a.z) * vz) / len2) : 0;
    const px = a.x + vx * t;
    const pz = a.z + vz * t;
    const d = Math.hypot(wx - px, wz - pz);
    if (d < bestDist - DIST_EPS) {
      bestDist = d;
      bestT = t;
      bestI = i - 1;
    }
  }
  const a = sts[bestI]!;
  const b = sts[bestI + 1] ?? a;
  return {
    dist: bestDist,
    y: a.y + (b.y - a.y) * bestT,
    drainageY: a.drainageY + (b.drainageY - a.drainageY) * bestT,
    isBridge: a.isBridge || b.isBridge,
    cut: a.cut + (b.cut - a.cut) * bestT,
    fill: a.fill + (b.fill - a.fill) * bestT,
  };
};

const sampleCorridorsAt = (
  base: TerrainField,
  corridors: readonly CompiledCorridor[],
  wx: number,
  wz: number,
): GradedSample => {
  const raw = base.sample(wx, wz);
  let bestInf = 0;
  let bestVerge = Infinity;
  let bestPrio = -Infinity;
  let bestId: string | null = null;
  let bestHit: SegmentHit | null = null;
  for (const c of corridors) {
    const halfW = c.width * 0.5;
    const reach = halfW + c.shoulder;
    if (!boundsContains(c.bounds, wx, wz, reach)) continue;
    const hit = nearestOnCorridor(c, wx, wz);
    const verge = Math.max(0, hit.dist - halfW);
    if (verge < bestVerge) bestVerge = verge;
    if (hit.dist > reach) continue;
    const inf = hit.dist <= halfW ? 1 : quinticTaper(c.shoulder > 0 ? verge / c.shoulder : 1);
    if (isBetterInfluence(inf, c.priority, c.id, bestInf, bestPrio, bestId)) {
      bestInf = inf;
      bestPrio = c.priority;
      bestId = c.id;
      bestHit = hit;
    }
  }
  if (!bestHit || bestInf <= 0) {
    return {
      ...raw,
      rawElevation: raw.elevation,
      roadInfluence: 0,
      roadY: raw.elevation,
      drainageY: raw.elevation,
      vergeDist: bestVerge,
      corridorId: null,
      onBridge: false,
      cut: 0,
      fill: 0,
    };
  }
  const roadY = bestHit.isBridge
    ? raw.elevation
    : raw.elevation + (bestHit.y - raw.elevation) * smoothstep01(bestInf);
  return {
    ...raw,
    elevation: roadY,
    rawElevation: raw.elevation,
    roadInfluence: bestInf,
    roadY,
    drainageY: bestHit.drainageY,
    vergeDist: bestVerge,
    corridorId: bestId,
    onBridge: bestHit.isBridge,
    cut: bestHit.cut * bestInf,
    fill: bestHit.fill * bestInf,
  };
};

const queryNearestStation = (
  corridors: readonly CompiledCorridor[],
  wx: number,
  wz: number,
  maxDist: number,
): StationQuery | null => {
  let best: StationQuery | null = null;
  for (const c of corridors) {
    if (!boundsContains(c.bounds, wx, wz, maxDist)) continue;
    for (const st of c.stations) {
      const d = Math.hypot(wx - st.x, wz - st.z);
      if (d > maxDist) continue;
      const better =
        !best ||
        d < best.dist - DIST_EPS ||
        (Math.abs(d - best.dist) <= DIST_EPS && compareText(c.id, best.corridorId) < 0);
      if (better) best = { corridorId: c.id, station: st, dist: d };
    }
  }
  return best;
};

/** Solves spline corridors, exact Lipschitz grade envelopes, drainage and bridges immutably. */
export const solveRouteField = (
  base: TerrainField,
  intents: readonly RouteIntent[],
  options: RouteSolveOptions,
): RouteField => {
  const { tileSize } = options;
  const dryMargin = options.dryMargin ?? DEFAULT_DRY_MARGIN_M;
  const bridgePenalty = options.bridgePenalty ?? DEFAULT_BRIDGE_PENALTY;
  const sorted = [...intents].sort(comparePriorityId);
  const seenIds = new Set<string>();
  const corridors: CompiledCorridor[] = [];
  for (const intent of sorted) {
    if (seenIds.has(intent.id)) {
      throw new PcgConstraintError('duplicate_id', intent.id, intent.source, 'duplicate route id');
    }
    seenIds.add(intent.id);
    corridors.push(compileCorridor(base, intent, tileSize, dryMargin, bridgePenalty));
  }
  return {
    base,
    tileSize,
    corridors,
    macroCorridors: corridors.filter((c) => c.isMacro),
    bridges: corridors.flatMap((c) => c.bridges).sort(comparePriorityId),
    sample: (wx, wz) => sampleCorridorsAt(base, corridors, wx, wz),
    nearestStation: (wx, wz, maxDist) => queryNearestStation(corridors, wx, wz, maxDist),
    vergeDistance: (wx, wz, maxDist) => {
      let best = maxDist;
      for (const c of corridors) {
        if (!boundsContains(c.bounds, wx, wz, maxDist + c.width * 0.5)) continue;
        const d = Math.max(0, nearestOnCorridor(c, wx, wz).dist - c.width * 0.5);
        if (d < best) best = d;
      }
      return best;
    },
  };
};
