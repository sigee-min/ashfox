import { hash2d } from '../../../math/noise';
import type {
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldVillagePlan,
} from '../../../project/world/contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../../project/world/validate';
import type { SettlementTheme } from '../contract';
import { distToPlacementBox, isPointInPlacement, placementCorners } from '../footprint';
import { surfaceIndexOf } from '../roadCore';
import { indexNearestPoint2d } from '../terrain';
import { nearbyStreetPlacements } from './clearance';
import type { VillageTerrainEnv, Xz } from './contract';
import {
  type BuildingMask,
  clampAboveNeighborWater,
  detectWaterShoreEdges,
  type GateAnchor,
  gridCellIndex,
  type IncomingRoadRef,
  isExpandedVillage,
  isPointDryAndInBounds,
  isRiverChannelCell,
  isWetCell,
  makeStreetEdge,
  type PlannedPlacementEntry,
  type PlannedVillage,
  planningContext,
  rasterizePavingSegment,
  RIVER_BANK_BUFFER_M,
  sampleBaseHeight,
  snapCardinalDeg,
  snapCardinalDir,
  type StreetEdge,
  type StreetGraphPlan,
  type StreetNode,
  type StreetProbe,
  urbanRadius,
} from './contract';

const RING_NUDGES = [0, 0.15, -0.15, 0.3, -0.3, 0.45, -0.45, 0.6, -0.6] as const;

/** Visit radii in caller order and try each slot's center before alternating sides. */
export const plazaRing = <T>(
  plan: Pick<PlannedVillage, 'mainAxisDeg' | 'plazaCenter'>,
  slot: number,
  slots: number,
  radii: readonly number[],
  project: (at: Xz) => T,
): readonly T[] => {
  const base = (plan.mainAxisDeg * Math.PI) / 180 + Math.PI / 4;
  const angle = base + (slot / slots) * Math.PI * 2;
  const [x, z] = plan.plazaCenter;
  const candidates: T[] = [];
  for (const radius of radii) {
    for (const nudge of RING_NUDGES) {
      const a = angle + nudge;
      candidates.push(project([x + Math.sin(a) * radius, z + Math.cos(a) * radius]));
    }
  }
  return candidates;
};
export const quinticFade = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const u = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return u * u * u * (u * (u * 6 - 15) + 10);
};

/** The ground a settlement levels around its plaza, from planning through terracing. */
export interface PlazaGradeArea {
  /** A `hillside` village keeps its slope and levels little more than the plaza. */
  readonly plan: WorldVillagePlan;
  readonly radius: number;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly explicitElevation?: number;
  readonly blendWidth: number;
  readonly gradeWidth: number;
}

/** How strongly the plaza's level holds at a point: 1 across the core, fading to open ground. */
export const plazaGradeWeight = (area: PlazaGradeArea, [x, z]: Xz): number => {
  const dist = Math.hypot(x - area.plazaCenter[0], z - area.plazaCenter[1]);
  const pioneer =
    area.explicitElevation !== undefined || (area.radius >= 28 && area.plan !== 'hillside');
  const core = pioneer ? Math.max(4.0, area.radius * 0.78) : Math.max(3.0, area.plazaRadius * 0.65);
  const outer = pioneer
    ? area.radius + Math.max(4, area.gradeWidth)
    : core + area.blendWidth * 0.75;
  if (dist >= outer) return 0;
  return dist <= core ? 1 : quinticFade(outer, core, dist);
};

/** One point of a street's centre line at the level the street climbs to there. */
export interface StreetLevel {
  readonly at: Xz;
  readonly y: number;
  readonly halfWidth: number;
}

/** Levels along a street's own path, climbing evenly from one junction to the next. */
export const streetLevels = (
  edge: StreetEdge,
  nodes: ReadonlyMap<string, Pick<StreetNode, 'elevation'>>,
): readonly StreetLevel[] => {
  const [a, b] = [nodes.get(edge.fromId), nodes.get(edge.toId)];
  if (!a || !b) return [];
  const { points } = edge;
  const last = Math.max(1, points.length - 1);
  return points.map((at, i) => ({
    at,
    y: a.elevation + (b.elevation - a.elevation) * (i / last),
    halfWidth: edge.width * 0.5,
  }));
};

type GradeGraph = Pick<StreetGraphPlan, 'nodes' | 'edges'>;

const indexStreetGrades = (graph: GradeGraph, center: Xz, elevation: number): StreetProbe => {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  // Input order breaks distance ties, with the plaza winning before any street.
  const samples = [{ pos: center, value: elevation }];
  for (const edge of graph.edges) {
    for (const { at, y } of streetLevels(edge, nodes)) samples.push({ pos: at, value: y });
  }
  const nearest = indexNearestPoint2d(samples);
  return (at) => {
    const hit = nearest(at)!;
    return { dist: hit.distance, elev: Math.round(hit.value) };
  };
};

/** Side streets only append nodes and edges during placement. Index each queried revision once. */
export const createStreetProbe = (
  graph: GradeGraph,
  center: Xz,
  elevation: number,
): StreetProbe => {
  let revision: { nodes: number; edges: number; probe: StreetProbe } | undefined;
  return (at) => {
    const nodes = graph.nodes.length;
    const edges = graph.edges.length;
    if (!revision || revision.nodes !== nodes || revision.edges !== edges) {
      revision = { nodes, edges, probe: indexStreetGrades(graph, center, elevation) };
    }
    return revision.probe(at);
  };
};
const isPlazaRiverSafe = (env: VillageTerrainEnv, wx: number, wz: number): boolean => {
  if (!isPointDryAndInBounds(env, wx, wz, 4)) return false;
  const step = Math.max(1, env.cellSize);
  for (let dz = -RIVER_BANK_BUFFER_M; dz <= RIVER_BANK_BUFFER_M; dz += step) {
    for (let dx = -RIVER_BANK_BUFFER_M; dx <= RIVER_BANK_BUFFER_M; dx += step) {
      if (Math.hypot(dx, dz) > RIVER_BANK_BUFFER_M) continue;
      if (!isInsideWorldSquare(wx + dx, wz + dz, env.size)) continue;
      if (isRiverChannelCell(env, gridCellIndex(env, wx + dx, wz + dz))) return false;
    }
  }
  return true;
};

/** Resolves a dry integer Z² plaza anchor at or immediately adjacent to the settlement spec. */
export const resolvePlazaCenter = (
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  file: string,
): Xz => {
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[1])];
  if (isPlazaRiverSafe(env, sx, sz)) return [sx, sz];
  for (let rad = 2; rad <= 28; rad += 2) {
    for (let a = 0; a < 12; a += 1) {
      const ang = (a / 12) * Math.PI * 2;
      const [cx, cz] = [Math.round(sx + Math.cos(ang) * rad), Math.round(sz + Math.sin(ang) * rad)];
      if (isPlazaRiverSafe(env, cx, cz)) return [cx, cz];
    }
  }
  if (isPointDryAndInBounds(env, sx, sz, 4)) return [sx, sz];
  return failWorldLayout(
    file,
    spec.buildings[0]?.span ?? {
      start: { offset: 0, line: 1, column: 1 },
      end: { offset: 0, line: 1, column: 1 },
    },
    `dry terrain site near settlement ${spec.name}`,
    `(${spec.at[0]}, ${spec.at[1]})`,
  );
};

/** Resolves an explicit or nearest landmark sightline target for avenue framing. */
const resolveVistaTarget = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  plazaCenter: Xz,
): Xz | undefined => {
  const vt = spec.village?.vistaTarget;
  if (vt) {
    if (vt.kind === 'point') return vt.at;
    const lm = source.landmarks.find((l) => l.name === vt.name);
    if (lm) return [lm.at[0], lm.at[2]];
    return planningContext(source).settlements.get(vt.name);
  }
  let best: Xz | undefined;
  let bestDist = Infinity;
  for (const lm of source.landmarks) {
    const d = Math.hypot(lm.at[0] - plazaCenter[0], lm.at[2] - plazaCenter[1]);
    if (d < bestDist && d > 12) {
      bestDist = d;
      best = [lm.at[0], lm.at[2]];
    }
  }
  return best;
};

/** Cardinal heading that runs level with the slope under a settlement; 0 on flat ground. */
const resolveContourAxisRad = (env: VillageTerrainEnv, center: Xz, radius: number): number => {
  const d = Math.max(10, radius * 0.5);
  const gx =
    sampleBaseHeight(env, center[0] + d, center[1]) -
    sampleBaseHeight(env, center[0] - d, center[1]);
  const gz =
    sampleBaseHeight(env, center[0], center[1] + d) -
    sampleBaseHeight(env, center[0], center[1] - d);
  if (Math.hypot(gx, gz) <= 0.4) return 0;
  return (snapCardinalDeg((Math.atan2(-gz, gx) * 180) / Math.PI) * Math.PI) / 180;
};

/** Computes the cardinal street axis heading (radians, exact multiple of pi/2). */
const resolveVistaAxisRad = (
  env: VillageTerrainEnv,
  center: Xz,
  incoming: readonly IncomingRoadRef[],
  vistaTarget: Xz | undefined,
): number => {
  const toward: Xz | undefined = vistaTarget
    ? [vistaTarget[0] - center[0], vistaTarget[1] - center[1]]
    : incoming[0]?.dir;
  if (!toward) return resolveContourAxisRad(env, center, 20);
  return (snapCardinalDeg((Math.atan2(toward[0], toward[1]) * 180) / Math.PI) * Math.PI) / 180;
};

/** Clamps a 2D world point inside terrain margins snapped strictly to integer Z² blocks. */
const clampPt = (env: VillageTerrainEnv, p: Xz, margin = 4): Xz => {
  const lim = Math.floor(env.size * 0.5 - margin);
  return [
    Math.round(Math.max(-lim, Math.min(lim, p[0]))),
    Math.round(Math.max(-lim, Math.min(lim, p[1]))),
  ];
};

/**
 * The farthest gate the plaza reaches on dry ground. Past a stream the world road takes over and
 * brings its own bridge; a street has none.
 */
const findDryGatePt = (env: VillageTerrainEnv, center: Xz, dir: Xz, urbanR: number): Xz | null => {
  const minR = Math.max(10, Math.round(urbanR * 0.45));
  let across: Xz | null = null;
  for (let r = Math.round(urbanR); r >= minR; r -= 2) {
    const pt = clampPt(env, [center[0] + dir[0] * r, center[1] + dir[1] * r], 6);
    if (!isPointDryAndInBounds(env, pt[0], pt[1], 3)) continue;
    if (isSegmentDry(env, center, pt)) return pt;
    across ??= pt;
  }
  return across;
};

const computeGateY = (env: VillageTerrainEnv, center: Xz, pos: Xz, baseElev?: number): number => {
  const gIdx = gridCellIndex(env, pos[0], pos[1]);
  const rawY = clampAboveNeighborWater(env, gIdx, sampleBaseHeight(env, pos[0], pos[1]));
  if (baseElev === undefined) return Math.round(clampAboveNeighborWater(env, gIdx, rawY));
  const dist = Math.max(1, Math.hypot(pos[0] - center[0], pos[1] - center[1]));
  const maxStep = Math.max(2, Math.round(dist * 0.14));
  const clamped = Math.max(baseElev - maxStep, Math.min(baseElev + maxStep, rawY));
  return Math.round(clampAboveNeighborWater(env, gIdx, clamped));
};

/** Builds cardinal orthogonal perimeter vertices and cardinal Z² gate anchors. */
const buildPerimeterAndGates = (
  center: Xz,
  urbanR: number,
  axisRad: number,
  incoming: readonly IncomingRoadRef[],
  env: VillageTerrainEnv,
  baseElev?: number,
): {
  readonly perimeter: readonly Xz[];
  readonly gates: readonly GateAnchor[];
} => {
  const r = Math.max(10, Math.round(urbanR));
  const perimeter: Xz[] = [
    clampPt(env, [center[0] - r, center[1] - r], 5),
    clampPt(env, [center[0] + r, center[1] - r], 5),
    clampPt(env, [center[0] + r, center[1] + r], 5),
    clampPt(env, [center[0] - r, center[1] + r], 5),
  ];
  const gates: GateAnchor[] = [];
  const usedDirs: Xz[] = [];
  const pushGate = (roadName: string, rawDir: Xz, roadWidth: number) => {
    const dir = snapCardinalDir(rawDir[0], rawDir[1]);
    if (usedDirs.some((d) => d[0] === dir[0] && d[1] === dir[1])) return;
    const pos = findDryGatePt(env, center, dir, r);
    if (!pos) return;
    usedDirs.push(dir);
    gates.push({
      id: `gate_${gates.length + 1}`,
      roadName,
      pos,
      y: computeGateY(env, center, pos, baseElev),
      dir,
      roadWidth: Math.round(roadWidth),
    });
  };
  for (const inc of incoming) pushGate(inc.roadName, inc.dir, inc.width);
  if (gates.length === 0) {
    const ax = snapCardinalDir(Math.sin(axisRad), Math.cos(axisRad));
    pushGate('main_north', ax, 4);
    pushGate('main_south', [-ax[0], -ax[1]], 4);
  }
  return { perimeter, gates };
};

export interface ExplicitBuildingDisc {
  readonly x: number;
  readonly z: number;
  readonly r: number;
}

/** Constructs a quantized-elevation street node. */
const makeNode = (
  id: string,
  pos: Xz,
  elevation: number,
  kind: Exclude<StreetNode['kind'], 'attachment'>,
): StreetNode => {
  const ipos: Xz = [Math.round(pos[0]), Math.round(pos[1])];
  return {
    id,
    pos: ipos,
    elevation: Math.round(elevation),
    kind,
  };
};
interface StreetBasis {
  readonly forward: Xz;
  readonly right: Xz;
}

/** The one cardinal forward/right frame every plan lays its streets in. */
const streetBasis = (axisRad: number): StreetBasis => ({
  forward: [Math.round(Math.sin(axisRad)), Math.round(Math.cos(axisRad))],
  right: [Math.round(Math.cos(axisRad)), Math.round(-Math.sin(axisRad))],
});

const alongBasis = (origin: Xz, dir: Xz, side: Xz, u: number, v: number): Xz => [
  origin[0] + dir[0] * u + side[0] * v,
  origin[1] + dir[1] * u + side[1] * v,
];

/** Clear ground a street keeps beside its centre line, so no voxel under it dips into a stream. */
const BANK_CLEAR_M = 1.5;

const BANK_PROBES: readonly Xz[] = [-1, 0, 1].flatMap((x) =>
  [-1, 0, 1].map((z): Xz => [x * BANK_CLEAR_M, z * BANK_CLEAR_M]),
);

const isStreetGround = (env: VillageTerrainEnv, x: number, z: number): boolean =>
  BANK_PROBES.every(
    ([ox, oz]) =>
      isPointDryAndInBounds(env, x + ox, z + oz, 1.5) &&
      env.riverMask[gridCellIndex(env, x + ox, z + oz)]! < 0.15,
  );

const isSegmentDry = (env: VillageTerrainEnv, a: Xz, b: Xz): boolean => {
  const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    if (!isStreetGround(env, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
};

const STATION_M = 4;

/** Lateral metres a street may move per station: a bend, never a corner. */
const MAX_SHIFT = 2;

/** Most a street may climb between stations; an open-ended one stops short of steeper ground. */
const MAX_STATION_RISE = 2;

const CLIMB_COST = 2.2;

const SHIFT_COST = 0.35;

const CURVE_COST = 0.12;

interface TraceInput {
  readonly env: VillageTerrainEnv;
  /** Level the settlement will grade a spot to. */
  readonly gradeAt: (at: Xz) => number;
  readonly from: Xz;
  /** Cardinal heading the street keeps while it bends. */
  readonly dir: Xz;
  readonly length: number;
  /** Signed lateral bow in metres; closes the sightline down the street. */
  readonly bow: number;
  /** Ground the street may not cross, such as building sites. */
  readonly isTaken: (p: Xz) => boolean;
  /** Returns to the heading line at the far end, for streets that must meet a gate. */
  readonly fixedEnd: boolean;
  /** Streets this one must keep clear of once it has left its junction. */
  readonly avoid?: readonly StreetEdge[];
  readonly avoidM?: number;
}

interface TraceCell {
  readonly cost: number;
  readonly prev: number;
}

const isBlocked = (t: TraceInput, p: Xz, along: number): boolean => {
  // A stream can be narrower than a station, so the ground since the last one counts too.
  const behind: Xz = [p[0] - t.dir[0] * STATION_M, p[1] - t.dir[1] * STATION_M];
  if (along > 0 && !isSegmentDry(t.env, behind, p)) return true;
  const atEnd = t.fixedEnd && t.length - along < STATION_M;
  if (along > 0 && !atEnd && t.isTaken(p)) return true;
  const gap = t.avoidM ?? 0;
  if (gap <= 0 || along < gap) return false;
  return (t.avoid ?? []).some((e) =>
    e.points.some((q) => Math.abs(q[0] - p[0]) < gap && Math.hypot(q[0] - p[0], q[1] - p[1]) < gap),
  );
};

const bestPrevious = (
  prev: readonly (TraceCell | null)[],
  heights: readonly number[],
  idx: number,
  h: number,
  maxRise: number,
): TraceCell | null => {
  let best: TraceCell | null = null;
  for (let d = -MAX_SHIFT; d <= MAX_SHIFT; d += 1) {
    const from = prev[idx + d];
    const rise = Math.abs(h - heights[idx + d]!);
    if (!from || rise > maxRise) continue;
    const cost = from.cost + rise * CLIMB_COST + d * d * SHIFT_COST;
    if (!best || cost < best.cost) best = { cost, prev: idx + d };
  }
  return best;
};

const pickTerminal = (row: readonly (TraceCell | null)[], forced: number | null): number => {
  if (forced !== null) return row[forced] ? forced : -1;
  let best = -1;
  row.forEach((c, i) => {
    if (c && (best < 0 || c.cost < row[best]!.cost)) best = i;
  });
  return best;
};

const walkBack = (
  rows: readonly (readonly (TraceCell | null)[])[],
  terminal: number,
  at: (s: number, i: number) => Xz,
): readonly Xz[] => {
  const out: Xz[] = [];
  let idx = terminal;
  for (let s = rows.length - 1; s >= 0; s -= 1) {
    out.push(at(s, idx));
    idx = rows[s]![idx]!.prev;
  }
  return out.reverse();
};

/**
 * Traces a gently bending street along the contour: a shortest path over lateral offsets that
 * trades climb against curvature. Returns `null` when the ground allows no street.
 */
const traceStreet = (t: TraceInput): readonly Xz[] | null => {
  const side: Xz = [t.dir[1], -t.dir[0]];
  const stations = Math.max(2, Math.round(t.length / STATION_M));
  const step = t.length / stations;
  const reach = Math.max(MAX_SHIFT, Math.ceil(Math.abs(t.bow)) + 4);
  const at = (s: number, i: number): Xz => alongBasis(t.from, t.dir, side, s * step, i - reach);
  const width = reach * 2 + 1;
  const rows: (TraceCell | null)[][] = [
    Array.from({ length: width }, (_, i) => (i === reach ? { cost: 0, prev: -1 } : null)),
  ];
  const [maxRise, swing] = t.fixedEnd ? [Infinity, Math.PI] : [MAX_STATION_RISE, Math.PI * 0.6];
  let heights = Array.from({ length: width }, (_, i) => t.gradeAt(at(0, i)));
  for (let s = 1; s <= stations; s += 1) {
    const target = reach + t.bow * Math.sin((s / stations) * swing);
    const next = Array.from({ length: width }, (_, i) => t.gradeAt(at(s, i)));
    const row = next.map((h, i) => {
      const from = bestPrevious(rows[s - 1]!, heights, i, h, maxRise);
      const open = from && !isBlocked(t, at(s, i), s * step);
      return open ? { ...from, cost: from.cost + (i - target) ** 2 * CURVE_COST } : null;
    });
    if (row.every((c) => c === null)) break;
    rows.push(row);
    heights = next;
  }
  if (t.fixedEnd && rows.length <= stations) return null;
  const terminal = pickTerminal(rows[rows.length - 1]!, t.fixedEnd ? reach : null);
  return terminal < 0 || rows.length < 3 ? null : walkBack(rows, terminal, at);
};
interface StreetPlanCtx {
  readonly env: VillageTerrainEnv;
  readonly center: Xz;
  readonly plazaRadius: number;
  readonly baseElev: number;
  readonly theme: SettlementTheme;
  readonly gradeAt: (at: Xz) => number;
  /** Reach of the built streets: the authored radius less a verge. */
  readonly reach: number;
  readonly basis: StreetBasis;
  readonly blockers: readonly ExplicitBuildingDisc[];
  /** Buildings already standing; side streets laid later bend around them. */
  readonly entries: readonly PlannedPlacementEntry[];
  readonly nodes: StreetNode[];
  readonly edges: StreetEdge[];
}

const AVENUE_W = 4.5;

/** Widest a medieval main street runs between its houses, whatever road it carries on from. */
const MAX_MAIN_STREET_W = 5;

const LANE_W = 3;

/** Two facing rows of houses with yards fit between streets this far apart. */
const STREET_SPACING_M = 24;

/** Lane half width plus a doorstep, so a lane can slip between two lots. */
const STREET_CLEAR_M = 2.8;

const isGroundTaken =
  (ctx: StreetPlanCtx, blockers: readonly ExplicitBuildingDisc[] = ctx.blockers) =>
  ([x, z]: Xz): boolean =>
    blockers.some((b) => Math.hypot(x - b.x, z - b.z) < b.r + 2) ||
    ctx.entries.some((e) => isPointInPlacement(e.placement, x, z, STREET_CLEAR_M));

const sameDir = (a: Xz, b: Xz): boolean => a[0] === b[0] && a[1] === b[1];

const flip = (d: Xz): Xz => [-d[0], -d[1]];

const avenue = (ctx: StreetPlanCtx): number => ctx.theme.avenue.code;

const laneSurface = (ctx: StreetPlanCtx): number => ctx.theme.road.code;

/** Seeded bow of a street leaving `at` toward `dir`: which way it bends and how far. */
const bowOf = (ctx: StreetPlanCtx, at: Xz, dir: Xz, length: number): number => {
  if (ctx.theme.features.straight_streets) return 0;
  const h = hash2d(at[0] + dir[0] * 7, at[1] + dir[1] * 7, 811, 'decimeter');
  const size = Math.min(6, length * (0.08 + h * 0.08));
  return hash2d(at[0] - dir[1] * 5, at[1] + dir[0] * 5, 977, 'decimeter') < 0.5 ? -size : size;
};

const JOIN_M = 2.5;

/** Level a new street meets at `at`: the street it branches from, else the settlement's grade. */
const junctionLevel = (ctx: StreetPlanCtx, at: Xz): number => {
  const nodes = new Map(ctx.nodes.map((n) => [n.id, n]));
  let [best, level] = [JOIN_M, ctx.gradeAt(at)];
  for (const s of ctx.edges.flatMap((e) => streetLevels(e, nodes))) {
    const d = Math.hypot(s.at[0] - at[0], s.at[1] - at[1]);
    if (d < best) [best, level] = [d, s.y];
  }
  return level;
};

const addJunction = (ctx: StreetPlanCtx, id: string, pos: Xz): StreetNode => {
  const node = makeNode(id, pos, junctionLevel(ctx, pos), 'junction');
  ctx.nodes.push(node);
  return node;
};

const pushStreet = (
  ctx: StreetPlanCtx,
  id: string,
  path: readonly Xz[],
  rank: StreetEdge['rank'],
  width: number,
  surface: number,
  start: StreetNode,
): void => {
  const end = addJunction(ctx, `${id}_end`, path[path.length - 1]!);
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, start.id, end.id, rank, width, path, surface, {
      startElev: start.elevation,
      endElev: end.elevation,
      allowStepped: ctx.theme.features.steps,
    }),
  );
};

const gatePath = (ctx: StreetPlanCtx, gate: GateAnchor, bend: boolean): readonly Xz[] | null => {
  const length = Math.hypot(gate.pos[0] - ctx.center[0], gate.pos[1] - ctx.center[1]);
  const onAxis = gate.pos[0] === ctx.center[0] || gate.pos[1] === ctx.center[1];
  const blockers = ctx.blockers.filter(
    (b) =>
      Math.hypot(ctx.center[0] - b.x, ctx.center[1] - b.z) > b.r + 2 &&
      Math.hypot(gate.pos[0] - b.x, gate.pos[1] - b.z) > b.r + 2,
  );
  const traced = onAxis
    ? traceStreet({
        env: ctx.env,
        gradeAt: ctx.gradeAt,
        from: ctx.center,
        dir: gate.dir,
        length,
        bow: bend ? bowOf(ctx, ctx.center, gate.dir, length) : 0,
        isTaken: isGroundTaken(ctx, blockers),
        fixedEnd: true,
      })
    : null;
  if (traced) return traced;
  const elbow = findGateDetourElbow(ctx.blockers, ctx.center, gate.pos);
  const path = elbow ? [ctx.center, elbow, gate.pos] : [ctx.center, gate.pos];
  const dry = path.every((p, i) => i === 0 || isSegmentDry(ctx.env, path[i - 1]!, p));
  return dry || !gate.roadName.startsWith('main_') ? path : null;
};

const mainStreetWidth = (ctx: StreetPlanCtx, gate: GateAnchor): number => {
  const width = Math.max(AVENUE_W, gate.roadWidth);
  return ctx.theme.features.straight_streets ? width : Math.min(MAX_MAIN_STREET_W, width);
};

/** Connects the plaza to each gate along an avenue that bends with the ground. */
const addGateAvenues = (ctx: StreetPlanCtx, gates: readonly GateAnchor[], bend: boolean): void => {
  for (const gate of gates) {
    const path = gatePath(ctx, gate, bend);
    if (!path) continue;
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `gate_ave_${gate.id}`,
        'plaza',
        gate.id,
        'avenue',
        mainStreetWidth(ctx, gate),
        path,
        avenue(ctx),
        {
          allowStepped: ctx.theme.features.steps,
          startElev: ctx.baseElev,
          endElev: gate.y,
        },
      ),
    );
  }
};

/** Runs a main street out of the plaza unless a gate avenue already leaves that way. */
const addPlazaArm = (ctx: StreetPlanCtx, gates: readonly GateAnchor[], dir: Xz): void => {
  const gate = gates.find((g) => sameDir(g.dir, dir));
  if (gate && ctx.edges.some((e) => e.toId === gate.id)) return;
  const length = ctx.reach;
  const path = traceStreet({
    env: ctx.env,
    gradeAt: ctx.gradeAt,
    from: ctx.center,
    dir,
    length,
    bow: bowOf(ctx, ctx.center, dir, length),
    isTaken: isGroundTaken(ctx),
    fixedEnd: false,
  });
  if (!path) return;
  const id = `arm_${dir[0]}_${dir[1]}`;
  pushStreet(ctx, id, path, 'avenue', AVENUE_W, avenue(ctx), ctx.nodes[0]!);
};

const chordLength = (ctx: StreetPlanCtx, from: Xz, dir: Xz): number => {
  let len = 0;
  while (
    Math.hypot(
      from[0] + dir[0] * (len + 1) - ctx.center[0],
      from[1] + dir[1] * (len + 1) - ctx.center[1],
    ) <= ctx.reach
  ) {
    len += 1;
  }
  return len;
};

// A sample belongs to one trunk. Reuse the node when the other side opens too.
const branchOrigin = (
  ctx: StreetPlanCtx,
  trunk: StreetEdge,
  sample: number,
  origins: Map<string, StreetNode>,
): StreetNode => {
  if (sample === 0 || sample === trunk.points.length - 1) {
    const id = sample === 0 ? trunk.fromId : trunk.toId;
    return origins.get(id)!;
  }
  const pos = trunk.points[sample]!;
  const id = `join_${trunk.id}_${sample}`;
  const existing = origins.get(id);
  if (existing) return existing;
  const node: StreetNode = {
    ...makeNode(id, pos, junctionLevel(ctx, pos), 'junction'),
    kind: 'attachment',
    trunk,
    sample,
  };
  origins.set(id, node);
  ctx.nodes.push(node);
  return node;
};

const tryBranch = (
  ctx: StreetPlanCtx,
  trunk: StreetEdge,
  sample: number,
  dir: Xz,
  origins: Map<string, StreetNode>,
): boolean => {
  const at = trunk.points[sample]!;
  const length = chordLength(ctx, at, dir) - 2;
  if (length < 14) return false;
  const path = traceStreet({
    env: ctx.env,
    gradeAt: ctx.gradeAt,
    from: at,
    dir,
    length,
    bow: bowOf(ctx, at, dir, length),
    isTaken: isGroundTaken(ctx),
    fixedEnd: false,
    avoid: ctx.edges.filter((e) => e !== trunk),
    avoidM: STREET_SPACING_M * 0.55,
  });
  if (!path) return false;
  const end = path[path.length - 1]!;
  if (Math.hypot(end[0] - at[0], end[1] - at[1]) < 14) return false;
  pushStreet(
    ctx,
    `lane_${trunk.id}_${at[0]}_${at[1]}_${dir[0]}_${dir[1]}`,
    path,
    'secondary',
    LANE_W,
    laneSurface(ctx),
    branchOrigin(ctx, trunk, sample, origins),
  );
  return true;
};

/** Side lanes open wherever the buildings already standing leave a gap. */
const SLOT_STEP_M = 3;

const junctionSlots = (
  ctx: StreetPlanCtx,
): readonly {
  readonly trunk: StreetEdge;
  readonly at: Xz;
  readonly sample: number;
  readonly dir: Xz;
  readonly s: number;
}[] =>
  ctx.edges.flatMap((trunk) => {
    const [a, b] = [trunk.points[0]!, trunk.points[trunk.points.length - 1]!];
    const alongX = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]);
    const dirs: readonly Xz[] = alongX
      ? [
          [0, 1],
          [0, -1],
        ]
      : [
          [1, 0],
          [-1, 0],
        ];
    const first = ctx.plazaRadius + 6;
    const out: { trunk: StreetEdge; at: Xz; sample: number; dir: Xz; s: number }[] = [];
    for (let s = first; s < ctx.reach - 6; s += SLOT_STEP_M) {
      const sample = trunk.points.findIndex(
        (p) => Math.hypot(p[0] - ctx.center[0], p[1] - ctx.center[1]) >= s,
      );
      if (sample >= 0)
        dirs.forEach((dir) => out.push({ trunk, at: trunk.points[sample]!, sample, dir, s }));
    }
    return out;
  });

/** Adds side lanes off the main streets, nearest the plaza first, up to the tier's density. */
const addBranchLanes = (ctx: StreetPlanCtx, limit: number): void => {
  const order = (s: { readonly at: Xz; readonly dir: Xz }) =>
    hash2d(s.at[0] + s.dir[0] * 3, s.at[1] + s.dir[1] * 3, 433, 'decimeter');
  let added = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    const origins = new Map(ctx.nodes.map((n) => [n.id, n]));
    const slots = [...junctionSlots(ctx)].sort((a, b) => a.s - b.s || order(a) - order(b));
    for (const slot of slots) {
      if (added >= limit) return;
      if (tryBranch(ctx, slot.trunk, slot.sample, slot.dir, origins)) added += 1;
    }
  }
};

/** One street through the plaza, houses strung along both sides. */
const addMainStreet = (ctx: StreetPlanCtx, gates: readonly GateAnchor[]): void => {
  addPlazaArm(ctx, gates, ctx.basis.forward);
  addPlazaArm(ctx, gates, flip(ctx.basis.forward));
};

/** Two main streets crossing at the plaza. */
const addCrossroads = (ctx: StreetPlanCtx, gates: readonly GateAnchor[]): void => {
  addMainStreet(ctx, gates);
  addPlazaArm(ctx, gates, ctx.basis.right);
  addPlazaArm(ctx, gates, flip(ctx.basis.right));
};

const RING_SIDES = 24;

/** Point at `ang` on a square loop with rounded corners, `radius` out along each axis. */
const roundedSquarePoint = (center: Xz, radius: number, ang: number): Xz => {
  const [c, s] = [Math.cos(ang), Math.sin(ang)];
  const r = radius / (c ** 4 + s ** 4) ** 0.25;
  return [center[0] + c * r, center[1] + s * r];
};

/** Rounded-square loop: long fronts stay near cardinal while the corners and radius wander. */
const ringPoint = (ctx: StreetPlanCtx, radius: number, i: number): Xz => {
  const ang = (i / RING_SIDES) * Math.PI * 2;
  const wander =
    Math.sin(ang * 2 + hash2d(ctx.center[0], ctx.center[1], 59, 'decimeter') * 6) * 0.06;
  return roundedSquarePoint(ctx.center, radius * (1 + wander), ang);
};

/** Widest a rounded-square loop can be before its corners leave the settlement. */
const RING_CORNER = 2 ** 0.25;

/** Ties the plaza's streets together with a loop; each quarter swings out past what stands there. */
const addRing = (ctx: StreetPlanCtx): void => {
  const side = RING_SIDES / 4;
  const isTaken = isGroundTaken(ctx);
  for (let q = 0; q < 4; q += 1) {
    const widest = ctx.reach / RING_CORNER / 1.06;
    for (let r = Math.min(widest, ctx.reach * 0.6); r <= widest + 1e-6; r += 1) {
      const path = Array.from({ length: side + 1 }, (_, k) => ringPoint(ctx, r, q * side + k));
      const clear = path.every(
        (p, i) => !isTaken(p) && (i === 0 || isSegmentDry(ctx.env, path[i - 1]!, p)),
      );
      if (!clear) continue;
      pushStreet(
        ctx,
        `ring_${q}`,
        path,
        'ring',
        3.4,
        laneSurface(ctx),
        addJunction(ctx, `ring_${q}_start`, path[0]!),
      );
      break;
    }
  }
};

/** Terrace streets following the contour above and below the plaza, joined by stepped alleys. */
const addTerraceStreets = (ctx: StreetPlanCtx): void => {
  for (const side of [-1, 1] as const) {
    const climb: Xz = [ctx.basis.right[0] * side, ctx.basis.right[1] * side];
    const path = traceStreet({
      env: ctx.env,
      gradeAt: ctx.gradeAt,
      from: ctx.center,
      dir: climb,
      length: Math.min(ctx.plazaRadius + STREET_SPACING_M * 0.75, ctx.reach * 0.75),
      bow: 2 * side,
      isTaken: isGroundTaken(ctx),
      fixedEnd: false,
    });
    if (!path) continue;
    const alley = `alley_${side > 0 ? 'up' : 'down'}`;
    pushStreet(ctx, alley, path, 'secondary', LANE_W, laneSurface(ctx), ctx.nodes[0]!);
    const trunk = ctx.edges[ctx.edges.length - 1]!;
    const last = trunk.points.length - 1;
    const origins = new Map([[trunk.toId, ctx.nodes[ctx.nodes.length - 1]!]]);
    tryBranch(ctx, trunk, last, ctx.basis.forward, origins);
    tryBranch(ctx, trunk, last, flip(ctx.basis.forward), origins);
  }
};
const gridCoords = (ctx: StreetPlanCtx): readonly number[] => {
  const span = Math.round(ctx.reach);
  const mid = Math.round(span * 0.45);
  return span >= 46
    ? [-span, -mid, 0, mid, span]
    : [-Math.round(span * 0.68), 0, Math.round(span * 0.68)];
};

const gridJunction = (ctx: StreetPlanCtx, id: string, u: number, v: number): StreetNode | null => {
  if (u === 0 && v === 0) return ctx.nodes[0]!;
  const { forward, right } = ctx.basis;
  const pos = clampPt(ctx.env, alongBasis(ctx.center, forward, right, u, v), 4);
  const inside = Math.hypot(u, v) <= ctx.reach + 1;
  return inside && isPointDryAndInBounds(ctx.env, pos[0], pos[1], 3)
    ? addJunction(ctx, id, pos)
    : null;
};

const connectGrid = (
  ctx: StreetPlanCtx,
  id: string,
  a: StreetNode,
  b: StreetNode | null | undefined,
  main: boolean,
): void => {
  if (!b || !isSegmentDry(ctx.env, a.pos, b.pos)) return;
  const rank = main ? 'avenue' : 'secondary';
  const width = main ? ctx.theme.avenue.width : ctx.theme.road.width;
  const surface = main ? avenue(ctx) : laneSurface(ctx);
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, a.id, b.id, rank, width, [a.pos, b.pos], surface, {
      allowStepped: ctx.theme.features.steps,
      startElev: a.elevation,
      endElev: b.elevation,
    }),
  );
};

/** Deliberately rectilinear arterial and secondary grid, clipped to the settlement circle. */
const addGrid = (ctx: StreetPlanCtx): void => {
  const coords = gridCoords(ctx);
  const mid = Math.floor(coords.length / 2);
  const grid = coords.map((u, ui) =>
    coords.map((v, vi) => gridJunction(ctx, `grid_${ui}_${vi}`, u, v)),
  );
  grid.forEach((row, ui) =>
    row.forEach((node, vi) => {
      if (!node) return;
      connectGrid(ctx, `g_u_${ui}_${vi}`, node, grid[ui + 1]?.[vi], vi === mid);
      connectGrid(ctx, `g_v_${ui}_${vi}`, node, row[vi + 1], ui === mid);
    }),
  );
};

const WARD_RINGS = [
  { tag: 'keep', share: 0.34, lift: 6, width: 3.6 },
  { tag: 'bailey', share: 0.66, lift: 3, width: 4 },
  { tag: 'outer', share: 0.98, lift: 0, width: 4 },
] as const;

/** Wards narrower than this hold no hall, so a small citadel goes without its bailey street. */
const MIN_WARD_M = 18;

type WardRing = (typeof WARD_RINGS)[number];

const addWardNodes = (
  ctx: StreetPlanCtx,
  ring: WardRing,
  radius: number,
): readonly StreetNode[] => {
  const nodes = Array.from({ length: 4 }, (_, q) => {
    const at = roundedSquarePoint(ctx.center, radius, (q * Math.PI) / 2);
    const pos = clampPt(ctx.env, at, 4);
    const kind = ring.lift > 4 ? 'acropolis' : 'junction';
    return makeNode(`cit_${ring.tag}_${q}`, pos, ctx.gradeAt(pos) + ring.lift, kind);
  });
  ctx.nodes.push(...nodes);
  return nodes;
};

const addWardQuarter = (
  ctx: StreetPlanCtx,
  ring: WardRing,
  radius: number,
  q: number,
  [a, b]: readonly [StreetNode, StreetNode],
): void => {
  const side = RING_SIDES / 4;
  const path = Array.from({ length: side + 1 }, (_, k) =>
    roundedSquarePoint(ctx.center, radius, ((q * side + k) / RING_SIDES) * Math.PI * 2),
  );
  if (!path.every((p, i) => i === 0 || isSegmentDry(ctx.env, path[i - 1]!, p))) return;
  const [id, stone] = [`cit_${ring.tag}_ring_${q}`, surfaceIndexOf('stone')];
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, a.id, b.id, 'ring', ring.width, path, stone, {
      allowStepped: false,
      startElev: a.elevation,
      endElev: b.elevation,
    }),
  );
};

const addWardRamp = (ctx: StreetPlanCtx, id: string, from: StreetNode, to: StreetNode): void => {
  const path: readonly Xz[] = [from.pos, to.pos];
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, from.id, to.id, 'avenue', 4.5, path, surfaceIndexOf('stone'), {
      allowStepped: true,
      startElev: from.elevation,
      endElev: to.elevation,
    }),
  );
};

/** Concentric defensive wards: raised keep, bailey and outer ward, climbed by four ramps. */
const addCitadelWards = (ctx: StreetPlanCtx, gates: readonly GateAnchor[]): void => {
  let inner: readonly StreetNode[] = Array.from({ length: 4 }, () => ctx.nodes[0]!);
  const roomy = ctx.reach * (WARD_RINGS[1].share - WARD_RINGS[0].share) >= MIN_WARD_M;
  for (const ring of WARD_RINGS.filter((r) => roomy || r.tag !== 'bailey')) {
    const radius = Math.max(ctx.plazaRadius + 4, ctx.reach * ring.share) / RING_CORNER;
    const nodes = addWardNodes(ctx, ring, radius);
    nodes.forEach((node, q) => {
      addWardQuarter(ctx, ring, radius, q, [node, nodes[(q + 1) % 4]!]);
      addWardRamp(ctx, `cit_${ring.tag}_ramp_${q}`, inner[q]!, node);
    });
    inner = nodes;
  }
  addGateAvenues(ctx, gates, false);
};
interface PlanShape {
  /** Streets laid before any building, so the authored ones can front them. */
  readonly main: (ctx: StreetPlanCtx, gates: readonly GateAnchor[]) => void;
  /** Streets threaded between the authored buildings once those stand. */
  readonly side?: (ctx: StreetPlanCtx) => void;
  /** Takes seeded side lanes; planned grids and wards are complete as drawn. */
  readonly organic: boolean;
}

/** Street shape per plan. `tier` never selects a shape; it only sets how far one fills in. */
const PLAN_SHAPES: Readonly<Record<WorldVillagePlan, PlanShape>> = {
  main_street: { main: addMainStreet, organic: true },
  crossroads: { main: addCrossroads, organic: true },
  plaza_ring: { main: addCrossroads, side: addRing, organic: true },
  hillside: { main: addMainStreet, side: addTerraceStreets, organic: true },
  grid: { main: addGrid, organic: false },
  citadel: { main: addCitadelWards, organic: false },
};

const layMainStreets = (
  ctx: StreetPlanCtx,
  spec: WorldSettlementSpec,
  gates: readonly GateAnchor[],
): void => {
  const plan = spec.village?.plan ?? 'main_street';
  const expanded = isExpandedVillage(spec);
  for (const gate of gates) {
    ctx.nodes.push({ id: gate.id, pos: gate.pos, elevation: gate.y, kind: 'gate' });
  }
  if (!expanded || plan !== 'citadel') {
    addGateAvenues(ctx, gates, expanded && PLAN_SHAPES[plan].organic);
  }
  if (expanded) PLAN_SHAPES[plan].main(ctx, gates);
};

const laySideStreets = (
  ctx: StreetPlanCtx,
  spec: WorldSettlementSpec,
  tier: WorldSettlementTier,
): void => {
  const shape = PLAN_SHAPES[spec.village?.plan ?? 'main_street'];
  if (!isExpandedVillage(spec) || !shape.organic) return;
  shape.side?.(ctx);
  addBranchLanes(ctx, ctx.theme.scale[tier].branches);
};

/**
 * Lays gates, main streets and the vista axis. `addSideStreets` later threads the plan's lanes
 * between the buildings pushed to `entries`, extending the same graph.
 */
export const solveStreetGraph = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  tier: WorldSettlementTier,
  theme: SettlementTheme,
  plazaCenter: Xz,
  plazaRadius: number,
  incoming: readonly IncomingRoadRef[],
  blockers: readonly ExplicitBuildingDisc[],
  plazaElevation: number,
  gradeAt: (at: Xz) => number,
  entries: readonly PlannedPlacementEntry[],
  waterEdgePoints?: readonly (readonly [Xz, Xz])[],
): { readonly graph: StreetGraphPlan; readonly addSideStreets: () => void } => {
  const vistaTarget = resolveVistaTarget(source, spec, plazaCenter);
  const axisRad =
    spec.village?.plan === 'hillside'
      ? resolveContourAxisRad(env, plazaCenter, spec.radius)
      : resolveVistaAxisRad(env, plazaCenter, incoming, vistaTarget);
  const urbanR = urbanRadius(spec, tier, plazaRadius);
  const resolvedWaterEdges = waterEdgePoints ?? detectWaterShoreEdges(env, plazaCenter, urbanR);
  const { perimeter, gates } = buildPerimeterAndGates(
    plazaCenter,
    urbanR,
    axisRad,
    incoming,
    env,
    plazaElevation,
  );
  const ctx: StreetPlanCtx = {
    env,
    center: plazaCenter,
    plazaRadius,
    baseElev: plazaElevation,
    theme,
    gradeAt,
    reach: urbanR * 0.92,
    basis: streetBasis(axisRad),
    blockers,
    entries,
    nodes: [{ id: 'plaza', pos: plazaCenter, elevation: plazaElevation, kind: 'plaza' }],
    edges: [],
  };
  layMainStreets(ctx, spec, gates);
  const graph: StreetGraphPlan = {
    nodes: ctx.nodes,
    edges: ctx.edges,
    perimeter,
    gates,
    vistaAxisDeg: ((axisRad * 180) / Math.PI + 360) % 360,
    ...(vistaTarget ? { vistaTarget } : {}),
    waterEdgePoints: resolvedWaterEdges,
  };
  return { graph, addSideStreets: () => laySideStreets(ctx, spec, tier) };
};
const segHitsPlacement = (a: Xz, b: Xz, entry: PlannedPlacementEntry, margin: number): boolean => {
  const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.8));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    if (
      isPointInPlacement(
        entry.placement,
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        margin,
      )
    ) {
      return true;
    }
  }
  return false;
};

const firstBlocker = (entries: readonly PlannedPlacementEntry[], a: Xz, b: Xz, margin: number) =>
  nearbyStreetPlacements(entries, a, b, margin).find(({ value }) =>
    segHitsPlacement(a, b, value, margin),
  )?.value;

/** Walks a path onto the integer grid the voxel steps are graded on, dropping repeated cells. */
const samplePoly = (pts: readonly Xz[], stepM: number): readonly Xz[] => {
  const out: Xz[] = [[Math.round(pts[0]![0]), Math.round(pts[0]![1])]];
  const push = (x: number, z: number): void => {
    const last = out[out.length - 1]!;
    if (x !== last[0] || z !== last[1]) out.push([x, z]);
  };
  for (let i = 1; i < pts.length; i += 1) {
    const a = out[out.length - 1]!;
    const b = pts[i]!;
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(dist / stepM));
    for (let k = 1; k <= steps; k += 1) {
      const t = k / steps;
      push(Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t));
    }
  }
  return out;
};

const expandedCorners = (entry: PlannedPlacementEntry, pad: number): readonly Xz[] => {
  const [cx, cz] = [entry.placement.position[0], entry.placement.position[2]];
  return placementCorners(entry.placement).map(([x, z]): Xz => {
    const dx = x - cx;
    const dz = z - cz;
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    return [x + (dx / len) * pad, z + (dz / len) * pad];
  });
};

const pathCost = (pts: readonly Xz[], entries: readonly PlannedPlacementEntry[]): number => {
  let len = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const [ax, az] = pts[i - 1]!;
    const [bx, bz] = pts[i]!;
    len += Math.hypot(bx - ax, bz - az);
    if (firstBlocker(entries, pts[i - 1]!, pts[i]!, 0.25)) len += 500;
  }
  return len;
};

const scoreRingPaths = (
  a: Xz,
  b: Xz,
  c1: Xz,
  c2: Xz,
  all: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): { readonly path: readonly Xz[]; readonly score: number } | null => {
  let best: readonly Xz[] | null = null;
  let bestScore = Infinity;
  for (const path of [
    [a, c1, b],
    [a, c1, c2, b],
  ] as const) {
    if (path.some((p, i) => i > 0 && !isSegmentDry(env, path[i - 1]!, p))) continue;
    const sc = pathCost(path, all);
    if (sc < bestScore) {
      bestScore = sc;
      best = path;
    }
  }
  return best ? { path: best, score: bestScore } : null;
};

const pickBestBypassInRing = (
  a: Xz,
  b: Xz,
  ring: readonly Xz[],
  all: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): { readonly path: readonly Xz[]; readonly score: number } | null => {
  let best: { readonly path: readonly Xz[]; readonly score: number } | null = null;
  for (let i = 0; i < 4; i += 1) {
    for (const step of [1, -1] as const) {
      const cand = scoreRingPaths(a, b, ring[i]!, ring[(i + step + 4) % 4]!, all, env);
      if (cand && (!best || cand.score < best.score)) best = cand;
    }
  }
  return best && best.score < 450 ? best : null;
};

const bypassPlacement = (
  a: Xz,
  b: Xz,
  blocker: PlannedPlacementEntry,
  all: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): readonly Xz[] | null => {
  for (const pad of [2.5, 3.4, 1.9]) {
    const picked = pickBestBypassInRing(a, b, expandedCorners(blocker, pad), all, env);
    if (picked) return picked.path;
  }
  return null;
};

const pushOutsideEntry = (toward: Xz, entry: PlannedPlacementEntry, env: VillageTerrainEnv): Xz => {
  const door = entry.doorThreshold;
  if (
    isPointDryAndInBounds(env, door[0], door[1], 1) &&
    distToPlacementBox(entry.placement, door[0], door[1]) >= 0.8
  ) {
    return door;
  }
  const dx = toward[0] - entry.placement.position[0];
  const dz = toward[1] - entry.placement.position[2];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const r = Math.hypot(entry.placement.footprint[0], entry.placement.footprint[1]) * 0.5 + 1.8;
  return [
    entry.placement.position[0] + (dx / len) * r,
    entry.placement.position[2] + (dz / len) * r,
  ];
};

const findBlockedSpan = (
  pts: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  margin: number,
): {
  readonly blocker: PlannedPlacementEntry;
  readonly enter: number;
  readonly exit: number;
} | null => {
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const hit = firstBlocker(entries, a, b, margin);
    if (!hit) continue;
    let exit = i + 1;
    while (
      exit < pts.length - 1 &&
      isPointInPlacement(hit.placement, pts[exit]![0], pts[exit]![1], margin + 0.15)
    ) {
      exit += 1;
    }
    return { blocker: hit, enter: i, exit };
  }
  return null;
};

const resolveDetourEndpoints = (
  edge: StreetEdge,
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): readonly [Xz, Xz] => {
  let [start, end] = [edge.points[0]!, edge.points[edge.points.length - 1]!];

  // Resume in source order after a push, even if the new point lies in another bin.
  let after = -1;
  const next = (point: Xz) =>
    nearbyStreetPlacements(entries, point, point, 0.5).find(
      ({ order, value }) => order > after && isPointInPlacement(value.placement, ...point, 0.5),
    );
  for (;;) {
    const left = next(start);
    const right = next(end);
    if (!left && !right) break;
    after = Math.min(left?.order ?? Infinity, right?.order ?? Infinity);
    if (left?.order === after) start = pushOutsideEntry(end, left.value, env);
    if (right?.order === after) end = pushOutsideEntry(start, right.value, env);
  }
  return [start, end];
};

const avoidBuildings = (
  initial: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): readonly Xz[] | null => {
  let pts = initial;
  for (let pass = 0; pass < 8; pass += 1) {
    const span = findBlockedSpan(pts, entries, 0.35);
    if (!span) return pts;
    const route = bypassPlacement(pts[span.enter]!, pts[span.exit]!, span.blocker, entries, env);
    if (!route) return null;
    pts = [...pts.slice(0, span.enter), ...route, ...pts.slice(span.exit + 1)];
  }
  return findBlockedSpan(pts, entries, 0.35) ? null : pts;
};

// A wider setback is optional once the street itself clears the buildings.
const widenSetback = (
  initial: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
) => {
  let pts = initial;
  for (let pass = 0; pass < 4; pass += 1) {
    const setback = findBlockedSpan(pts, entries, 1.85);
    if (!setback) break;
    const [enter, exit] = [
      Math.max(0, setback.enter - 2),
      Math.min(pts.length - 1, setback.exit + 2),
    ];
    const route = bypassPlacement(pts[enter]!, pts[exit]!, setback.blocker, entries, env);
    if (!route) break;
    const cand = [...pts.slice(0, enter), ...route, ...pts.slice(exit + 1)];
    if (findBlockedSpan(cand, entries, 0.35)) break;
    pts = cand;
  }
  return pts;
};

// Check the very same raster band the painter will use, including any cells
// between snapped waypoints. A diagonal needs a painted cardinal link.
const continuousLeg = (
  a: Xz,
  b: Xz,
  width: number,
  env: VillageTerrainEnv,
  mask: BuildingMask,
): boolean => {
  const cells = new Set<number>();
  const length = rasterizePavingSegment(env, a[0], a[1], b[0], b[1], width / 2, (inner) => ({
    minDistance: 0,
    maxDistance: inner,
    paint: (idx) => {
      if (!mask[idx] && !isWetCell(env, idx)) cells.add(idx);
    },
  }));
  const steps = Math.max(1, Math.ceil((2 * length) / env.cellSize));
  let prev = gridCellIndex(env, a[0], a[1]);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const idx = gridCellIndex(env, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    if (!cells.has(idx)) return false;
    const dx = (idx % env.gridSize) - (prev % env.gridSize);
    if (dx && idx - prev !== dx && !cells.has(prev + dx) && !cells.has(idx - dx)) return false;
    prev = idx;
  }
  return true;
};

export const detourDoorPath = (
  points: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
  mask: BuildingMask,
  width: number,
): readonly Xz[] | null => {
  const route = avoidBuildings(points, entries, env);
  if (!route || route.length < 2) return null;
  const snapped = samplePoly(route, Math.max(1.2, env.cellSize));
  if (snapped.length < 2 || findBlockedSpan(snapped, entries, 0)) return null;
  const half = env.size / 2;
  for (const [i, point] of snapped.entries()) {
    if (Math.max(Math.abs(point[0]), Math.abs(point[1])) > half) return null;
    if (i > 0 && !continuousLeg(snapped[i - 1]!, point, width, env, mask)) return null;
  }
  return snapped;
};

const detourSingleEdge = (
  env: VillageTerrainEnv,
  edge: StreetEdge,
  entries: readonly PlannedPlacementEntry[],
  hasVillage: boolean,
): StreetEdge | null => {
  const [start, end] = resolveDetourEndpoints(edge, entries, env);
  if (!hasVillage && Math.hypot(end[0] - start[0], end[1] - start[1]) < 3.0) return null;
  const clear = avoidBuildings([start, ...edge.points.slice(1, -1), end], entries, env);
  if (!clear) return null;
  const pts = widenSetback(clear, entries, env);
  const resampled = samplePoly(pts, Math.max(1.2, env.cellSize));
  const last = resampled[resampled.length - 1]!;
  const hEnd = Math.round(sampleBaseHeight(env, last[0], last[1]));
  if (env.riverMask[gridCellIndex(env, last[0], last[1])]! >= 0.3 && hEnd <= env.seaLevel) {
    return null;
  }
  return { ...edge, points: resampled };
};

/** Reroutes street graph edges cleanly around final placed building footprints. */
export const detourGraphEdgesAroundEntries = (
  env: VillageTerrainEnv,
  edges: readonly StreetEdge[],
  entries: readonly PlannedPlacementEntry[],
  hasVillage: boolean,
): readonly StreetEdge[] => {
  if (entries.length === 0) return edges;
  return edges
    .map((e) => (e.points.length < 2 ? e : detourSingleEdge(env, e, entries, hasVillage)))
    .filter((e): e is StreetEdge => e !== null);
};

const segmentHitsOtherBox = (
  boxes: readonly ExplicitBuildingDisc[],
  a: Xz,
  b: Xz,
  endPos: Xz,
): boolean => {
  const [vx, vz] = [b[0] - a[0], b[1] - a[1]];
  const len2 = vx * vx + vz * vz;
  if (len2 < 1e-4) return false;
  for (const bx of boxes) {
    if (Math.hypot(endPos[0] - bx.x, endPos[1] - bx.z) <= bx.r + 0.5) continue;
    const t = Math.max(0, Math.min(1, ((bx.x - a[0]) * vx + (bx.z - a[1]) * vz) / len2));
    const [px, pz] = [a[0] + vx * t, a[1] + vz * t];
    if (Math.hypot(px - bx.x, pz - bx.z) < bx.r + 1.0) return true;
  }
  return false;
};

const pickClearElbowAround = (
  boxes: readonly ExplicitBuildingDisc[],
  bx: ExplicitBuildingDisc,
  from: Xz,
  to: Xz,
  rx: number,
  rz: number,
  pref: number,
): Xz => {
  for (const pad of [3, 5]) {
    for (const side of [pref, -pref]) {
      const elbow: Xz = [
        Math.round(bx.x + rx * side * (bx.r + pad)),
        Math.round(bx.z + rz * side * (bx.r + pad)),
      ];
      if (
        !segmentHitsOtherBox(boxes, from, elbow, to) &&
        !segmentHitsOtherBox(boxes, elbow, to, to)
      ) {
        return elbow;
      }
    }
  }
  return [Math.round(bx.x + rx * pref * (bx.r + 5)), Math.round(bx.z + rz * pref * (bx.r + 5))];
};

/** Picks an orthogonal cardinal elbow detour around explicit `place` footprints intersecting a gate avenue. */
const findGateDetourElbow = (
  boxes: readonly ExplicitBuildingDisc[],
  from: Xz,
  to: Xz,
): Xz | undefined => {
  const [vx, vz] = [to[0] - from[0], to[1] - from[1]];
  const len2 = vx * vx + vz * vz;
  if (len2 < 1e-4) return undefined;
  const len = Math.sqrt(len2);
  const [rx, rz] = Math.abs(vz) >= Math.abs(vx) ? [-Math.sign(vz), 0] : [0, Math.sign(vx)];
  for (const bx of boxes) {
    if (
      Math.hypot(from[0] - bx.x, from[1] - bx.z) <= bx.r + 0.5 ||
      Math.hypot(to[0] - bx.x, to[1] - bx.z) <= bx.r + 0.5
    ) {
      continue;
    }
    const t = Math.max(0, Math.min(1, ((bx.x - from[0]) * vx + (bx.z - from[1]) * vz) / len2));
    const [px, pz] = [from[0] + vx * t, from[1] + vz * t];
    if (Math.hypot(px - bx.x, pz - bx.z) >= bx.r + 1.5 || len < 1) continue;
    const pref = (px - bx.x) * rx + (pz - bx.z) * rz >= 0 ? 1 : -1;
    return pickClearElbowAround(boxes, bx, from, to, rx, rz, pref);
  }
  return undefined;
};
