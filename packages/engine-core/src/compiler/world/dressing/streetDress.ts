import { sampleEdgeCadence } from '../edgeCadence';
import { dirDeg } from '../village/modernLane';
import type { Request } from './kits';

import { streetZone } from '../../../../../library/sdk/language/world';
import { ground, zoneItems, street } from './selection';
import { TREE_SCALE_TIERS } from '../treeCatalog';
import { nominalRoutePitchM } from '../streetOccupancy';
import { snapCardinalDeg, type StreetEdge, type Xz } from '../village/contract';
import { plazaRing } from '../village/plazaRing';
import { submitPoleCandidates, type DressingCtx, type PropPose } from '../village/propSite';
import { stampVillageTrees, type VillageTreeSite } from '../village/villageTrees';

export { dressModernUrban } from './modernDress';

const towardDeg = (a: Xz, b: Xz) => dirDeg(b[0] - a[0], b[1] - a[1]);
const plaza = (ctx: DressingCtx, at: Request['at'], tags: string[] = []) =>
  zoneItems(ctx, 'plaza', tags).filter((i) => i.at === at);

export const placeCenterpiece = (ctx: DressingCtx) => {
  const { center, plazaCenter, mainAxisDeg } = ctx.village;
  if (center === 'none') return;
  const items = plaza(ctx, 'center', [center]);
  const zone = 'center';
  if (items.length === 2) {
    for (const side of [-1, 1]) {
      const rad = ((mainAxisDeg + 90 * side) * Math.PI) / 180;
      const at: Xz = [plazaCenter[0] + Math.sin(rad) * 3.6, plazaCenter[1] + Math.cos(rad) * 3.6];
      const n = side > 0 ? 1 : 2;
      ground(ctx, items[n - 1]!, { zone })('center_stall_' + n, [
        { at, facingDeg: towardDeg(at, plazaCenter) },
      ]);
    }
  } else if (items[0]) {
    const id = 'center_' + ctx.clearance.fixtures[items[0].asset]!.kind;
    ground(ctx, items[0], { zone })(id, [{ at: plazaCenter, facingDeg: mainAxisDeg }]);
  }
};

const withSnap = (p: PropPose) => [p, { ...p, facingDeg: snapCardinalDeg(p.facingDeg) }];
const fillRing = (
  ctx: DressingCtx,
  slot: Request['at'],
  prefix: string,
  n: number,
  turns: number[],
  offsets: number[],
) => {
  const { plazaRadius, plazaCenter, parcels } = ctx.village;
  const face = (at: Xz) => ({ at, facingDeg: towardDeg(at, plazaCenter) });

  const radii = offsets.map((d) => plazaRadius + d);
  const tags = slot === 'row' ? parcels.map((p) => p.districtRole) : [];
  const items =
    slot === 'pole'
      ? zoneItems(ctx, streetZone).filter((item) => item.at === slot)
      : plaza(ctx, slot, tags);
  const places = items.map((item) =>
    ground(ctx, item, { zone: 'paved', optional: slot === 'edge' ? true : undefined }),
  );
  if (!places.length) return;
  const count = items[0]!.count?.[0] ?? n;
  const fixed = slot === 'row' || slot === 'post';
  const stride = fixed ? 2 : 1;
  const divisions = fixed ? 4 : count;
  const cardinal = slot === 'ring' || slot === 'row';
  for (let i = 0; i < count; i++) {
    const cells = turns.flatMap((t) =>
      plazaRing(ctx.village, i * stride + t, divisions, radii, face),
    );
    const poses = cardinal ? cells.flatMap(withSnap) : cells;
    places[i % places.length]!(prefix ? prefix + (i + 1) : items[0]!.asset, poses);
  }
};

export const dressPlaza = (ctx: DressingCtx, trees: readonly VillageTreeSite[]) => {
  const { dressing, theme, propDensity, plazaRadius } = ctx.village;
  const modern = theme.features.street_furniture;
  const { maxSpreadM, pitWidthM } = TREE_SCALE_TIERS.street;
  // Give street crowns priority over lamps on compact rims.
  const defer = modern && dressing !== 'low' && plazaRadius <= 2 * maxSpreadM + pitWidthM;
  const ring = fillRing.bind(null, ctx);
  const density = propDensity ?? { low: 0, medium: 1, high: 2 }[dressing];
  const poles = Math.round(4 + density * 2);
  const lamps = () =>
    ring('pole', 'lantern_plaza_', poles, [0, 0.5, -0.5], [0.6, -0.4, 1.6, 2.6, -1.4, 3.6]);
  if (!defer) lamps();
  if (dressing === 'low') return;
  const slots = dressing === 'high' ? 4 : 2;
  ring('ring', 'bench_plaza_', slots, [0.25, 0.75], [-0.9, -1.6, -2.6, 0.5, 1.5, 2.5]);
  if (!defer) stampVillageTrees(ctx, 'plaza', trees);
  if (modern) ring('edge', 'planter_plaza_', slots, [0.5], [-0.8, 0.2]);
  else {
    ring('post', '', 1, [0.75, 1.75, 2.75, 3.75], [-0.7, 0.3]);
    const rows = dressing === 'high' ? 3 : 1;
    ring('row', 'market_stall_', rows, [0.5, 1.5, 2.5, 3.5], [-1.6, -0.8, 0, 1, 2, 3]);
    if (dressing === 'high') ring('edge', 'planter_plaza_', 4, [0], [-3.2, -2.6, -2]);
  }
  if (defer) {
    stampVillageTrees(ctx, 'plaza', trees);
    lamps();
  }
};

function* beside(at: Xz, [dx, dz]: Xz, half: number, side: number, gateFacing?: number) {
  const gate = gateFacing !== undefined;
  const offsets = gate ? [2, 4, 6, 0] : [0, 1, -1, 2, -2];
  const gaps = gate ? [1, 1.8, 2.6] : [0.8, 1.4, 2.2, 3.2];
  const point = gate
    ? (d: number, r: number): Xz => [at[0] - dx * d - dz * r, at[1] - dz * d + dx * r]
    : (d: number, r: number): Xz => [at[0] - dz * r + d * dx, at[1] + dx * r + d * dz];
  for (const sign of [side, -side])
    for (const d of offsets)
      for (const gap of gaps) {
        const pos = point(d, (half + gap) * sign);
        yield { at: pos, facingDeg: gateFacing ?? towardDeg(pos, at) };
      }
}
export const dressGates = (ctx: DressingCtx) => {
  const { streetGraph, dressing, plazaCenter } = ctx.village;
  streetGraph.gates.forEach((gate, i) => {
    const { pos, dir, roadWidth } = gate;
    const cells = (side: number) =>
      beside(pos, dir, roadWidth / 2, side, towardDeg(plazaCenter, pos));
    const gateItem = street(ctx, 'gate');
    if (gateItem) ground(ctx, gateItem)('signpost_' + (i + 1), cells(1));
    const lamp = street(ctx, 'pole');
    if (dressing === 'high' && lamp) {
      submitPoleCandidates(ctx, { id: 'lantern_gate_' + (i + 1), asset: lamp.asset }, cells(-1), {
        zoneKind: 'landing',
        zoneId: `landing:${ctx.village.name}:${gate.id}`,
        zoneCenter: pos,
        zoneRadiusM: roadWidth * 0.5 + 3,
        routeDistanceM: i,
      });
    }
  });
};
/** Ring poses around a street end, each looking back at the corner it lights. */
const junctionLampPoses = (edge: StreetEdge, at: Xz): readonly PropPose[] =>
  [edge.width * 0.5 + 0.8, edge.width * 0.5 + 1.8, edge.width + 2, edge.width + 3].flatMap((r) =>
    Array.from({ length: 12 }, (_, i): PropPose => {
      const ang = (i / 12) * Math.PI * 2;
      const spot: Xz = [at[0] + Math.sin(ang) * r, at[1] + Math.cos(ang) * r];
      return { at: spot, facingDeg: towardDeg(spot, at) };
    }),
  );

export const lightJunctions = (ctx: DressingCtx): void => {
  const { dressing, streetGraph } = ctx.village;
  if (dressing === 'low') return;
  const lamp = street(ctx, 'pole');
  if (!lamp) return;
  let seq = 0;
  for (const edge of streetGraph.edges) {
    const ends = [
      { id: edge.fromId, at: edge.points[0]! },
      { id: edge.toId, at: edge.points.at(-1)! },
    ] as const;
    for (const end of ends) {
      const zoneId = `junction:${ctx.village.name}:${end.id}`;
      submitPoleCandidates(
        ctx,
        { id: 'lantern_street_' + ++seq, asset: lamp.asset },
        junctionLampPoses(edge, end.at),
        {
          zoneKind: 'junction',
          zoneId,
          zoneCenter: end.at,
          zoneRadiusM: edge.width * 0.5 + 3,
          slotId: zoneId,
          routeDistanceM: 0,
        },
      );
    }
  }
};

export const lightStreets = (ctx: DressingCtx): void => {
  const lamp = street(ctx, 'pole');
  if (!lamp) return;
  let seq = 0;
  for (const edge of ctx.village.streetGraph.edges) {
    const pitch = nominalRoutePitchM(edge.rank);
    const points = edge.points.map(([x, z]) => [x, 0, z] as const);
    sampleEdgeCadence(points, {
      stepM: pitch,
      phaseM: pitch * 0.5,
      minFraction: 0.5,
      canonicalize: false,
      ownerId: edge.id,
    }).forEach(({ at, dir, dist }) => {
      submitPoleCandidates(
        ctx,
        { id: 'lantern_span_' + ++seq, asset: lamp.asset, optional: true },
        beside(at, dir, edge.width / 2, 1),
        {
          zoneKind: 'route',
          routeDistanceM: dist,
        },
      );
    });
  }
};
