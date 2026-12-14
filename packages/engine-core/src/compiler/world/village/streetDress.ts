import { groundGeometry } from '../placementFacts';
import type { WorldVillageDressing } from '../../../project/world/contract';
import { TREE_SCALE_TIERS } from '../treeCatalog';
import { snapCardinalDeg, hash2d, type PlannedVillage, type StreetEdge, type Xz } from './contract';
import { isLampCovered } from './fixtureSpacing';
import { dressModernUrban } from './modernDress';
import { plazaRing } from './plazaRing';
import type { WorldPropAsset } from './propCatalog';
import { propSpecOf } from './propCatalog';
import { placeProp, type DressingCtx, type PropPose } from './propSite';
import { stampVillageTrees, type VillageTreeSite } from './villageTrees';

export { dressModernUrban };

const isModern = (ctx: DressingCtx): boolean => ctx.village.regime === 'modern_urban';

const towardDeg = (from: Xz, to: Xz): number =>
  ((Math.atan2(to[0] - from[0], to[1] - from[1]) * 180) / Math.PI + 360) % 360;

/** Poses around a ring slot, all looking at the centerpiece. */
const ringPoses = (
  ctx: DressingCtx,
  slot: number,
  slots: number,
  radii: readonly number[],
): readonly PropPose[] =>
  plazaRing(ctx.village, slot, slots, radii, (at) => ({
    at,
    facingDeg: towardDeg(at, ctx.village.plazaCenter),
  }));

type SingleCenter = Exclude<PlannedVillage['center'], 'none'>;
const CENTERPIECE: Readonly<Record<SingleCenter, WorldPropAsset>> = {
  well: 'village_well',
  fountain: 'village_fountain',
  hearth: 'village_hearth',
  market_square: 'market_stall',
};
const MODERN_CENTERPIECE: Readonly<Record<SingleCenter, WorldPropAsset>> = {
  well: 'village_fountain',
  fountain: 'village_fountain',
  hearth: 'village_fountain',
  market_square: 'modern_planter',
};

/** The plaza's single centerpiece; civil blocks pave under it but never build a second one. */
export const placeCenterpiece = (ctx: DressingCtx): void => {
  const { center, plazaCenter, mainAxisDeg } = ctx.village;
  if (center === 'none') return;
  if (center === 'market_square' && !isModern(ctx)) {
    for (const side of [-1, 1] as const) {
      const rad = ((mainAxisDeg + 90 * side) * Math.PI) / 180;
      const at: Xz = [plazaCenter[0] + Math.sin(rad) * 3.6, plazaCenter[1] + Math.cos(rad) * 3.6];
      placeProp(
        ctx,
        {
          id: `center_stall_${side > 0 ? 1 : 2}`,
          asset: side > 0 ? 'market_stall' : 'stall_cloth',
          zone: 'center',
        },
        [{ at, facingDeg: towardDeg(at, plazaCenter) }],
      );
    }
    return;
  }
  const asset = (isModern(ctx) ? MODERN_CENTERPIECE : CENTERPIECE)[center];
  placeProp(ctx, { id: `center_${propSpecOf(asset).kind}`, asset, zone: 'center' }, [
    { at: plazaCenter, facingDeg: mainAxisDeg },
  ]);
};

const PLAZA_LAMPS: Readonly<Record<WorldVillageDressing, number>> = { low: 4, medium: 6, high: 8 };
/**
 * Plaza lamp radii: the rim first, then further out, so a slot on a street mouth steps outward
 * instead of crowding its neighbour inside the fixture-spacing table.
 */
const PLAZA_LAMP_RING_M = (r: number): readonly number[] => [
  r + 0.6,
  r - 0.4,
  r + 1.6,
  r + 2.6,
  r - 1.4,
  r + 3.6,
];

/** Every trader on the square sells something else. */
const STALLS = ['market_stall', 'stall_bakery', 'stall_cloth'] as const;

const pitchStalls = (ctx: DressingCtx): void => {
  const { dressing, plazaRadius: r } = ctx.village;
  const stalls = dressing === 'high' ? 3 : 1;
  for (let i = 0; i < stalls; i += 1) {
    placeProp(
      ctx,
      { id: `market_stall_${i + 1}`, asset: STALLS[i % STALLS.length]!, zone: 'paved' },
      [0, 1, 2, 3].flatMap((k) =>
        ringPoses(ctx, i * 2 + k + 0.5, 4, [r - 1.6, r - 0.8, r, r + 1, r + 2, r + 3]).flatMap(
          (p) => [p, { ...p, facingDeg: snapCardinalDeg(p.facingDeg) }],
        ),
      ),
    );
  }
};

/** Stone planters that break the open square up between its centrepiece and its rim. */
const plantSquare = (ctx: DressingCtx): void => {
  const r = ctx.village.plazaRadius;
  for (let i = 0; i < 4; i += 1) {
    placeProp(
      ctx,
      { id: `planter_plaza_${i + 1}`, asset: 'stone_planter', zone: 'paved', optional: true },
      ringPoses(ctx, i, 4, [r - 3.2, r - 2.6, r - 2]),
    );
  }
};

const dressPlazaLamps = (ctx: DressingCtx): void => {
  const { dressing, plazaRadius: r } = ctx.village;
  const lamps = PLAZA_LAMPS[dressing];
  const lamp: WorldPropAsset = isModern(ctx) ? 'modern_streetlight' : 'village_lantern';
  for (let i = 0; i < lamps; i += 1) {
    placeProp(
      ctx,
      { id: `lantern_plaza_${i + 1}`, asset: lamp, zone: 'paved' },
      [0, 0.5, -0.5].flatMap((turn) => ringPoses(ctx, i + turn, lamps, PLAZA_LAMP_RING_M(r))),
    );
  }
};

const dressPlazaSeats = (ctx: DressingCtx): void => {
  const { dressing, plazaRadius: r } = ctx.village;
  const seats = dressing === 'high' ? 4 : 2;
  for (let i = 0; i < seats; i += 1) {
    placeProp(
      ctx,
      {
        id: `bench_plaza_${i + 1}`,
        asset: isModern(ctx) ? 'modern_bench' : 'village_bench',
        zone: 'paved',
      },
      [0.25, 0.75].flatMap((turn) =>
        ringPoses(ctx, i + turn, seats, [
          r - 0.9,
          r - 1.6,
          r - 2.6,
          r + 0.5,
          r + 1.5,
          r + 2.5,
        ]).flatMap((p) => [p, { ...p, facingDeg: snapCardinalDeg(p.facingDeg) }]),
      ),
    );
  }
};

const dressModernPlaza = (
  ctx: DressingCtx,
  treeSites: readonly VillageTreeSite[],
  reserveCrowns: boolean,
): void => {
  const { dressing, plazaRadius: r } = ctx.village;
  if (!reserveCrowns) stampVillageTrees(ctx, 'plaza', treeSites);
  const planters = dressing === 'high' ? 4 : 2;
  for (let i = 0; i < planters; i += 1) {
    placeProp(
      ctx,
      { id: `planter_plaza_${i + 1}`, asset: 'modern_planter', zone: 'paved', optional: true },
      ringPoses(ctx, i + 0.5, planters, [r - 0.8, r + 0.2]),
    );
  }
  if (reserveCrowns) {
    // Lamps follow the street-tier crowns and check reciprocal clearance.
    stampVillageTrees(ctx, 'plaza', treeSites);
    dressPlazaLamps(ctx);
  }
};

/** Lamps, seats, stalls, a notice board and shade trees around the green. */
export const dressPlaza = (ctx: DressingCtx, treeSites: readonly VillageTreeSite[]): void => {
  const { dressing, plazaRadius: r, parcels } = ctx.village;
  // Below two crown widths and a pit of radius, reserve the compact plaza rim for trees before lamps.
  const reserveCrowns =
    isModern(ctx) &&
    dressing !== 'low' &&
    r <= 2 * TREE_SCALE_TIERS.street.maxSpreadM + TREE_SCALE_TIERS.street.pitWidthM;
  if (!reserveCrowns) dressPlazaLamps(ctx);
  if (dressing === 'low') return;
  dressPlazaSeats(ctx);
  if (isModern(ctx)) {
    dressModernPlaza(ctx, treeSites, reserveCrowns);
    return;
  }
  stampVillageTrees(ctx, 'plaza', treeSites);
  placeProp(
    ctx,
    { id: 'notice_board', asset: 'notice_board', zone: 'paved' },
    [0.75, 1.75, 2.75, 3.75].flatMap((s) => ringPoses(ctx, s, 4, [r - 0.7, r + 0.3])),
  );
  if (parcels.some((p) => p.districtRole === 'market_ward')) pitchStalls(ctx);
  if (dressing === 'high') plantSquare(ctx);
};

/** Signpost and lamp where each road comes in. */
export const dressGates = (ctx: DressingCtx): void => {
  const { streetGraph, dressing, plazaCenter } = ctx.village;
  streetGraph.gates.forEach((gate, i) => {
    const [dx, dz] = gate.dir;
    const beside = (side: 1 | -1): readonly PropPose[] =>
      [2, 4, 6, 0].flatMap((inset) =>
        [1, 1.8, 2.6].map((clear) => {
          const off = (gate.roadWidth * 0.5 + clear) * side;
          const at: Xz = [gate.pos[0] - dx * inset - dz * off, gate.pos[1] - dz * inset + dx * off];
          return { at, facingDeg: towardDeg(plazaCenter, gate.pos) };
        }),
      );
    placeProp(
      ctx,
      { id: `signpost_${i + 1}`, asset: isModern(ctx) ? 'modern_bollard' : 'town_signpost' },
      [...beside(1), ...beside(-1)],
    );
    if (dressing !== 'high') return;
    placeProp(
      ctx,
      {
        id: `lantern_gate_${i + 1}`,
        asset: isModern(ctx) ? 'modern_streetlight' : 'village_lantern',
      },
      [...beside(-1), ...beside(1)],
    );
  });
};

const streetLampAsset = (ctx: DressingCtx): WorldPropAsset =>
  isModern(ctx) ? 'modern_streetlight' : 'village_lantern';

const streetEnds = (edge: StreetEdge): readonly Xz[] => [
  edge.points[0]!,
  edge.points[edge.points.length - 1]!,
];

/** Ring poses around a street end, each looking back at the corner it lights. */
const junctionLampPoses = (edge: StreetEdge, at: Xz): readonly PropPose[] => {
  const turn = hash2d(at[0], at[1], 571) * Math.PI;
  return [edge.width * 0.5 + 0.8, edge.width * 0.5 + 1.8, edge.width + 2, edge.width + 3].flatMap(
    (r) =>
      Array.from({ length: 12 }, (_, i): PropPose => {
        const ang = turn + (i / 12) * Math.PI * 2;
        const spot: Xz = [at[0] + Math.sin(ang) * r, at[1] + Math.cos(ang) * r];
        return { at: spot, facingDeg: towardDeg(spot, at) };
      }),
  );
};

/**
 * Lights the corners where streets meet or end, on a pose no street or plaza lamp already
 * lights; `placeProp` keeps the chosen pose clear of every other pole fixture.
 */
export const lightJunctions = (ctx: DressingCtx): void => {
  const { dressing, streetGraph } = ctx.village;
  if (dressing === 'low') return;
  const asset = streetLampAsset(ctx);
  let seq = 0;
  for (const edge of streetGraph.edges) {
    for (const at of streetEnds(edge)) {
      const geometry = groundGeometry(ctx.clearance.fixtures, asset, 1);
      const poses = junctionLampPoses(edge, at).filter((pose) => {
        const [x, , z] = ctx.resolver.ground(pose.at, pose.facingDeg, geometry).position;
        return !isLampCovered(ctx.clearance, [x, z]);
      });
      if (poses.length === 0) continue;
      seq += 1;
      placeProp(ctx, { id: `lantern_street_${seq}`, asset }, poses);
    }
  }
};

/** Mid-span lamp pitch along a street: 10 m plus a deterministic 0-2 m per-street stagger. */
const STREET_LAMP_PITCH_M = 10;
const STREET_LAMP_JITTER_M = 2;

interface SpanPoint {
  readonly at: Xz;
  readonly dir: Xz;
}

/** Points every `pitch` metres along a polyline, starting half a pitch in. */
const spanPoints = (points: readonly Xz[], pitch: number): readonly SpanPoint[] => {
  const out: SpanPoint[] = [];
  let acc = 0;
  let next = pitch * 0.5;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-4) continue;
    const dir: Xz = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    for (; next <= acc + len; next += pitch) {
      const t = (next - acc) / len;
      out.push({ at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir });
    }
    acc += len;
  }
  return out;
};

/** Kerbside poses either side of a span point, the lamp head reaching out over the street. */
const kerbLampPoses = (edge: StreetEdge, p: SpanPoint, side: 1 | -1): readonly PropPose[] =>
  [0, 1, -1, 2, -2].flatMap((along) =>
    [0.8, 1.4, 2.2, 3.2].map((clear) => {
      const off = (edge.width * 0.5 + clear) * side;
      const at: Xz = [
        p.at[0] - p.dir[1] * off + along * p.dir[0],
        p.at[1] + p.dir[0] * off + along * p.dir[1],
      ];
      return { at, facingDeg: towardDeg(at, p.at) };
    }),
  );

/**
 * Lamps every 10-12 m along each settlement street, alternating kerbs, so a lit village reads
 * as lit between its junctions too. Spots a street or plaza lamp already covers are skipped.
 */
export const lightStreets = (ctx: DressingCtx): void => {
  const asset = streetLampAsset(ctx);
  let seq = 0;
  for (const edge of ctx.village.streetGraph.edges) {
    const [x0, z0] = edge.points[0]!;
    const pitch = STREET_LAMP_PITCH_M + hash2d(x0, z0, 587) * STREET_LAMP_JITTER_M;
    spanPoints(edge.points, pitch).forEach((p, i) => {
      if (isLampCovered(ctx.clearance, p.at)) return;
      const side: 1 | -1 = i % 2 === 0 ? 1 : -1;
      seq += 1;
      placeProp(ctx, { id: `lantern_span_${seq}`, asset, optional: true }, [
        ...kerbLampPoses(edge, p, side),
        ...kerbLampPoses(edge, p, side === 1 ? -1 : 1),
      ]);
    });
  }
};
