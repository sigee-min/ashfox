import { placementBounds } from '../footprint';
import type { WorldCompiledLane } from '../contract';
import { WorldSpatialBins } from '../spatialBins';
import { expandBounds, pointBounds, segmentBounds } from './clearance';
import { distToSegment2d, hash2d, type PlannedPlacementEntry, type Xz } from './contract';
import { signMounts } from './facade';
import { type WorldPropAsset } from './propCatalog';
import { groundY, tryMountProp, type DressingCtx } from './propSite';
import { buildingRoleProfile, type YardKit } from './roles';
import { buildingAt } from './shell';
import { yardPoint, type BuildingYard } from './yardAnchors';

/** Height a line is tied at; everything on it hangs between this and head height. */
const ROPE_M = 4.55;
/** Lowest cloth on a line. */
const CLOTH_M = 3.75;
const MAX_REACH_M = 8.5;
const MIN_SPAN_M = 3.6;
const MAX_SPAN_M = 13;
const CAST_STEP_M = 0.1;

const LINE_SPACING_M = 4.5;
const CROWN_CLEAR_M = 4;

interface Tie {
  readonly distM: number;
  readonly entry: PlannedPlacementEntry;
}

/** First wall a level line meets, or nothing if it runs into a window, a roof edge or the open. */
const faceDistance = (entry: PlannedPlacementEntry, from: Xz, dir: Xz, d: number) => {
  const b = placementBounds(entry.placement);
  const distance = (origin: number, delta: number, min: number) => {
    if (Math.abs(delta) < 1e-8) return -Infinity;
    const u = origin + delta * d - min;
    const boundary = delta > 0 ? Math.floor(u) : Math.ceil(u);
    return (boundary + min - origin) / delta;
  };
  return Math.max(distance(from[0], dir[0], b.minX), distance(from[1], dir[1], b.minZ));
};
const castToWall = (
  near: readonly PlannedPlacementEntry[],
  from: Xz,
  dir: Xz,
  groundLevel: number,
): Tie | null => {
  for (let d = 0; d <= MAX_REACH_M; d += CAST_STEP_M) {
    const [x, z] = [from[0] + dir[0] * d, from[1] + dir[1] * d];
    for (const entry of near) {
      const tie = buildingAt(entry, x, groundLevel + ROPE_M, z);
      if (tie === 'solid') return { distM: faceDistance(entry, from, dir, d), entry };
      if (tie === 'fragile' || buildingAt(entry, x, groundLevel + CLOTH_M, z) !== 'open') {
        return null;
      }
    }
  }
  return null;
};

interface Line {
  readonly a: Xz;
  readonly b: Xz;
  readonly owners: readonly PlannedPlacementEntry[];
}

const lineAcross = (ctx: DressingCtx, at: Xz, dir: Xz): Line | null => {
  const near = ctx.clearance
    .buildings(pointBounds(at, MAX_REACH_M))
    .filter(
      ({ placement: p }) =>
        Math.hypot(p.position[0] - at[0], p.position[2] - at[1]) <
        MAX_REACH_M + Math.max(...p.footprint),
    );
  if (near.length < 2) return null;
  const level = groundY(ctx.env, at);
  const [left, right] = [
    castToWall(near, at, [-dir[0], -dir[1]], level),
    castToWall(near, at, dir, level),
  ];
  if (!left || !right || left.entry === right.entry) return null;
  const span = left.distM + right.distM;
  if (span < MIN_SPAN_M || span > MAX_SPAN_M) return null;
  const a: Xz = [at[0] - dir[0] * left.distM, at[1] - dir[1] * left.distM];
  const b: Xz = [at[0] + dir[0] * right.distM, at[1] + dir[1] * right.distM];
  const mid: Xz = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  return groundY(ctx.env, mid) === level ? { a, b, owners: [left.entry, right.entry] } : null;
};

const HOMES: ReadonlySet<YardKit> = new Set(['cottage', 'farm']);

const lineAsset = (line: Line, spanM: number, isAlley: boolean): WorldPropAsset => {
  const homes = line.owners.filter((e) => HOMES.has(buildingRoleProfile(e.placement.role).yard));
  const drying = isAlley && homes.length > 0 && hash2d(line.a[0], line.a[1], 761) < 0.7;
  if (drying && spanM <= 8) return 'laundry_span';
  return spanM <= 6.6 ? 'bunting_short' : 'bunting_long';
};

const nearLine = (hung: WorldSpatialBins<Xz>, at: Xz, gap: number): boolean =>
  hung.findFirst(pointBounds(at, gap), (h) => Math.hypot(h[0] - at[0], h[1] - at[1]) < gap) !==
  undefined;

const isAirClear = (ctx: DressingCtx, { a, b }: Line, hung: WorldSpatialBins<Xz>): boolean => {
  const mid: Xz = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  return (
    !nearLine(hung, mid, LINE_SPACING_M) &&
    ctx.clearance
      .generatedTrees(expandBounds(segmentBounds(a, b), CROWN_CLEAR_M))
      .every((tree) => distToSegment2d(tree.at, a, b) >= CROWN_CLEAR_M)
  );
};

const hangLine = (ctx: DressingCtx, line: Line, isAlley: boolean): Xz | null => {
  const [dx, dz] = [line.b[0] - line.a[0], line.b[1] - line.a[1]];
  const span = Math.hypot(dx, dz);
  const asset = lineAsset(line, span, isAlley);
  const { half, kind } = ctx.clearance.fixtures[asset];
  const at: Xz = [(line.a[0] + line.b[0]) * 0.5, (line.a[1] + line.b[1]) * 0.5];
  const accepted = tryMountProp(
    ctx,
    {
      id: `${kind}_${ctx.props.length}`,
      asset,
      stretchX: span / (half[0] * 2),
      overheadSpan: true,
    },
    { at, facingDeg: (Math.atan2(-dz, dx) * 180) / Math.PI },
  );
  return accepted ? at : null;
};

/** Headings a line may cross at: square to the street first, then slanting either way. */
const SLANTS = [0, 0.45, -0.45, 0.8, -0.8] as const;

const crossings = (lane: WorldCompiledLane, i: number): readonly Xz[] => {
  const last = lane.points.length - 1;
  const [a, b] = [lane.points[Math.max(0, i - 2)]!, lane.points[Math.min(last, i + 2)]!];
  const square = Math.abs(b[0] - a[0]) >= Math.abs(b[2] - a[2]) ? Math.PI / 2 : 0;
  return SLANTS.map((turn): Xz => [Math.cos(square + turn), Math.sin(square + turn)]);
};

/** Slings bunting and washing between facing walls, high over every street narrow enough. */
export const hangStreetLines = (ctx: DressingCtx): void => {
  if (ctx.village.dressing === 'low') return;
  const hung = new WorldSpatialBins<Xz>(LINE_SPACING_M);
  const streets = ctx.lanes.filter((l) => !l.targetAlias);
  for (const slant of SLANTS.keys()) {
    for (const lane of streets) {
      lane.points.forEach(([x, , z], i) => {
        if (nearLine(hung, [x, z], LINE_SPACING_M * 0.5)) return;
        const line = lineAcross(ctx, [x, z], crossings(lane, i)[slant]!);
        if (line && isAirClear(ctx, line, hung)) {
          const mid = hangLine(ctx, line, lane.rank !== 'avenue');
          mid && hung.addPoint(...mid, mid);
        }
      });
    }
  }
};

/** Lanterns each trade hangs under its eaves, beside the sign. */
const EAVE_LAMPS: Readonly<Record<YardKit, number>> = {
  inn: 2,
  shopfront: 2,
  forge: 1,
  civic: 2,
  cottage: 1,
  farm: 1,
  none: 0,
};

const LAMP_SPACING_M = 1.8;

/** Hangs lanterns from the front wall; returns whether the door is lit without a lamp post. */
export const hangEaveLamps = (ctx: DressingCtx, yard: BuildingYard, signed: boolean): boolean => {
  const { placement: p, structureRef } = yard.entry;
  const kit = buildingRoleProfile(p.role).yard;
  const mounts = structureRef ? signMounts(structureRef) : [];
  const used: Xz[] = signed ? mounts.slice(0, 1) : [];
  const hung = used.length;
  for (const m of mounts) {
    if (used.length - hung >= EAVE_LAMPS[kit]) break;
    if (used.some((u) => Math.abs(u[0] - m[0]) < LAMP_SPACING_M)) continue;
    if (
      tryMountProp(
        ctx,
        {
          id: `lantern_eave_${p.alias}_${used.length - hung + 1}`,
          asset: 'eave_lantern',
          levelY: p.position[1],
        },
        {
          at: yardPoint(yard, m[0], m[1] + ctx.clearance.fixtures.eave_lantern.half[1]),
          facingDeg: p.facingDeg,
        },
      )
    )
      used.push(m);
  }
  return used.length > hung;
};

const MIN_WIRE_SPAN_M = 2;
const MAX_WIRE_SPAN_M = 24;
const MAX_WIRE_STEP_Y_M = 1;

export interface AcceptedPole {
  readonly at: Xz;
  readonly y: number;
}

const wireElevation = (start: number, end: number) => {
  const dy = end - start;
  if (Math.abs(dy) > MAX_WIRE_STEP_Y_M) return null;
  return {
    levelY: (start + end) * 0.5,
    ...(Math.abs(dy) > 1e-4 ? { riseY: dy } : {}),
  };
};

/** Spans an overhead `utility_wire` between two actual accepted neighboring utility poles. */
export const mountUtilityWireSpan = (
  ctx: DressingCtx,
  a: AcceptedPole,
  b: AcceptedPole,
  id: string,
): boolean => {
  const elevation = wireElevation(a.y, b.y);
  if (!elevation) return false;
  const [dx, dz] = [b.at[0] - a.at[0], b.at[1] - a.at[1]];
  const span = Math.hypot(dx, dz);
  if (span < MIN_WIRE_SPAN_M || span > MAX_WIRE_SPAN_M) return false;
  const baseSpan = ctx.clearance.fixtures.utility_wire.half[0] * 2;
  return tryMountProp(
    ctx,
    {
      id,
      asset: 'utility_wire',
      ...elevation,
      stretchX: span / baseSpan,
      overheadSpan: true,
    },
    {
      at: [(a.at[0] + b.at[0]) * 0.5, (a.at[1] + b.at[1]) * 0.5],
      facingDeg: (Math.atan2(-dz, dx) * 180) / Math.PI,
    },
  );
};
