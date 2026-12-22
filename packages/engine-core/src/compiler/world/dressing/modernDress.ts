import type { Request } from './kits';
import { streetZone } from '../../../../../library/sdk/language/world';
import { ground, zoneItems, mountSite, street } from './selection';
import type { WorldCompiledLane } from '../contract';
import { hash2d } from '../../../math/noise';
import type { Xz } from '../village/contract';
import { frontFaces } from '../village/facade';
import { urbanJunctions, JUNCTION_PAD as pad, type UrbanJunctions } from '../village/junctions';
import { submitPoleCandidates, type DressingCtx, type PropPose } from '../village/propSite';
import { nominalRoutePitchM } from '../streetOccupancy';
import { anchorPoses, yardPoint, type BuildingYard, type YardAnchor } from '../village/yardAnchors';
import { worldLod0ColumnGrid } from '../columnGrid';
import { sampleEdgeCadence } from '../edgeCadence';
import * as road from '../village/modernLane';
type LaneSample = road.LaneSample;
type Margin = Parameters<UrbanJunctions['near']>[2];
import { type AcceptedPole, mountUtilityWireSpan } from './overhead';

type Junction = UrbanJunctions['ordered'][number];
function* signalCells(ix: Junction, width: number, [ux, uz]: Xz): Iterable<PropPose> {
  const [x, z] = ix.node.pos;
  for (const d of [2.8, 3.4, 4.1]) {
    const along = ix.boxHalf + d;
    for (const side of sides)
      for (const extra of [0.85, 1.25, 1.7]) {
        const lat = (width / 2 + extra) * side;
        const at: Xz = [x + ux * along - uz * lat, z + uz * along + ux * lat];
        yield { at, facingDeg: road.dirDeg(uz * side, -ux * side) };
      }
  }
}
type City = { ctx: DressingCtx; junctions: UrbanJunctions };

const optional = { optional: true } as const;
const signals = ({ ctx, junctions }: City) => {
  const item = street(ctx, 'junction');
  if (!item) return;
  let seq = 0;
  for (const ix of junctions.ordered) {
    if (
      ix.branches.length < 3 &&
      !ix.branches.some((b) => ['avenue', 'ring'].includes(b.edge.rank))
    )
      continue;
    const place = ground(ctx, item, optional);
    let remaining = ctx.village.dressing === 'low' ? 2 : 4;
    for (const { edge, dir } of ix.branches) {
      if (!remaining) break;
      if (place('traffic_signal_' + ++seq, signalCells(ix, edge.width, dir))) remaining--;
    }
  }
};

const shifted = (s: LaneSample, d: number): LaneSample => ({
  ...s,
  at: [s.at[0] + s.dir[0] * d, s.at[1] + s.dir[1] * d],
});
const nearMiddle = (s: LaneSample, d: number) =>
  s.totalLen >= 10 && Math.abs(s.dist - s.totalLen * 0.5) <= d;
const sides = [1, -1] as const;
type Side = (typeof sides)[number];
const curb = (ctx: DressingCtx, width: number, item: Request | undefined, along = false) => {
  if (!item) return;
  const { asset } = item;
  const depth =
    item.at === 'grove' ? road.STREET_CROWN_M : ctx.clearance.fixtures[asset]!.half[along ? 0 : 1];
  const place = ground(ctx, item, optional);
  return (id: string, s: LaneSample, side?: Side) => {
    const poses = (side ? [side] : sides).flatMap((dir) =>
      road.curbPoses(s, width, depth, dir, along),
    );
    return place(id, poses);
  };
};

function* samples(city: City, lane: WorldCompiledLane, pitch: number, pad: Margin) {
  for (const [i, s] of sampleEdgeCadence(lane.points, {
    stepM: pitch,
    phaseM: pitch * 0.5,
    minFraction: 0.6,
    canonicalize: false,
    ownerId: lane.id,
  }).entries())
    if (!city.junctions.near(...s.at, pad)) yield { i, s };
}
const lampCells = (junctions: UrbanJunctions, pad: Margin, depth: number, step: number) => {
  const offsets = [0, step, -step, 2 * step, -2 * step];
  return (s: LaneSample, width: number) =>
    offsets.flatMap((d) => {
      const p = shifted(s, d);
      if (junctions.near(...p.at, pad)) return [];
      return sides.flatMap((side) => road.curbPoses(p, width, depth, side));
    });
};
const lamps = (city: City, item: Request, main: boolean) => {
  const { ctx, junctions } = city;
  const { step } = worldLod0ColumnGrid(ctx.env);

  const depth = ctx.clearance.fixtures[item.asset]!.half[1];
  const margin = main ? pad.arterial : pad.secondary;
  const prefix = (main ? 'arterial_' : 'side_') + item.asset + '_';
  const candidates = lampCells(junctions, margin, depth, step);
  let seq = 0;
  for (const lane of ctx.lanes.filter(main ? road.isArterialLane : road.isSecondaryOrAlley)) {
    const pitch = nominalRoutePitchM(lane.rank ?? 'avenue');
    for (const { s } of samples(city, lane, pitch, margin)) {
      if (main && nearMiddle(s, 3.5)) continue;
      const poses = candidates(s, lane.width);
      if (!poses.length) continue;
      seq += 1;
      submitPoleCandidates(ctx, { id: prefix + seq, asset: item.asset, optional: true }, poses, {
        zoneKind: 'route',
        routeDistanceM: s.dist,
      });
    }
  }
};
const boulevards = (city: City) => {
  const { ctx } = city;
  const pitch = { high: 4.8, medium: 5.8, low: 8.5 }[ctx.village.dressing];
  const tree = street(ctx, 'grove'),
    post = street(ctx, 'gate');
  let seq = 0,
    bus = 0;
  for (const lane of ctx.lanes.filter(road.isArterialLane)) {
    const { width } = lane;
    const stop = curb(ctx, width, street(ctx, 'midpoint'));
    const bin = curb(ctx, width, street(ctx, 'verge'));
    const pair = [tree, post]
      .filter((item) => item !== undefined)
      .map((item) => ({ asset: item.asset, stand: curb(ctx, width, item)! }));
    let needsStop = ctx.village.dressing !== 'low';
    for (const { i, s } of samples(city, lane, pitch, pad.arterial)) {
      if (needsStop && nearMiddle(s, pitch)) {
        const id = 'bus_shelter_' + ++bus;
        const side = sides.find((dir) => stop?.(id, s, dir));
        if (side) {
          bin?.('urban_trash_bin_bus_' + bus, shifted(s, 2.1), side);
          needsStop = false;
          continue;
        }
      }
      sides.forEach((side, j) => {
        if (!pair.length) return;
        const { asset, stand } = pair[(i + j) % pair.length]!;
        stand('arterial_' + asset + '_' + ++seq, s, side);
      });
    }
  }
};
const alleys = (city: City) => {
  const { ctx } = city;
  const pitch = { high: 6.5, medium: 8, low: 11 }[ctx.village.dressing];
  let poles = 0,
    wires = 0,
    bins = 0;
  for (const lane of ctx.lanes.filter(road.isSecondaryOrAlley)) {
    const pole = curb(ctx, lane.width, street(ctx, 'cable'), true);
    const bin = curb(ctx, lane.width, street(ctx, 'verge'));
    const chain: AcceptedPole[] = [];
    for (const { i, s } of samples(city, lane, pitch, pad.secondary)) {
      if (!pole?.('utility_pole_' + ++poles, s)) continue;
      const [x, y, z] = ctx.props.at(-1)!.position;
      chain.push({ at: [x, z], y });
      if (ctx.village.dressing !== 'low' && i % 2 === 0)
        bin?.('urban_trash_bin_alley_' + ++bins, s, -1);
    }
    for (let i = 1; i < chain.length; i++)
      mountUtilityWireSpan(ctx, chain[i - 1]!, chain[i]!, 'utility_wire_' + ++wires);
  }
};
const mountUrbanStorefrontSigns = (ctx: DressingCtx, yard: BuildingYard, flip: 1 | -1): void => {
  const { placement: p, structureRef } = yard.entry;
  const alias = p.alias;
  if (!structureRef) return;
  const mount = (item: Request | undefined, prefix: string, target: number, dy = 0) => {
    if (!item) return;
    const spec = ctx.clearance.fixtures[item.asset]!;
    const faces = frontFaces(structureRef, spec.mountHeightM![1] + dy, target);
    const cells = faces
      .filter(([x]) => item.at !== 'door' || Math.abs(x - target) <= spec.half[0])
      .map(([x, z]) => ({ at: yardPoint(yard, x, z + spec.half[1]), facingDeg: p.facingDeg }));
    return mountSite(ctx, item)(cells, () => prefix + alias, { levelY: p.position[1] + dy });
  };
  const door = street(ctx, 'door'),
    sign = street(ctx, 'sign');
  const awning = mount(door, 'shop_awning_', yard.doorX);
  const side = flip * yard.wall.x;
  mount(street(ctx, 'side'), 'neon_vert_', side);
  if (!sign) return;
  const fixtures = ctx.clearance.fixtures;
  const lift = door
    ? Math.ceil(fixtures[door.asset]!.mountHeightM![1]) - fixtures[sign.asset]!.mountHeightM![0]
    : 0;
  if (!awning || !mount(sign, 'neon_horiz_', -side, lift)) mount(sign, 'neon_horiz_', -side);
};
const dressUrbanYard = (ctx: DressingCtx, yard: BuildingYard): void => {
  const { alias, position, padElevation: levelY } = yard.entry.placement;
  const [x, , z] = position;
  const flip = hash2d(x, z, 701, 'decimeter') < 0.5 ? 1 : -1;
  const opp = flip === 1 ? -1 : 1;
  const stand = (at: Request['at'], prefix: string, ...anchors: [YardAnchor, Side][]) => {
    const item = street(ctx, at);
    if (!item) return;
    const half = ctx.clearance.fixtures[item.asset]!.half;
    const poses = anchors.flatMap(([key, dir]) => [...anchorPoses(yard, key, half, dir)]);
    const zone = at === 'front' ? 'paved' : 'ground';
    const place = ground(ctx, item, { levelY, optional: true, zone });
    place(prefix + alias, poses, undefined, item.count?.[0]);
  };
  mountUrbanStorefrontSigns(ctx, yard, flip);
  if (ctx.village.dressing !== 'low') {
    stand('front', 'cafe_table_', ['front', flip], ['side', flip]);
    stand('post', 'vending_', ['front', opp], ['side', flip]);
  }
  stand('wall', 'ac_unit_', ['side', flip], ['back', flip]);
  if (ctx.village.dressing === 'high') stand('wall', 'ac_unit_b_', ['back', opp], ['side', opp]);
  stand('back', 'alley_pipes_', ['side', opp], ['back', flip]);
  stand('corner', 'alley_dumpster_', ['back', flip], ['side', opp], ['yard', flip]);
};

const parking = (city: City) => {
  const { ctx } = city;
  const items = zoneItems(ctx, streetZone).filter((it) => it.at === 'parking');
  if (!items.length) return;
  let seq = 0;
  const pitch = ctx.village.dressing === 'high' ? 11.5 : 14.5;
  for (const lane of ctx.lanes) {
    if (lane.targetAlias !== undefined || lane.width < 3.4) continue;
    const slots = items.map((item) => ground(ctx, item, { zone: 'paved', optional: true }));
    for (const { i, s } of samples(city, lane, pitch, pad.vehicle)) {
      const slot = (seq + i) % slots.length;
      const { asset } = items[slot]!;
      const half = ctx.clearance.fixtures[asset]!.half[0];
      slots[slot]!(asset + '_' + ++seq, road.curbPoses(s, lane.width, half, i % 2 ? -1 : 1, true));
    }
  }
};
export const dressModernUrban = (ctx: DressingCtx, yards: readonly BuildingYard[]) => {
  const city = { ctx, junctions: urbanJunctions(ctx.village.streetGraph) };
  signals(city);
  // Sparse boulevards reserve tree pits before lamp fallbacks.
  const sparse = ctx.village.dressing === 'low';
  if (sparse) boulevards(city);
  const item = street(ctx, 'pole');
  if (item) {
    lamps(city, item, true);
    lamps(city, item, false);
  }
  if (!sparse) boulevards(city);
  alleys(city);
  if (!sparse) parking(city);
  for (const yard of yards) dressUrbanYard(ctx, yard);
};
