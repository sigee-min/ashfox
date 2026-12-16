import type { Request } from './kits';
import { placementBounds } from '../footprint';
import { WorldSpatialBins } from '../spatialBins';
import { expandBounds, pointBounds, segmentBounds } from '../village/clearance';
import { hash2d } from '../../../math/noise';
import { distToSegment2d, type PlannedPlacementEntry as Entry, type Xz } from '../village/contract';
import { groundY, type DressingCtx } from '../village/propSite';
import { mountSite, zoneItems, yardTags } from './selection';
import { buildingAt } from '../village/shell';

/** Height a line is tied at; everything on it hangs between this and head height. */
const ROPE_M = 4.55;
/** Lowest cloth on a line. */
const CLOTH_M = 3.75;
const MAX_REACH_M = 8.5;

const LINE_SPACING_M = 4.5;
const CROWN_CLEAR_M = 4;

/** First wall a level line meets, or nothing if it runs into a window, a roof edge or the open. */
const faceDistance = (entry: Entry, from: Xz, dir: Xz, d: number) => {
  const b = placementBounds(entry.placement);
  const distance = (origin: number, delta: number, min: number) => {
    if (Math.abs(delta) < 1e-8) return -Infinity;
    const u = origin + delta * d - min;
    const boundary = delta > 0 ? Math.floor(u) : Math.ceil(u);
    return (boundary + min - origin) / delta;
  };
  return Math.max(distance(from[0], dir[0], b.minX), distance(from[1], dir[1], b.minZ));
};
const castToWall = (near: readonly Entry[], from: Xz, dir: Xz, level: number) => {
  for (let d = 0; d <= MAX_REACH_M; d += 0.1) {
    const [x, z] = [from[0] + dir[0] * d, from[1] + dir[1] * d];
    for (const entry of near) {
      const tie = buildingAt(entry, x, level + ROPE_M, z);
      if (tie === 'solid') return { distM: faceDistance(entry, from, dir, d), entry };
      if (tie === 'fragile' || buildingAt(entry, x, level + CLOTH_M, z) !== 'open') {
        return null;
      }
    }
  }
  return null;
};

const spanBetween = (a: Xz, b: Xz) => {
  const dx = b[0] - a[0],
    dz = b[1] - a[1];
  const at: Xz = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  return { at, facingDeg: (Math.atan2(-dz, dx) * 180) / Math.PI, length: Math.hypot(dx, dz) };
};
type Span = ReturnType<typeof spanBetween>;
const hang = (
  ctx: DressingCtx,
  span: Span,
  item: Request,
  id: string,
  height?: { levelY: number; riseY?: number },
) => {
  const stretchX = span.length / (ctx.clearance.fixtures[item.asset]!.half[0] * 2);
  return mountSite(ctx, item)([span], () => id, { ...height, stretchX, overheadSpan: true });
};
const lineAcross = (ctx: DressingCtx, at: Xz, dir: Xz) => {
  const near = ctx.clearance.buildings(pointBounds(at, MAX_REACH_M));
  if (near.length < 2) return null;
  const level = groundY(ctx.env, at);
  const left = castToWall(near, at, [-dir[0], -dir[1]], level);
  if (!left) return null;
  const right = castToWall(near, at, dir, level);
  if (!right || left.entry === right.entry) return null;
  const span = left.distM + right.distM;
  if (span < 3.6 || span > 13) return null;
  const a: Xz = [at[0] - dir[0] * left.distM, at[1] - dir[1] * left.distM];
  const b: Xz = [at[0] + dir[0] * right.distM, at[1] + dir[1] * right.distM];
  const line = spanBetween(a, b);
  if (groundY(ctx.env, line.at) !== level) return null;
  const trees = ctx.clearance.generatedTrees(expandBounds(segmentBounds(a, b), CROWN_CLEAR_M));
  if (trees.some((t) => distToSegment2d(t.at, a, b) < CROWN_CLEAR_M)) return null;
  return { line, a, owners: [left.entry, right.entry] };
};
const nearLine = (hung: WorldSpatialBins<Xz>, at: Xz, gap: number): boolean =>
  hung.findFirst(pointBounds(at, gap), (h) => Math.hypot(h[0] - at[0], h[1] - at[1]) < gap) !==
  undefined;

const crossing = (lane: DressingCtx['lanes'][number], i: number, turn: number): Xz => {
  const points = lane.points;
  const a = points[Math.max(0, i - 2)]!,
    b = points[Math.min(points.length - 1, i + 2)]!;
  const angle = turn + (Math.abs(b[0] - a[0]) >= Math.abs(b[2] - a[2]) ? Math.PI / 2 : 0);
  return [Math.cos(angle), Math.sin(angle)];
};
const tryLine = (ctx: DressingCtx, hung: WorldSpatialBins<Xz>, at: Xz, dir: Xz, alley: boolean) => {
  const ties = lineAcross(ctx, at, dir);
  if (!ties) return;
  const { line, a, owners } = ties;
  if (nearLine(hung, line.at, LINE_SPACING_M)) return;
  const tags = alley ? owners.flatMap((e) => yardTags(e.placement)) : [];
  const item = zoneItems(ctx, 'overhead', tags, at).find(
    (i) =>
      i.at === 'crossing' &&
      line.length <= (i.reach ?? Infinity) &&
      hash2d(Math.round(a[0] * 10), Math.round(a[1] * 10), 761) < (i.chance ?? 1),
  );
  if (!item) return;
  const id = ctx.clearance.fixtures[item.asset]!.kind + '_' + ctx.props.length;
  if (hang(ctx, line, item, id)) hung.addPoint(...line.at, line.at);
};
/** Slings bunting and washing between facing walls, high over every street narrow enough. */
export const hangStreetLines = (ctx: DressingCtx): void => {
  if (ctx.village.dressing === 'low') return;
  const hung = new WorldSpatialBins<Xz>(LINE_SPACING_M);
  const streets = ctx.lanes.filter((l) => !l.targetAlias);
  for (const slant of [0, 0.45, -0.45, 0.8, -0.8]) {
    for (const lane of streets) {
      lane.points.forEach(([x, , z], i) => {
        if (nearLine(hung, [x, z], LINE_SPACING_M * 0.5)) return;
        tryLine(ctx, hung, [x, z], crossing(lane, i, slant), lane.rank !== 'avenue');
      });
    }
  }
};

export interface AcceptedPole {
  readonly at: Xz;
  readonly y: number;
}

/** Spans an overhead `utility_wire` between two actual accepted neighboring utility poles. */
export const mountUtilityWireSpan = (
  ctx: DressingCtx,
  a: AcceptedPole,
  b: AcceptedPole,
  id: string,
): boolean => {
  const dy = b.y - a.y;
  const span = spanBetween(a.at, b.at);
  if (Math.abs(dy) > 1 || span.length < 2) return false;
  const item = zoneItems(ctx, 'overhead', [], a.at).find((i) => i.at === 'cable');
  if (!item || span.length > (item.reach ?? Infinity)) return false;
  return hang(ctx, span, item, id, {
    levelY: (a.y + b.y) / 2,
    riseY: Math.abs(dy) > 1e-4 ? dy : undefined,
  });
};
