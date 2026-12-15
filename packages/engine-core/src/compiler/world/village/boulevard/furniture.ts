import { failWorldLayout } from '../../../../project/world/parseSpec';
import type {
  WorldBoulevardMedian,
  WorldBoulevardSpec,
} from '../../../../project/world/boulevard/contract';
import type {
  BoulevardCrossing,
  BoulevardFurnitureKind,
  BoulevardFurnitureSlot,
  BoulevardSide,
  BoulevardTreePit,
} from './contract';
import { worldPoint, type AxisFrame } from './frame';
import type { PlacementResolver } from '../../placement';
import type { PlacementGeometry } from '../../placementShape';

interface OccupiedSpan {
  readonly side: BoulevardSide;
  readonly minStation: number;
  readonly maxStation: number;
}

const FURNITURE_CENTER_FROM_CURB = 1.4;
const TREE_PIT_SIZE = 1.2;
const CROSSING_CLEAR_HALF = 6.0;
const SLOT_CLEARANCE_MARGIN = 0.25;
const SIGNAL_HALF_LENGTH = 0.35;
const SIGNAL_CLEARANCE_GAP = 0.15;
const SIGNAL_OFFSET_FROM_CROSSING =
  CROSSING_CLEAR_HALF + SIGNAL_HALF_LENGTH + SLOT_CLEARANCE_MARGIN + SIGNAL_CLEARANCE_GAP;
const BOLLARD_HALF_LENGTH = 0.2;
const BOLLARD_CLEARANCE_GAP = 0.15;
const BOLLARD_OFFSET_FROM_CROSSING =
  SIGNAL_OFFSET_FROM_CROSSING +
  SIGNAL_HALF_LENGTH +
  SLOT_CLEARANCE_MARGIN +
  BOLLARD_HALF_LENGTH +
  SLOT_CLEARANCE_MARGIN +
  BOLLARD_CLEARANCE_GAP;

export type CrossingSignals = {
  readonly distance: number;
  readonly signalAnchors: BoulevardCrossing['signalAnchors'];
};

const isStationClear = (
  side: BoulevardSide,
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

interface SlotContext {
  readonly file: string;
  readonly span: WorldBoulevardSpec['span'];
  readonly frame: AxisFrame;
  readonly resolver: PlacementResolver;
  readonly crossings: readonly number[];
  readonly furnOffset: number;
  readonly occupied: OccupiedSpan[];
  readonly slots: BoulevardFurnitureSlot[];
}

export const boulevardGeometry = (length: number, width: number): PlacementGeometry => ({
  footprint: [length, width],
  pivot: [0, 0, 0],
  height: 1,
});
export const boulevardFacing = ({ axis }: Pick<AxisFrame, 'axis'>) =>
  (Math.atan2(-axis[1], axis[0]) * 180) / Math.PI;

const claimSite = (
  ctx: SlotContext,
  id: string,
  side: BoulevardSide,
  target: number,
  halfLength: number,
  halfWidth: number,
  shifts: readonly number[],
) => {
  const sign = side === 'right' ? 1 : -1;
  const frame = ctx.frame;
  const geometry = boulevardGeometry(halfLength * 2, halfWidth * 2);
  for (const shift of shifts) {
    const at = worldPoint(frame, target + shift, sign * ctx.furnOffset);
    const box = ctx.resolver.ground(at, boulevardFacing(frame), geometry);
    const dx = box.position[0] - frame.from[0],
      dz = box.position[2] - frame.from[1];
    const station = dx * frame.axis[0] + dz * frame.axis[1];
    const offset = dx * frame.right[0] + dz * frame.right[1];
    const half = halfLength + SLOT_CLEARANCE_MARGIN;
    if (!isStationClear(side, station, half, frame.length, ctx.crossings, ctx.occupied)) continue;
    if (ctx.resolver.reserveGround(id, box, geometry)) continue;
    ctx.occupied.push({ side, minStation: station - half, maxStation: station + half });
    return { id, side, station, offset, position: box.position };
  }
  return undefined;
};
const tryPlaceSlot = (
  ctx: SlotContext,
  kind: BoulevardFurnitureKind,
  side: BoulevardSide,
  station: number,
  halfLength: number,
  halfWidth: number,
): BoulevardFurnitureSlot | undefined => {
  const site = claimSite(
    ctx,
    `${kind}_${side}_${ctx.slots.length}`,
    side,
    station,
    halfLength,
    halfWidth,
    [0, 1, -1, 2, -2],
  );
  if (!site) return undefined;
  const slot: BoulevardFurnitureSlot = { ...site, kind, halfLength, halfWidth };
  ctx.slots.push(slot);
  return slot;
};

const requireSignal = (
  ctx: SlotContext,
  name: string,
  crossing: number,
  side: BoulevardSide,
): BoulevardFurnitureSlot => {
  const offset = side === 'right' ? -SIGNAL_OFFSET_FROM_CROSSING : SIGNAL_OFFSET_FROM_CROSSING;
  const slot = tryPlaceSlot(ctx, 'signal', side, crossing + offset, SIGNAL_HALF_LENGTH, 0.35);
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

const placeCrossingFurniture = (ctx: SlotContext, name: string): readonly CrossingSignals[] =>
  ctx.crossings
    .map((station) => {
      const right = requireSignal(ctx, name, station, 'right');
      const left = requireSignal(ctx, name, station, 'left');
      return { left, right, station };
    })
    .map(({ station, left, right }): CrossingSignals => {
      tryPlaceSlot(ctx, 'ped_signal', 'right', left.station, 0.3, 0.3);
      tryPlaceSlot(ctx, 'ped_signal', 'left', right.station, 0.3, 0.3);
      tryPlaceSlot(
        ctx,
        'bollard',
        'right',
        station - BOLLARD_OFFSET_FROM_CROSSING,
        BOLLARD_HALF_LENGTH,
        BOLLARD_HALF_LENGTH,
      );
      tryPlaceSlot(
        ctx,
        'bollard',
        'left',
        station + BOLLARD_OFFSET_FROM_CROSSING,
        BOLLARD_HALF_LENGTH,
        BOLLARD_HALF_LENGTH,
      );
      return { distance: station, signalAnchors: [left.position, right.position] };
    });

const placeTransitFurniture = (ctx: SlotContext, seed: number): void => {
  const len = ctx.frame.length;
  if (len < 60) return;
  const primarySide: BoulevardSide = (Math.abs(seed) & 1) === 0 ? 'right' : 'left';
  const otherSide: BoulevardSide = primarySide === 'right' ? 'left' : 'right';
  tryPlaceSlot(ctx, 'bus_stop', primarySide, len * 0.25, 2.4, 0.6);
  tryPlaceSlot(ctx, 'bus_stop', otherSide, len * 0.75, 2.4, 0.6);
  if (len >= 160) tryPlaceSlot(ctx, 'subway_exit', primarySide, len * 0.5, 3.0, 0.65);
};

const placeTreePitsAndBayFurniture = (
  ctx: SlotContext,
  treePitch: number,
  medianKind: WorldBoulevardMedian,
): readonly BoulevardTreePit[] => {
  const pits: BoulevardTreePit[] = [];

  const pitHalf = TREE_PIT_SIZE * 0.5;
  const sides: readonly BoulevardSide[] = ['left', 'right'];
  for (const side of sides) {
    let bay = 0;
    for (let s = treePitch * 0.5; s <= ctx.frame.length - treePitch * 0.5; s += treePitch) {
      const site = claimSite(ctx, `tree_${side}_${pits.length}`, side, s, pitHalf, pitHalf, [0]);
      if (site) pits.push({ ...site, size: TREE_PIT_SIZE });
      const mid = s + treePitch * 0.5;
      if (bay % 2 === 0) tryPlaceSlot(ctx, 'lamp', side, mid, 0.35, 0.35);
      else if (bay % 4 === 1) tryPlaceSlot(ctx, 'bench', side, mid, 0.9, 0.45);
      else if (medianKind === 'guardrail') tryPlaceSlot(ctx, 'guardrail', side, mid, 1.2, 0.2);
      bay += 1;
    }
  }
  return pits;
};

/**
 * Allocates sidewalk furniture-band slots in priority order: crossing signals and bollards,
 * transit stops, then tree pits with alternating bay furniture. Earlier slots claim stations first.
 */
export const placeBoulevardFurniture = (
  frame: AxisFrame,
  resolver: PlacementResolver,
  spec: Pick<WorldBoulevardSpec, 'span' | 'name' | 'crossings' | 'treePitch' | 'median'>,
  curbOffset: number,
  seed: number,
  file: string,
): {
  readonly crossingSignals: readonly CrossingSignals[];
  readonly treePits: readonly BoulevardTreePit[];
  readonly slots: readonly BoulevardFurnitureSlot[];
} => {
  const ctx: SlotContext = {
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
  const treePits = placeTreePitsAndBayFurniture(ctx, spec.treePitch, spec.median);
  return { crossingSignals, treePits, slots: ctx.slots };
};
