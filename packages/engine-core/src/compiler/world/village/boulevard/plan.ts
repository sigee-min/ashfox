import { deepFreeze } from '../../../../immutable';
import type { WorldBoulevardMedian, WorldBoulevardSpec } from '../../../../project/world/contract';
import { sampleGridBilinear } from '../../noise';
import type {
  BoulevardCrossing,
  BoulevardFurnitureKind,
  BoulevardFurnitureSlot,
  BoulevardGradeSample,
  BoulevardLane,
  BoulevardMedianSection,
  BoulevardSection,
  BoulevardSide,
  BoulevardSidewalk,
  BoulevardStopBar,
  BoulevardTerrainInput,
  BoulevardTreePit,
} from './contract';
import { CIVIL_REGIME_PROFILES } from '../regime';

export type {
  BoulevardCrossing,
  BoulevardFurnitureKind,
  BoulevardFurnitureSlot,
  BoulevardGradeSample,
  BoulevardLane,
  BoulevardMedianSection,
  BoulevardSection,
  BoulevardSide,
  BoulevardSidewalk,
  BoulevardStopBar,
  BoulevardTerrainInput,
  BoulevardTreePit,
} from './contract';

interface AxisFrame {
  readonly from: readonly [number, number];
  readonly axis: readonly [number, number];
  readonly right: readonly [number, number];
  readonly length: number;
}

interface OccupiedSpan {
  readonly side: BoulevardSide;
  readonly minStation: number;
  readonly maxStation: number;
}

const FURNITURE_BAND_WIDTH = 2.0;
const FURNITURE_CENTER_FROM_CURB = 1.4;
const TREE_PIT_SIZE = 1.2;
const ZEBRA_WIDTH = 4.0;
const STOP_BAR_OFFSET = 3.5;
const STOP_BAR_DEPTH = 0.8;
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
const GRADE_SAMPLE_STEP = 4.0;

const crossingSignalStations = (
  crossingStation: number,
  length: number,
): { readonly left: number; readonly right: number } => ({
  left: Math.min(length - 1, crossingStation + SIGNAL_OFFSET_FROM_CROSSING),
  right: Math.max(1, crossingStation - SIGNAL_OFFSET_FROM_CROSSING),
});

const worldPoint = (
  frame: AxisFrame,
  station: number,
  lateral: number,
): readonly [number, number] => [
  frame.from[0] + frame.axis[0] * station + frame.right[0] * lateral,
  frame.from[1] + frame.axis[1] * station + frame.right[1] * lateral,
];

const stripQuad = (
  frame: AxisFrame,
  s0: number,
  s1: number,
  l0: number,
  l1: number,
): readonly (readonly [number, number])[] => [
  worldPoint(frame, s0, l0),
  worldPoint(frame, s1, l0),
  worldPoint(frame, s1, l1),
  worldPoint(frame, s0, l1),
];

const buildGradeProfile = (
  frame: AxisFrame,
  terrain: BoulevardTerrainInput,
): readonly BoulevardGradeSample[] => {
  const maxSlope = CIVIL_REGIME_PROFILES.modern_urban.maxRoadSlope;
  const minY = terrain.seaLevel + 0.5;
  const steps = Math.max(1, Math.ceil(frame.length / GRADE_SAMPLE_STEP));
  const raw: { station: number; y: number }[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const station = (frame.length * i) / steps;
    const [wx, wz] = worldPoint(frame, station, 0);
    const sampled = sampleGridBilinear(terrain.heights, terrain.gridSize, terrain.size, wx, wz);
    raw.push({ station, y: Math.max(minY, sampled) });
  }
  for (let i = 1; i < raw.length; i += 1) {
    const ds = raw[i]!.station - raw[i - 1]!.station;
    const dy = raw[i]!.y - raw[i - 1]!.y;
    const limit = maxSlope * ds;
    if (Math.abs(dy) > limit) raw[i]!.y = raw[i - 1]!.y + Math.sign(dy) * limit;
  }
  for (let i = raw.length - 2; i >= 0; i -= 1) {
    const ds = raw[i + 1]!.station - raw[i]!.station;
    const dy = raw[i]!.y - raw[i + 1]!.y;
    const limit = maxSlope * ds;
    if (Math.abs(dy) > limit) raw[i]!.y = raw[i + 1]!.y + Math.sign(dy) * limit;
  }
  return raw;
};

/** Linearly interpolates the graded centerline elevation at `station` along the boulevard. */
export const sampleBoulevardGradeY = (
  profile: readonly BoulevardGradeSample[],
  station: number,
): number => {
  if (profile.length === 0) return 0;
  if (station <= profile[0]!.station) return profile[0]!.y;
  const last = profile[profile.length - 1]!;
  if (station >= last.station) return last.y;
  const span = last.station - profile[0]!.station;
  const approxIdx = Math.min(
    profile.length - 2,
    Math.max(
      0,
      Math.floor(((station - profile[0]!.station) / Math.max(1e-6, span)) * (profile.length - 1)),
    ),
  );
  const a = profile[approxIdx]!;
  const b = profile[approxIdx + 1]!;
  const t = (station - a.station) / Math.max(1e-6, b.station - a.station);
  return a.y + (b.y - a.y) * Math.max(0, Math.min(1, t));
};

const buildCarriageways = (
  frame: AxisFrame,
  lanes: 6 | 8,
  laneWidth: number,
  medianHalf: number,
): readonly BoulevardLane[] => {
  const halfLanes = lanes / 2;
  const out: BoulevardLane[] = [];
  for (let i = 0; i < halfLanes; i += 1) {
    const inner = -(medianHalf + i * laneWidth);
    const outer = -(medianHalf + (i + 1) * laneWidth);
    out.push({
      index: i,
      side: 'left',
      direction: -1,
      innerOffset: inner,
      outerOffset: outer,
      centerOffset: (inner + outer) * 0.5,
      width: laneWidth,
      polygon: stripQuad(frame, 0, frame.length, outer, inner),
    });
  }
  for (let i = 0; i < halfLanes; i += 1) {
    const inner = medianHalf + i * laneWidth;
    const outer = medianHalf + (i + 1) * laneWidth;
    out.push({
      index: halfLanes + i,
      side: 'right',
      direction: 1,
      innerOffset: inner,
      outerOffset: outer,
      centerOffset: (inner + outer) * 0.5,
      width: laneWidth,
      polygon: stripQuad(frame, 0, frame.length, inner, outer),
    });
  }
  return out;
};

const buildSidewalk = (
  frame: AxisFrame,
  side: BoulevardSide,
  curbOffset: number,
  sidewalkWidth: number,
  frontageSetback: number,
): BoulevardSidewalk => {
  const sign = side === 'right' ? 1 : -1;
  const curb = sign * curbOffset;
  const furnEdge = sign * (curbOffset + FURNITURE_BAND_WIDTH);
  const outer = sign * (curbOffset + sidewalkWidth);
  const frontage = sign * (curbOffset + sidewalkWidth + frontageSetback);
  const [f0, f1] = sign > 0 ? [curb, furnEdge] : [furnEdge, curb];
  const [w0, w1] = sign > 0 ? [furnEdge, outer] : [outer, furnEdge];
  return {
    side,
    width: sidewalkWidth,
    curbHeightM: CIVIL_REGIME_PROFILES.modern_urban.curbHeightM,
    curbOffset,
    outerOffset: curbOffset + sidewalkWidth,
    curbLine: [worldPoint(frame, 0, curb), worldPoint(frame, frame.length, curb)],
    furnitureBand: stripQuad(frame, 0, frame.length, f0, f1),
    walkBand: stripQuad(frame, 0, frame.length, w0, w1),
    frontageLine: [worldPoint(frame, 0, frontage), worldPoint(frame, frame.length, frontage)],
  };
};

const buildAxisFrame = (
  from: readonly [number, number],
  to: readonly [number, number],
): AxisFrame => {
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  const length = Math.hypot(dx, dz);
  const axis: readonly [number, number] = [dx / length, dz / length];
  return { from, axis, right: [-axis[1], axis[0]], length };
};

const buildMedian = (
  frame: AxisFrame,
  kind: WorldBoulevardMedian,
  width: number,
): BoulevardMedianSection => {
  const halfWidth = width * 0.5;
  return {
    kind,
    width,
    halfWidth,
    polygon: stripQuad(frame, 0, frame.length, -halfWidth, halfWidth),
  };
};

const buildSidewalks = (
  frame: AxisFrame,
  curbOffset: number,
  spec: WorldBoulevardSpec,
): readonly [BoulevardSidewalk, BoulevardSidewalk] => [
  buildSidewalk(frame, 'left', curbOffset, spec.sidewalkWidth, spec.frontageSetback),
  buildSidewalk(frame, 'right', curbOffset, spec.sidewalkWidth, spec.frontageSetback),
];

const buildCrossings = (
  frame: AxisFrame,
  stations: readonly number[],
  medianHalf: number,
  curbOffset: number,
  gradeProfile: readonly BoulevardGradeSample[],
): readonly BoulevardCrossing[] => {
  const curbY = CIVIL_REGIME_PROFILES.modern_urban.curbHeightM;
  const furnOffset = curbOffset + FURNITURE_CENTER_FROM_CURB;
  return stations.map((station) => {
    const z0 = Math.max(0, station - ZEBRA_WIDTH * 0.5);
    const z1 = Math.min(frame.length, station + ZEBRA_WIDTH * 0.5);
    const leftStopStation = Math.min(frame.length, station + STOP_BAR_OFFSET);
    const rightStopStation = Math.max(0, station - STOP_BAR_OFFSET);
    const leftStopBar: BoulevardStopBar = {
      side: 'left',
      station: leftStopStation,
      polygon: stripQuad(
        frame,
        leftStopStation - STOP_BAR_DEPTH * 0.5,
        leftStopStation + STOP_BAR_DEPTH * 0.5,
        -curbOffset,
        -medianHalf,
      ),
    };
    const rightStopBar: BoulevardStopBar = {
      side: 'right',
      station: rightStopStation,
      polygon: stripQuad(
        frame,
        rightStopStation - STOP_BAR_DEPTH * 0.5,
        rightStopStation + STOP_BAR_DEPTH * 0.5,
        medianHalf,
        curbOffset,
      ),
    };
    const sig = crossingSignalStations(station, frame.length);
    const [lx, lz] = worldPoint(frame, sig.left, -furnOffset);
    const [rx, rz] = worldPoint(frame, sig.right, furnOffset);
    return {
      station,
      zebraWidth: ZEBRA_WIDTH,
      stopBarOffset: STOP_BAR_OFFSET,
      zebraPolygon: stripQuad(frame, z0, z1, -curbOffset, curbOffset),
      stopBars: [leftStopBar, rightStopBar],
      signalAnchors: [
        [lx, sampleBoulevardGradeY(gradeProfile, sig.left) + curbY, lz],
        [rx, sampleBoulevardGradeY(gradeProfile, sig.right) + curbY, rz],
      ],
    };
  });
};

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
 * Deterministic cross-section planner (SSOT) for a straight 6-8 lane arterial boulevard.
 * All downstream phases consume `BoulevardSection` without re-deriving offsets.
 */
export const planBoulevard = (
  spec: WorldBoulevardSpec,
  terrain: BoulevardTerrainInput,
  seed: number,
): BoulevardSection => {
  const frame = buildAxisFrame(spec.from, spec.to);
  const medianHalf = spec.medianWidth * 0.5;
  const curbOffset = medianHalf + (spec.lanes / 2) * spec.laneWidth;
  const gradeProfile = buildGradeProfile(frame, terrain);
  const sidewalks = buildSidewalks(frame, curbOffset, spec);
  const crossings = buildCrossings(frame, spec.crossings, medianHalf, curbOffset, gradeProfile);
  const ctx: SlotContext = {
    frame,
    gradeProfile,
    crossings,
    furnOffset: curbOffset + FURNITURE_CENTER_FROM_CURB,
    occupied: [],
    slots: [],
  };
  placeCrossingFurniture(ctx);
  placeTransitFurniture(ctx, seed);
  const treePits = placeTreePitsAndBayFurniture(ctx, spec.treePitch, spec.median);

  return deepFreeze({
    name: spec.name,
    from: spec.from,
    to: spec.to,
    length: frame.length,
    axis: frame.axis,
    right: frame.right,
    laneCount: spec.lanes,
    laneWidth: spec.laneWidth,
    medianWidth: spec.medianWidth,
    sidewalkWidth: spec.sidewalkWidth,
    totalWidth: spec.medianWidth + spec.lanes * spec.laneWidth + 2 * spec.sidewalkWidth,
    gradeProfile,
    carriageways: buildCarriageways(frame, spec.lanes, spec.laneWidth, medianHalf),
    median: buildMedian(frame, spec.median, spec.medianWidth),
    sidewalks,
    treePits,
    furnitureSlots: ctx.slots,
    crossings,
    frontage: {
      polylines: [sidewalks[0].frontageLine, sidewalks[1].frontageLine] as const,
      depth: spec.frontageSetback,
    },
  });
};
