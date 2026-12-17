import { deepFreeze } from '../../../immutable';
import type { Vec3 } from '../../../model/identity';
import type {
  WorldBoulevardMedian,
  WorldBoulevardSpec,
  WorldStreetwallSpec,
} from '../../../project/world/boulevard/contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import {
  BOULEVARD_FURNITURE_KINDS,
  type BoulevardCrossing,
  type BoulevardFurnitureKind,
  type BoulevardFurnitureSlot,
  type BoulevardGradeSample,
  type BoulevardLane,
  type BoulevardLayout,
  type BoulevardMedianSection,
  type BoulevardSection,
  type BoulevardSide,
  type BoulevardSidewalk,
  type BoulevardStopBar,
  type BoulevardTerrainInput,
  type BoulevardTreePit,
  type FixtureCatalog,
  type SettlementTheme,
  type WorldPlacementFacing,
} from '../contract';
import { reserveMeasuredSite, siteItems } from './dressing';
import { TREE_SCALE_TIERS } from '../contract';
import { groundGeometry, type PlacementResolver } from '../placement';
import { columnLevel } from '../footprint';
import { blockCentre, sampleGridBilinear } from '../terrain';
import {
  type CorridorSite,
  type DressingKits,
  headingDeg,
  type Request,
  sampleBoulevardGradeY,
  type Xz,
} from './contract';
export type {
  BoulevardCrossing,
  BoulevardLayout,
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
} from '../contract';

/** Station frame of a straight boulevard: origin, unit axis, right-hand normal and length. */
interface AxisFrame {
  readonly from: readonly [number, number];
  readonly axis: readonly [number, number];
  readonly right: readonly [number, number];
  readonly length: number;
}

const GRADE_SAMPLE_STEP = 4.0;

export const worldPoint = (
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

const buildGradeProfile = (
  frame: AxisFrame,
  terrain: BoulevardTerrainInput,
  maxSlope: number,
): readonly BoulevardGradeSample[] => {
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

interface Stop {
  readonly name: string;
  readonly station: number;
  readonly side: BoulevardSide;
  readonly activity: string;
  readonly facingDeg: number;
}

const project = (
  section: BoulevardSection,
  [x, z]: readonly [number, number],
  axis: readonly [number, number],
) => (x - section.from[0]) * axis[0] + (z - section.from[1]) * axis[1];

const stopsOf = ({ section, placements }: CorridorSite): Stop[] => {
  const stops: Stop[] = [];
  for (const slot of section.furnitureSlots) {
    if (slot.side === 'median' || (slot.kind !== 'bus_stop' && slot.kind !== 'subway_exit'))
      continue;
    const { station, side, kind: activity } = slot;
    const [x, , z] = slot.position;
    stops.push({
      name: slot.prop.name,
      station,
      side,
      activity,
      facingDeg: headingDeg(worldPoint(section, station, walkOffset(section, side)), [x, z]),
    });
  }
  for (const p of placements) {
    if (!p.doorThreshold) continue;
    const side = project(section, p.doorThreshold, section.right) < 0 ? 'left' : 'right';
    stops.push({
      name: p.alias,
      station: project(section, p.doorThreshold, section.axis),
      side,
      activity: 'podium',
      facingDeg: (p.facingDeg + 180) % 360,
    });
  }
  return stops;
};

const walkOffset = (section: BoulevardSection, side: BoulevardSide) => {
  const { walkBand } = section.sidewalks.find((s) => s.side === side)!;
  return (
    (project(section, walkBand[0]!, section.right) +
      project(section, walkBand[3]!, section.right)) /
    2
  );
};

const intermediate = (section: BoulevardSection, from: number, to: number) => {
  const inner = section.gradeProfile.filter(
    (p) => p.station > Math.min(from, to) && p.station < Math.max(from, to),
  );
  return from < to ? inner : inner.reverse();
};

const pathBetween = (section: BoulevardSection, a: Stop, b: Stop) => {
  const points: Vec3[] = [];
  const append = (station: number, offset: number, curb: number) => {
    const [x, z] = worldPoint(section, station, offset);
    points.push([x, sampleBoulevardGradeY(section.gradeProfile, station) + curb, z]);
  };
  const walk = (side: BoulevardSide, from: number, to: number) => {
    const offset = walkOffset(section, side);
    const curb = section.sidewalks.find((s) => s.side === side)!.curbHeightM;
    append(from, offset, curb);
    for (const p of intermediate(section, from, to)) append(p.station, offset, curb);
    if (from !== to) append(to, offset, curb);
  };
  if (a.side === b.side) walk(a.side, a.station, b.station);
  else {
    const mid = (a.station + b.station) / 2;
    const { station } = section.crossings.reduce((best, c) =>
      Math.abs(c.station - mid) < Math.abs(best.station - mid) ? c : best,
    );
    walk(a.side, a.station, station);
    for (const side of [a.side, b.side]) {
      const sidewalk = section.sidewalks.find((s) => s.side === side)!;
      append(station, (side === 'left' ? -1 : 1) * sidewalk.curbOffset, 0);
    }
    walk(b.side, station, b.station);
  }
  return points;
};

const pause = ({ activity, facingDeg }: Stop, at: number) => ({
  activity,
  facingDeg,
  at,
  dwellS: 5,
});

/** One traveller per 20 m of walk band. Only a zebra can connect opposite sidewalks. */
export const corridorTrips = (site: CorridorSite, budget: number) => {
  const { section } = site;
  const stops = stopsOf(site);
  const podiums = stops.filter((s) => s.activity === 'podium');
  const transit = stops.filter((s) => s.activity !== 'podium');
  const origins = podiums.length ? podiums : transit;
  const pairs = origins.flatMap((a) => {
    const reachable = stops.filter(
      (b) =>
        b !== a && (a.side === b.side ? a.station !== b.station : section.crossings.length > 0),
    );
    const targets = reachable.filter((b) => b.activity !== 'podium');
    return (targets.length ? targets : reachable).map((b) => ({ a, b }));
  });
  if (!pairs.length) return [];
  const length = Math.min(budget, Math.floor((section.length * section.sidewalks.length) / 20));
  return Array.from({ length }, (_, i) => {
    const { a, b } = pairs[Math.floor((i * pairs.length) / length)]!;
    const leg = pathBetween(section, a, b);
    const points = [...leg, ...leg.slice(0, -1).reverse()];
    return { home: a.name, loop: { points, stops: [pause(a, 0), pause(b, leg.length - 1)] } };
  });
};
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
      const mid = s + treePitch / 2;
      if (bay % 2 === 0) tryPlaceSlot(ctx, 'lamp', side, mid, bay / 2);
      else if (bay % 4 === 1) tryPlaceSlot(ctx, 'bench', side, mid);
      bay++;
    }
  }
  return pits;
};

/**
 * Allocates sidewalk furniture-band slots in priority order: crossing signals and bollards,
 * transit stops, then tree pits with alternating bay furniture. Earlier slots claim stations first.
 */
const placeBoulevardFurniture = (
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
const FURNITURE_BAND_WIDTH = 2.0;

const ZEBRA_WIDTH = 4.0;

const STOP_BAR_OFFSET = 3.5;

const STOP_BAR_DEPTH = 0.8;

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
  curbHeightM: number,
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
    curbHeightM,
    curbOffset,
    outerOffset: curbOffset + sidewalkWidth,
    curbLine: [worldPoint(frame, 0, curb), worldPoint(frame, frame.length, curb)],
    furnitureBand: stripQuad(frame, 0, frame.length, f0, f1),
    walkBand: stripQuad(frame, 0, frame.length, w0, w1),
    frontageLine: [worldPoint(frame, 0, frontage), worldPoint(frame, frame.length, frontage)],
  };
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
  curb: number,
): readonly [BoulevardSidewalk, BoulevardSidewalk] => [
  buildSidewalk(frame, 'left', curbOffset, spec.sidewalkWidth, spec.frontageSetback, curb),
  buildSidewalk(frame, 'right', curbOffset, spec.sidewalkWidth, spec.frontageSetback, curb),
];

const buildCrossings = (
  frame: AxisFrame,
  stations: readonly number[],
  medianHalf: number,
  curbOffset: number,
): BoulevardLayout['crossings'] =>
  stations.map((station) => {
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
    return {
      station,
      zebraWidth: ZEBRA_WIDTH,
      stopBarOffset: STOP_BAR_OFFSET,
      zebraPolygon: stripQuad(frame, z0, z1, -curbOffset, curbOffset),
      stopBars: [leftStopBar, rightStopBar],
    };
  });

/**
 * Deterministic cross-section planner (SSOT) for a straight 6-8 lane arterial boulevard.
 * All downstream phases consume `BoulevardSection` without re-deriving offsets.
 */
export const planBoulevard = (
  spec: WorldBoulevardSpec,
  terrain: BoulevardTerrainInput,
  theme: BoulevardDressing['theme'],
): BoulevardLayout => {
  const frame = buildAxisFrame(spec.from, spec.to);
  const medianHalf = spec.medianWidth * 0.5;
  const curbOffset = medianHalf + (spec.lanes / 2) * spec.laneWidth;
  const gradeProfile = buildGradeProfile(frame, terrain, theme.slope);
  const sidewalks = buildSidewalks(frame, curbOffset, spec, theme.curb);
  const crossings = buildCrossings(frame, spec.crossings, medianHalf, curbOffset);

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
    crossings,
    frontage: {
      polylines: [sidewalks[0].frontageLine, sidewalks[1].frontageLine] as const,
      depth: spec.frontageSetback,
    },
  });
};

export const furnishSection = (
  section: BoulevardLayout,
  spec: WorldBoulevardSpec,
  resolver: PlacementResolver,
  seed: number,
  file: string,
  dressing: BoulevardDressing,
): BoulevardSection => {
  const { treePits, slots, crossingSignals } = placeBoulevardFurniture(
    section,
    resolver,
    spec,
    section.sidewalks[0].curbOffset,
    seed,
    file,
    dressing,
  );
  return deepFreeze({
    ...section,
    treePits,
    furnitureSlots: slots,
    crossings: section.crossings.map((crossing, i) => ({
      ...crossing,
      signalAnchors: crossingSignals[i]!,
    })),
  });
};
/** Resolved module widths the planner packs: podium widths along the frontage, shaft width, depth. */
export interface StreetwallModules {
  readonly podiumWidths: readonly number[];
  readonly shaftWidth: number;
  readonly depth: number;
}

export interface StreetwallLot {
  readonly side: BoulevardSide;
  /** Order along the frontage (from `section.from` to `section.to`) on this side. */
  readonly index: number;
  /** `[start, end]` stations of the podium along the boulevard axis. */
  readonly station: readonly [number, number];
  /** Index into `spec.podiums`. */
  readonly podium: number;
  /** Index into `spec.variants` (the shaft design). */
  readonly variant: number;
  readonly floors: number;
  /** Shaft offset in blocks from the podium's local min-x edge. */
  readonly anchor: number;
  /** Podium centre in world XZ. */
  readonly center: readonly [number, number];
  /** Lateral span `[near, far]` of the podium, measured outward from the boulevard axis. */
  readonly lateral: readonly [number, number];
  /** Facing whose front (+z local) points at the boulevard axis. */
  readonly facingDeg: WorldPlacementFacing;
}

interface StreetwallPlan {
  readonly lots: readonly StreetwallLot[];
  /** Podium continuity per side (`[left, right]`) over the frontage with crossings excluded. */
  readonly continuity: readonly [number, number];
}

type Span = readonly [number, number];

const mix = (seed: number, a: number, b: number): number => {
  let h = (seed ^ Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 7, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
};

/** Clipped, sorted, merged crossing zebra exclusion intervals within `[0, section.length]`. */
const crossingExclusions = (section: BoulevardLayout): readonly Span[] => {
  const length = Math.max(0, section.length);
  const clipped: [number, number][] = [];
  for (const c of section.crossings) {
    const a = Math.max(0, c.station - c.zebraWidth / 2);
    const b = Math.min(length, c.station + c.zebraWidth / 2);
    if (b > a) clipped.push([a, b]);
  }
  clipped.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: [number, number][] = [];
  for (const [a, b] of clipped) {
    const prev = merged[merged.length - 1];
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else merged.push([a, b]);
  }
  return merged;
};

/** Buildable integer station runs of the frontage between canonical crossing exclusions. */
const frontageRuns = (length: number, exclusions: readonly Span[]) => {
  const runs: { span: Span; atStart: boolean; atEnd: boolean }[] = [];
  let cursor = 0;
  let afterCrossing = false;
  for (const [z0, z1] of [...exclusions, [length, length] as Span]) {
    const a = Math.ceil(cursor);
    const b = Math.floor(Math.min(z0, length));
    const atEnd = z0 < length;
    if (b > a) runs.push({ span: [a, b], atStart: afterCrossing, atEnd });
    cursor = Math.max(cursor, z1);
    afterCrossing = true;
  }
  return runs;
};

interface RunPack {
  readonly wide: number;
  readonly narrow: number;
}

/** Lot mix with the most podium coverage in `length`; ties keep fewer lots (fewer gaps). */
const bestPack = (length: number, wideW: number, narrowW: number, gapMin: number): RunPack => {
  let best: RunPack = { wide: 0, narrow: 0 };
  let bestCover = 0;
  for (let k = 1; k * narrowW + (k - 1) * gapMin <= length; k += 1) {
    const room = length - (k - 1) * gapMin - k * narrowW;
    const wide = wideW > narrowW ? Math.min(k, Math.floor(room / (wideW - narrowW))) : k;
    const cover = wide * wideW + (k - wide) * narrowW;
    if (cover > bestCover) {
      bestCover = cover;
      best = { wide, narrow: k - wide };
    }
  }
  return best;
};

interface RunLayout {
  readonly widths: readonly number[];
  readonly starts: readonly number[];
}

/** Places a run's lots: gaps start at `gapMin`, slack widens gaps up to `gapMax`, the rest forecourts. */
const layoutRun = (
  run: { span: Span; atStart: boolean; atEnd: boolean },
  modules: StreetwallModules,
  gap: Span,
): RunLayout => {
  const wideW = Math.max(...modules.podiumWidths);
  const narrowW = Math.min(...modules.podiumWidths);
  const length = run.span[1] - run.span[0];
  const { wide, narrow } = bestPack(length, wideW, narrowW, gap[0]);
  const k = wide + narrow;
  const widths = Array.from({ length: k }, (_, i) =>
    Math.floor(((i + 1) * narrow) / k) > Math.floor((i * narrow) / k) ? narrowW : wideW,
  );
  const gaps = Math.max(0, k - 1);
  const slack = length - widths.reduce((s, w) => s + w, 0) - gaps * gap[0];
  const extra = Math.min(slack, gaps * (gap[1] - gap[0]));
  const forecourt = slack - extra;
  const lead = run.atStart ? (run.atEnd ? Math.floor(forecourt / 2) : forecourt) : 0;
  const starts: number[] = [];
  let cursor = run.span[0] + lead;
  widths.forEach((w, i) => {
    starts.push(cursor);
    const share = Math.floor(extra / gaps) + (i < extra % gaps ? 1 : 0);
    cursor += w + gap[0] + (i < gaps ? share : 0);
  });
  return { widths, starts };
};

const nextFloors = (spec: WorldStreetwallSpec, seed: number, i: number, prev: number): number => {
  const [lo, hi] = spec.floors;
  const f = lo + (mix(seed, i, 11) % (hi - lo + 1));
  if (f !== prev) return f;
  return f === hi ? lo : f + 1;
};

const facingToward = (dx: number, dz: number): WorldPlacementFacing => {
  const deg = (Math.round((Math.atan2(dx, dz) * 180) / Math.PI / 90) * 90 + 360) % 360;
  return deg as WorldPlacementFacing;
};

interface SideFrame {
  readonly side: BoulevardSide;
  readonly sign: number;
  readonly near: number;
  readonly seed: number;
}

const sideFrame = (section: BoulevardLayout, i: 0 | 1, seed: number): SideFrame => {
  const [p0] = section.frontage.polylines[i];
  const lat =
    (p0[0] - section.from[0]) * section.right[0] + (p0[1] - section.from[1]) * section.right[1];
  const sign = Math.sign(lat) || (i === 0 ? -1 : 1);
  return {
    side: i === 0 ? 'left' : 'right',
    sign,
    near: Math.ceil(Math.abs(lat)),
    seed: mix(seed, i, 3),
  };
};

const buildLot = (
  section: BoulevardLayout,
  frame: SideFrame,
  modules: StreetwallModules,
  at: {
    index: number;
    start: number;
    width: number;
    podium: number;
    floors: number;
    variant: number;
  },
): StreetwallLot => {
  const mid = at.start + at.width / 2;
  const lateral = frame.sign * (frame.near + modules.depth / 2);
  const slack = at.width - modules.shaftWidth;
  const anchorPick = mix(frame.seed, at.index, 29) % 3;
  return {
    side: frame.side,
    index: at.index,
    station: [at.start, at.start + at.width],
    podium: at.podium,
    variant: at.variant,
    floors: at.floors,
    anchor: slack <= 0 ? 0 : [0, Math.floor(slack / 2), slack][anchorPick]!,
    center: [
      section.from[0] + section.axis[0] * mid + section.right[0] * lateral,
      section.from[1] + section.axis[1] * mid + section.right[1] * lateral,
    ],
    lateral: [frame.near, frame.near + modules.depth],
    facingDeg: facingToward(-frame.sign * section.right[0], -frame.sign * section.right[1]),
  };
};

const planSide = (
  section: BoulevardLayout,
  spec: WorldStreetwallSpec,
  modules: StreetwallModules,
  frame: SideFrame,
  exclusions: readonly Span[],
): StreetwallLot[] => {
  const lots: StreetwallLot[] = [];
  const v0 = mix(frame.seed, 0, 17) % spec.variants.length;
  let floors = -1;
  for (const run of frontageRuns(section.length, exclusions)) {
    const { widths, starts } = layoutRun(run, modules, spec.gap);
    widths.forEach((width, i) => {
      const index = lots.length;
      floors = nextFloors(spec, frame.seed, index, floors);
      const podium = modules.podiumWidths.indexOf(width);
      const variant = (v0 + index) % spec.variants.length;
      lots.push(
        buildLot(section, frame, modules, {
          index,
          start: starts[i]!,
          width,
          podium,
          floors,
          variant,
        }),
      );
    });
  }
  return lots;
};

const continuityOf = (
  length: number,
  exclusions: readonly Span[],
  lots: readonly StreetwallLot[],
): number => {
  const crossed = exclusions.reduce((s, [a, b]) => s + (b - a), 0);
  const available = Math.max(0, length - crossed);
  if (available <= 0) return 0;
  const covered = lots.reduce((s, l) => s + l.station[1] - l.station[0], 0);
  return covered / available;
};

/**
 * Deterministic continuous office streetwall on both frontages of a boulevard. Reads only
 * `section.frontage` (lateral line) and `section.crossings` (excluded spans); packs 4-8 m spaced
 * podium lots for maximum continuity, cadences floors with no equal neighbours and cycles shafts.
 */
export const planStreetwall = (
  section: BoulevardLayout,
  spec: WorldStreetwallSpec,
  modules: StreetwallModules,
  seed: number,
): StreetwallPlan => {
  const exclusions = crossingExclusions(section);
  const left = planSide(section, spec, modules, sideFrame(section, 0, seed), exclusions);
  const right = planSide(section, spec, modules, sideFrame(section, 1, seed), exclusions);
  return {
    lots: [...left, ...right],
    continuity: [
      continuityOf(section.length, exclusions, left),
      continuityOf(section.length, exclusions, right),
    ],
  };
};
/**
 * Plans and paves every boulevard, then lines the ones that declare a `streetwall` with towers
 * (one tower-only settlement per boulevard).
 */
export const streetwallSettlementName = (name: string): string => `${name}_streetwall`;
