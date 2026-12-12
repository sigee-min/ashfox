import { failWorldLayout } from '../../../../project/world/parseSpec';
import type {
  WorldBoulevardMedian,
  WorldBoulevardSpec,
} from '../../../../project/world/boulevard/contract';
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
  readonly gradeProfile: readonly BoulevardGradeSample[];
  readonly crossings: readonly number[];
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
): BoulevardFurnitureSlot | undefined => {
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
    return undefined;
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
  const slot: BoulevardFurnitureSlot = {
    id: `${kind}_${side}_${ctx.slots.length}`,
    kind,
    side,
    station,
    offset,
    position: [wx, y, wz],
    halfLength,
    halfWidth,
  };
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
  ctx.crossings.map((station): CrossingSignals => {
    const right = requireSignal(ctx, name, station, 'right');
    const left = requireSignal(ctx, name, station, 'left');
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
    gradeProfile,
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
