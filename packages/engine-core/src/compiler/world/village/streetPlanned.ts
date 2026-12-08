import { isPointDryAndInBounds, type GateAnchor, type StreetNode, type Xz } from './contract';
import { CIVIL_REGIME_PROFILES, surfaceIndexOf } from './regime';
import { clampPt, makeNode, makeStreetEdge } from './streetContext';
import {
  addGateAvenues,
  addJunction,
  avenueSurface,
  laneSurface,
  RING_CORNER,
  RING_SIDES,
  roundedSquarePoint,
  type StreetPlanCtx,
} from './streetPlans';
import { alongBasis, isSegmentDry } from './streetTrace';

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
  const [wide, narrow] = ctx.regime === 'modern_urban' ? [6, 4.5] : [5.5, 4];
  const width = main ? wide : narrow;
  const surface = main ? avenueSurface(ctx) : laneSurface(ctx);
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, a.id, b.id, rank, width, [a.pos, b.pos], surface, {
      allowStepped: CIVIL_REGIME_PROFILES[ctx.regime].allowStaircasesOnMainStreets,
      startElev: a.elevation,
      endElev: b.elevation,
    }),
  );
};

/** Deliberately rectilinear arterial and secondary grid, clipped to the settlement circle. */
export const addGrid = (ctx: StreetPlanCtx): void => {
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
export const addCitadelWards = (ctx: StreetPlanCtx, gates: readonly GateAnchor[]): void => {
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
