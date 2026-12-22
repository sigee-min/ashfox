import { failWorldLayout } from '../../../../project/world/parseSpec';
import type { WorldBoulevardSpec } from '../../../../project/world/boulevard/contract';
import type {
  BoulevardCrossing,
  BoulevardFurnitureKind,
  BoulevardFurnitureSlot,
  BoulevardSide,
  BoulevardTreePit,
} from './contract';
import { worldPoint, type AxisFrame } from './frame';
import { BOULEVARD_FURNITURE_KINDS } from './contract';
import { blockCentre } from '../../columnGrid';
import { columnLevel, type PlacementResolver } from '../../placement';
import { groundGeometry, reservePoi } from '../../placementFacts';
import { nominalRoutePitchM, type PoleCandidate } from '../../streetOccupancy';
import { TREE_SCALE_TIERS } from '../../treeCatalog';
import type { FixtureCatalog } from '../propCatalog';
import { reserveMeasuredSite } from '../../dressing/solveSite';
import { siteItems } from '../../dressing/selection';
import type { DressingKits, Request } from '../../dressing/kits';
import type { SettlementTheme } from '../../contract';
import type { Xz } from '../contract';

type Side = BoulevardFurnitureSlot['side'];
interface OccupiedSpan {
  readonly side: Side;
  readonly minStation: number;
  readonly maxStation: number;
}
const FURNITURE_CENTER_FROM_CURB = 1.4;
const TREE_PIT_SIZE = TREE_SCALE_TIERS.street.pitWidthM;
const CROSSING_CLEAR_HALF = 6;
const SLOT_CLEARANCE_MARGIN = 0.25;
const SIGNAL_GAP = 0.4;

export interface BoulevardDressing {
  readonly fixtures: FixtureCatalog;
  readonly kits: DressingKits;
  readonly theme: SettlementTheme;
}
const isStationClear = (
  side: Side,
  station: number,
  halfLen: number,
  length: number,
  crossings: readonly number[],
  occupied: readonly OccupiedSpan[],
): boolean => {
  const lo = station - halfLen;
  const hi = station + halfLen;
  if (lo < 1.0 || hi > length - 1.0) return false;
  for (const crossing of crossings) {
    if (hi > crossing - CROSSING_CLEAR_HALF && lo < crossing + CROSSING_CLEAR_HALF) return false;
  }
  for (const occ of occupied) {
    if (occ.side === side && hi > occ.minStation && lo < occ.maxStation) return false;
  }
  return true;
};

interface SlotContext extends BoulevardDressing {
  readonly name: string;
  readonly curb: number;
  readonly outer: number;
  readonly median: number;
  readonly used: Map<Request, Xz[]>;
  readonly requests: readonly Request[];
  readonly file: string;
  readonly span: WorldBoulevardSpec['span'];
  readonly frame: AxisFrame;
  readonly resolver: PlacementResolver;
  readonly crossings: readonly number[];
  readonly furnOffset: number;
  readonly occupied: OccupiedSpan[];
  readonly slots: BoulevardFurnitureSlot[];
}

const measure = (frame: AxisFrame, position: BoulevardTreePit['position']) => {
  const dx = position[0] - frame.from[0],
    dz = position[2] - frame.from[1];
  return {
    station: dx * frame.axis[0] + dz * frame.axis[1],
    offset: dx * frame.right[0] + dz * frame.right[1],
    position,
  };
};

const clear = (
  ctx: SlotContext,
  side: Side,
  site: ReturnType<typeof measure>,
  length: number,
  width: number,
) => {
  const lateral = Math.abs(site.offset);
  const inside =
    side === 'median'
      ? lateral + width <= ctx.median
      : lateral - width >= ctx.curb && lateral + width <= ctx.outer;
  return (
    inside &&
    isStationClear(
      side,
      site.station,
      length + SLOT_CLEARANCE_MARGIN,
      ctx.frame.length,
      ctx.crossings,
      ctx.occupied,
    )
  );
};

const occupy = (ctx: SlotContext, side: Side, station: number, length: number) => {
  const half = length + SLOT_CLEARANCE_MARGIN;
  ctx.occupied.push({ side, minStation: station - half, maxStation: station + half });
};

const requestFor = (ctx: SlotContext, kind: BoulevardFurnitureKind, index = 0) => {
  const choices = ctx.requests.filter((i) => i.role === kind);
  return (
    choices[index % choices.length] ??
    failWorldLayout(ctx.file, ctx.span, 'a matching kerb request', kind)
  );
};

const tryPlaceSlot = (
  ctx: SlotContext,
  kind: BoulevardFurnitureKind,
  side: Side,
  target: number,
  index = 0,
): BoulevardFurnitureSlot | undefined => {
  const request = requestFor(ctx, kind, index);
  const { asset } = request;
  const [halfLength, halfWidth] = ctx.fixtures[asset]!.half;
  const geometry = groundGeometry(ctx.fixtures, asset, 1);
  const { axis } = ctx.frame;
  const facingDeg = (Math.atan2(-axis[1], axis[0]) * 180) / Math.PI + (side === 'right' ? 180 : 0);
  const offset = side === 'median' ? 0 : side === 'right' ? ctx.furnOffset : -ctx.furnOffset;
  const used = ctx.used.get(request) ?? [];
  ctx.used.set(request, used);
  const id = kind + '_' + side + '_' + ctx.slots.length;
  for (const shift of [0, 1, -1, 2, -2]) {
    const at = worldPoint(ctx.frame, target + shift, offset);
    const { position } = ctx.resolver.ground(at, facingDeg, geometry);
    const site = measure(ctx.frame, position);
    if (!clear(ctx, side, site, halfLength, halfWidth)) continue;
    const prop = { asset, name: ctx.name + '/' + id, position, facingDeg, scale: 1 };
    if (reserveMeasuredSite(request, used, prop, ctx.resolver, ctx.fixtures)) continue;
    occupy(ctx, side, site.station, halfLength);
    const slot = { ...site, prop, id, kind, side, halfLength, halfWidth };
    ctx.slots.push(slot);
    return slot;
  }
  return undefined;
};

const requireSignal = (
  ctx: SlotContext,
  name: string,
  crossing: number,
  side: BoulevardSide,
): BoulevardFurnitureSlot => {
  const distance =
    CROSSING_CLEAR_HALF + ctx.fixtures[requestFor(ctx, 'signal').asset]!.half[0] + SIGNAL_GAP;
  const offset = side === 'right' ? -distance : distance;
  const slot = tryPlaceSlot(ctx, 'signal', side, crossing + offset);
  if (!slot) {
    return failWorldLayout(
      ctx.file,
      ctx.span,
      'clear space for both vehicle signals',
      `Boulevard ${name} crossing at ${crossing} cannot place the ${side} vehicle signal.`,
    );
  }
  return slot;
};

const placeCrossingFurniture = (
  ctx: SlotContext,
  name: string,
): readonly BoulevardCrossing['signalAnchors'][] =>
  ctx.crossings
    .map((station) => {
      const right = requireSignal(ctx, name, station, 'right');
      const left = requireSignal(ctx, name, station, 'left');
      return { left, right };
    })
    .map(({ left, right }): BoulevardCrossing['signalAnchors'] => {
      tryPlaceSlot(ctx, 'ped_signal', 'right', left.station);
      tryPlaceSlot(ctx, 'ped_signal', 'left', right.station);
      const gap =
        ctx.fixtures[requestFor(ctx, 'bollard').asset]!.half[0] +
        SLOT_CLEARANCE_MARGIN +
        SIGNAL_GAP;
      tryPlaceSlot(ctx, 'bollard', 'right', right.station - right.halfLength - gap);
      tryPlaceSlot(ctx, 'bollard', 'left', left.station + left.halfLength + gap);
      return [left.position, right.position];
    });

const placeTransitFurniture = (ctx: SlotContext, seed: number): void => {
  const len = ctx.frame.length;
  if (len < 60) return;
  const primarySide: BoulevardSide = (Math.abs(seed) & 1) === 0 ? 'right' : 'left';
  const otherSide: BoulevardSide = primarySide === 'right' ? 'left' : 'right';
  tryPlaceSlot(ctx, 'bus_stop', primarySide, len * 0.25);
  tryPlaceSlot(ctx, 'bus_stop', otherSide, len * 0.75);
  if (len >= 160) tryPlaceSlot(ctx, 'subway_exit', primarySide, len * 0.5);
};

const placeMedian = (ctx: SlotContext) => {
  const row = ctx.requests.find((item) => item.at === 'row');
  const kind = BOULEVARD_FURNITURE_KINDS.find((value) => value === row?.role);
  if (!kind || !row?.spacing)
    return failWorldLayout(ctx.file, ctx.span, 'a typed median row with spacing', ctx.name);
  const pitch = row.spacing;
  for (let s = pitch / 2; s < ctx.frame.length; s += pitch) tryPlaceSlot(ctx, kind, 'median', s);
};
const placeBoulevardLamps = (ctx: SlotContext, treePitch: number): void => {
  const pitch = Math.max(nominalRoutePitchM('boulevard'), treePitch);
  const { axis } = ctx.frame;
  interface LampCandidate extends PoleCandidate {
    readonly side: Side;
    readonly station: number;
    readonly offset: number;
    readonly position: BoulevardTreePit['position'];
    readonly facingDeg: number;
    readonly halfLength: number;
    readonly halfWidth: number;
    readonly prop: BoulevardFurnitureSlot['prop'];
  }
  const candidates: LampCandidate[] = [];
  let seq = 0;
  for (const side of ['left', 'right'] as const) {
    const facingDeg =
      (Math.atan2(-axis[1], axis[0]) * 180) / Math.PI + (side === 'right' ? 180 : 0);
    const offset = side === 'right' ? ctx.furnOffset : -ctx.furnOffset;
    let bay = 0;
    for (let s = pitch / 2; s <= ctx.frame.length - pitch / 2; s += pitch) {
      const request = requestFor(ctx, 'lamp', bay++);
      const { asset } = request;
      const [halfLength, halfWidth] = ctx.fixtures[asset]!.half;
      const geometry = groundGeometry(ctx.fixtures, asset, 1);
      const id = `lamp_${side}_${seq++}`;
      for (const [shiftIdx, shift] of [0, 1, -1, 2, -2].entries()) {
        const at = worldPoint(ctx.frame, s + shift, offset);
        const { position } = ctx.resolver.ground(at, facingDeg, geometry);
        const site = measure(ctx.frame, position);
        if (!clear(ctx, side, site, halfLength, halfWidth)) continue;
        const prop = { asset, name: ctx.name + '/' + id, position, facingDeg, scale: 1 };
        candidates.push({
          id: `${ctx.name}/${id}#${shiftIdx}`,
          slotId: `${ctx.name}/${id}`,
          asset,
          poleClass: 'emitter',
          origin: 'generated',
          zoneKind: 'route',
          x: position[0],
          z: position[2],
          routeDistanceM: s,
          ...(request.spacing ? { minSpacingM: request.spacing } : {}),
          source: { file: ctx.file, label: prop.name, span: ctx.span },
          side,
          station: site.station,
          offset: site.offset,
          position,
          facingDeg,
          halfLength,
          halfWidth,
          prop,
        });
      }
    }
  }
  ctx.resolver.streetOccupancy.arbitrate(candidates, (cand) => {
    if (!clear(ctx, cand.side, cand, cand.halfLength, cand.halfWidth)) return false;
    if (reservePoi(ctx.resolver, ctx.fixtures, cand.prop)) return false;
    occupy(ctx, cand.side, cand.station, cand.halfLength);
    ctx.slots.push({
      station: cand.station,
      offset: cand.offset,
      position: cand.position,
      prop: cand.prop,
      id: cand.slotId!.split('/').at(-1)!,
      kind: 'lamp',
      side: cand.side,
      halfLength: cand.halfLength,
      halfWidth: cand.halfWidth,
    });
    return true;
  });
};

const placeTreePitsAndBayFurniture = (
  ctx: SlotContext,
  treePitch: number,
): readonly BoulevardTreePit[] => {
  const pits: BoulevardTreePit[] = [];
  const half = TREE_PIT_SIZE / 2;
  for (const side of ['left', 'right'] as const) {
    let bay = 0;
    for (let s = treePitch / 2; s <= ctx.frame.length - treePitch / 2; s += treePitch) {
      const at = worldPoint(ctx.frame, s, side === 'right' ? ctx.furnOffset : -ctx.furnOffset);
      const [x, z] = blockCentre(ctx.resolver.terrain, at);
      const site = measure(ctx.frame, [x, columnLevel(ctx.resolver.terrain, x, z), z]);
      if (clear(ctx, side, site, half, half)) {
        occupy(ctx, side, site.station, half);
        pits.push({ ...site, id: 'tree_' + side + '_' + pits.length, side, size: TREE_PIT_SIZE });
      }
      if (bay % 4 === 1) tryPlaceSlot(ctx, 'bench', side, s + treePitch / 2);
      bay++;
    }
  }
  placeBoulevardLamps(ctx, treePitch);
  return pits;
};

/**
 * Allocates sidewalk furniture-band slots in priority order: crossing signals and bollards,
 * transit stops, then tree pits with alternating bay furniture. Earlier slots claim stations first.
 */
export const placeBoulevardFurniture = (
  frame: AxisFrame,
  resolver: PlacementResolver,
  spec: WorldBoulevardSpec,
  curbOffset: number,
  seed: number,
  file: string,
  dressing: BoulevardDressing,
): {
  readonly crossingSignals: readonly BoulevardCrossing['signalAnchors'][];
  readonly treePits: readonly BoulevardTreePit[];
  readonly slots: readonly BoulevardFurnitureSlot[];
} => {
  const ctx: SlotContext = {
    ...dressing,
    requests: siteItems(
      dressing.kits,
      dressing.theme.dressing,
      'kerb',
      ['boulevard', dressing.theme.tag, spec.median],
      frame.from,
      { measured: true },
    ),
    used: new Map(),
    name: spec.name,
    curb: curbOffset,
    outer: curbOffset + spec.sidewalkWidth,
    median: spec.medianWidth / 2,
    file,
    span: spec.span,
    frame,
    resolver,
    crossings: spec.crossings,
    furnOffset: curbOffset + FURNITURE_CENTER_FROM_CURB,
    occupied: [],
    slots: [],
  };
  const crossingSignals = placeCrossingFurniture(ctx, spec.name);
  placeTransitFurniture(ctx, seed);
  placeMedian(ctx);
  const treePits = placeTreePitsAndBayFurniture(ctx, spec.treePitch);
  return { crossingSignals, treePits, slots: ctx.slots };
};
