import type { WorldBoulevardMedian } from '../../../../project/world/boulevard/contract';
import type {
  BoulevardCrossing,
  BoulevardFurnitureKind,
  BoulevardFurnitureSlot,
  BoulevardGradeSample,
  BoulevardSide,
  BoulevardTreePit,
} from './contract';
import { sampleBoulevardGradeY, worldPoint, type AxisFrame } from './frame';
import { CIVIL_REGIME_PROFILES } from '../regime';

interface OccupiedSpan {
  readonly side: BoulevardSide;
  readonly minStation: number;
  readonly maxStation: number;
}

export const FURNITURE_CENTER_FROM_CURB = 1.4;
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

/** Signal pole stations flanking a crossing, shared by crossing anchors and slot allocation. */
export const crossingSignalStations = (
  crossingStation: number,
  length: number,
): { readonly left: number; readonly right: number } => ({
  left: Math.min(length - 1, crossingStation + SIGNAL_OFFSET_FROM_CROSSING),
  right: Math.max(1, crossingStation - SIGNAL_OFFSET_FROM_CROSSING),
});

const isStationClear = (
  side: BoulevardSide,
  station: number,
  halfLen: number,
  length: number,
  crossings: readonly BoulevardCrossing[],
  occupied: readonly OccupiedSpan[],
): boolean => {
  const lo = station - halfLen;
  const hi = station + halfLen;
  if (lo < 1.0 || hi > length - 1.0) return false;
  for (const c of crossings) {
    if (hi > c.station - CROSSING_CLEAR_HALF && lo < c.station + CROSSING_CLEAR_HALF) return false;
  }
  for (const occ of occupied) {
    if (occ.side === side && hi > occ.minStation && lo < occ.maxStation) return false;
  }
  return true;
};

interface SlotContext {
  readonly frame: AxisFrame;
  readonly gradeProfile: readonly BoulevardGradeSample[];
  readonly crossings: readonly BoulevardCrossing[];
  readonly furnOffset: number;
  readonly occupied: OccupiedSpan[];
  readonly slots: BoulevardFurnitureSlot[];
}

const tryPlaceSlot = (
  ctx: SlotContext,
  kind: BoulevardFurnitureKind,
  side: BoulevardSide,
  station: number,
  halfLength: number,
  halfWidth: number,
): boolean => {
  if (
    !isStationClear(
      side,
      station,
      halfLength + SLOT_CLEARANCE_MARGIN,
      ctx.frame.length,
      ctx.crossings,
      ctx.occupied,
    )
  ) {
    return false;
  }
  const sign = side === 'right' ? 1 : -1;
  const offset = sign * ctx.furnOffset;
  const [wx, wz] = worldPoint(ctx.frame, station, offset);
  const y =
    sampleBoulevardGradeY(ctx.gradeProfile, station) +
    CIVIL_REGIME_PROFILES.modern_urban.curbHeightM;
  ctx.occupied.push({
    side,
    minStation: station - halfLength - SLOT_CLEARANCE_MARGIN,
    maxStation: station + halfLength + SLOT_CLEARANCE_MARGIN,
  });
  ctx.slots.push({
    id: `${kind}_${side}_${ctx.slots.length}`,
    kind,
    side,
    station,
    offset,
    position: [wx, y, wz],
    halfLength,
    halfWidth,
  });
  return true;
};

const placeCrossingFurniture = (ctx: SlotContext): void => {
  for (const c of ctx.crossings) {
    const sig = crossingSignalStations(c.station, ctx.frame.length);
    tryPlaceSlot(ctx, 'signal', 'right', sig.right, SIGNAL_HALF_LENGTH, 0.35);
    tryPlaceSlot(ctx, 'signal', 'left', sig.left, SIGNAL_HALF_LENGTH, 0.35);
    tryPlaceSlot(ctx, 'ped_signal', 'right', sig.left, 0.3, 0.3);
    tryPlaceSlot(ctx, 'ped_signal', 'left', sig.right, 0.3, 0.3);
    tryPlaceSlot(
      ctx,
      'bollard',
      'right',
      c.station - BOLLARD_OFFSET_FROM_CROSSING,
      BOLLARD_HALF_LENGTH,
      BOLLARD_HALF_LENGTH,
    );
    tryPlaceSlot(
      ctx,
      'bollard',
      'left',
      c.station + BOLLARD_OFFSET_FROM_CROSSING,
      BOLLARD_HALF_LENGTH,
      BOLLARD_HALF_LENGTH,
    );
  }
};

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
  const curbY = CIVIL_REGIME_PROFILES.modern_urban.curbHeightM;
  const pitHalf = TREE_PIT_SIZE * 0.5;
  const sides: readonly BoulevardSide[] = ['left', 'right'];
  for (const side of sides) {
    const sign = side === 'right' ? 1 : -1;
    const offset = sign * ctx.furnOffset;
    let bay = 0;
    for (let s = treePitch * 0.5; s <= ctx.frame.length - treePitch * 0.5; s += treePitch) {
      if (isStationClear(side, s, pitHalf + 0.25, ctx.frame.length, ctx.crossings, ctx.occupied)) {
        const [wx, wz] = worldPoint(ctx.frame, s, offset);
        const y = sampleBoulevardGradeY(ctx.gradeProfile, s) + curbY;
        ctx.occupied.push({
          side,
          minStation: s - pitHalf - 0.25,
          maxStation: s + pitHalf + 0.25,
        });
        pits.push({
          id: `tree_${side}_${pits.length}`,
          side,
          station: s,
          offset,
          position: [wx, y, wz],
          size: TREE_PIT_SIZE,
        });
      }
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
  gradeProfile: readonly BoulevardGradeSample[],
  crossings: readonly BoulevardCrossing[],
  curbOffset: number,
  layout: {
    readonly treePitch: number;
    readonly median: WorldBoulevardMedian;
    readonly seed: number;
  },
): {
  readonly treePits: readonly BoulevardTreePit[];
  readonly slots: readonly BoulevardFurnitureSlot[];
} => {
  const ctx: SlotContext = {
    frame,
    gradeProfile,
    crossings,
    furnOffset: curbOffset + FURNITURE_CENTER_FROM_CURB,
    occupied: [],
    slots: [],
  };
  placeCrossingFurniture(ctx);
  placeTransitFurniture(ctx, layout.seed);
  const treePits = placeTreePitsAndBayFurniture(ctx, layout.treePitch, layout.median);
  return { treePits, slots: ctx.slots };
};
