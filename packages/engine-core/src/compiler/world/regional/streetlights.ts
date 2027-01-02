/**
 * The one place that decides where a road light stands, over all zones at once. Fixtures already
 * set are reserved first, then junction corners and entrances take lamps, then the runs between
 * them are divided evenly, sides in turn. A lamp takes the legal cell nearest the edge of the way,
 * level ground before a one-block plinth at one distance; with none that near it is left out with
 * why. Each junction has a lamp for each of its four quarters, a T as a crossing does.
 * Nothing here reads a name, a file or an order of the source.
 */
import type { CardinalDir } from '../access';
import { WorldSpatialBins } from '../spatialBins';
import { settingOf, type Kit } from './kit';
import { RESERVED, type Reservations } from './reserve';
import { roadOf, type Anchor, type RoadLine, type RoadNode } from './roadGraph';
import { beside, objectAt, take, type Setting } from './spots';
import { cellKey } from './surfaceMix';
import type { GroundCell, PlacedObject } from './types';

export interface LightPolicy {
  readonly prop: Kit;
  /** Most distance between lamps of a run; absent, anchors only. */
  readonly spacing?: number;
  readonly separation: number;
  readonly clear: number;
  /** Most ticks the ground round the foot may differ. */
  readonly rise: number;
  /** Surface of a plinth. */
  readonly plinth: string;
}

export interface LightZone {
  readonly lines: readonly Omit<RoadLine, 'zone'>[];
  readonly reserved: Reservations;
  /** The ground the zone sets: its ways, bands and walks. */
  readonly ground: readonly GroundCell[];
}

export interface LightInput {
  readonly zones: readonly LightZone[];
  readonly policies: ReadonlyMap<string, LightPolicy>;
  /** Road lights that stand already, with the least distance each keeps. */
  readonly fixed: readonly { readonly x: number; readonly z: number; readonly away: number }[];
}

export type Omission = 'outside' | 'occupied' | 'clearance' | 'support' | 'slope' | 'separation';

export interface LightPlan {
  readonly lamps: readonly {
    readonly zone: number;
    readonly object: PlacedObject;
    /** The block that holds it on a slope. */
    readonly plinth?: GroundCell;
    readonly file?: string;
  }[];
  readonly omissions: readonly {
    readonly at: string;
    readonly due: 'junction' | 'entrance' | 'run';
    readonly reason: Omission;
  }[];
  /** Places where a lamp was due. */
  readonly candidates: number;
}

/** Cells to look out from the middle of a street for the edge of its way. */
const REACH = 16;
/** Cells off the way a lamp may stand. */
const OFF = 2;
/** Steps along a run a lamp may move from where it is due. */
const SLIDES = [0, 1, -1, 2, -2, 3, -3];
const FOOT_MAY = RESERVED.side | RESERVED.hedge;
const STANDS_NOT = RESERVED.street | RESERVED.walk | RESERVED.sight | RESERVED.house;
const KEPT_CLEAR = RESERVED.walk | RESERVED.taken;

interface Planner {
  readonly input: LightInput;
  readonly ground: readonly ReadonlyMap<string, GroundCell>[];
  readonly near: WorldSpatialBins<{ x: number; z: number; away: number }>;
  readonly reach: number;
  readonly lamps: LightPlan['lamps'][number][];
  readonly omissions: LightPlan['omissions'][number][];
  candidates: number;
}

const note = (planner: Planner, x: number, z: number, away: number) => {
  const { reach, near } = planner;
  near.add([x - reach, 0, z - reach], [x + reach, 0, z + reach], { x, z, away });
};

const flagged = ({ input }: Planner, x: number, z: number, flags: number) =>
  input.zones.some(({ reserved }) => {
    const at = reserved.index(x, z);
    return at >= 0 && (reserved.mask[at]! & flags) !== 0;
  });

/** Ticks the ground round a foot differs by, or why it holds nothing. */
const slopeAt = (planner: Planner, zone: number, x: number, z: number): number | Omission => {
  const { reserved } = planner.input.zones[zone]!;
  let [low, high] = [Infinity, -Infinity];
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const at = reserved.index(x + dx, z + dz);
      if (at < 0 || reserved.ground.grid.water[at] !== 0) return 'support';
      if (planner.ground[zone]!.get(cellKey(x + dx, z + dz))?.shape === 'stair') return 'slope';
      low = Math.min(low, reserved.level[at]!);
      high = Math.max(high, reserved.level[at]!);
    }
  }
  return high - low;
};

type Stood = { object: PlacedObject; plinth?: GroundCell };

/** The lamp with its foot at a cell, facing `face`, if it may stand there. */
const standAt = (
  planner: Planner,
  zone: number,
  policy: LightPolicy,
  { x, z }: { x: number; z: number },
  face: CardinalDir,
): Stood | Omission => {
  const { reserved } = planner.input.zones[zone]!;
  const at = reserved.index(x, z);
  if (at < 0) return 'outside';
  if (flagged(planner, x, z, STANDS_NOT | RESERVED.taken)) return 'occupied';
  const { clear, rise, separation } = policy;
  for (let dz = -clear; dz <= clear; dz += 1)
    for (let dx = -clear; dx <= clear; dx += 1)
      if (flagged(planner, x + dx, z + dz, KEPT_CLEAR)) return 'clearance';
  const slope = slopeAt(planner, zone, x, z);
  if (typeof slope !== 'number') return slope;
  if (slope > rise) return 'slope';
  const crowded = planner.near
    .at(x, z)
    ?.some((other) => Math.hypot(other.x - x, other.z - z) < Math.max(separation, other.away));
  if (crowded) return 'separation';
  const item: Setting = settingOf('light', policy.prop);
  const away = { dx: -face.dx, dz: -face.dz } as CardinalDir;
  // A plinth is one block under one block.
  if (slope > 0 && (item.size.sizeX !== 1 || item.size.sizeZ !== 1)) return 'support';
  const level = reserved.level[at]!;
  if (slope > 0) reserved.level[at] = level + 2;
  const spot = beside(item, x - away.dx, z - away.dz, away);
  const object = objectAt(reserved, item, spot, FOOT_MAY);
  if (!object) {
    reserved.level[at] = level;
    return 'occupied';
  }
  if (slope === 0) return { object };
  const paving = policy.plinth;
  const cell = { x, z, y: level + 2, surface: 'curb', shape: 'block', facing: null } as const;
  return { object, plinth: { ...cell, paving, material: 0, face: { paving, material: 0 } } };
};

const keep = (planner: Planner, zone: number, policy: LightPolicy, { object, plinth }: Stood) => {
  const { minX, minZ } = object.footprint;
  for (const { reserved } of planner.input.zones)
    if (reserved.index(minX, minZ) >= 0) take(reserved, object);
  note(planner, minX, minZ, policy.separation);
  const file = policy.prop.file;
  planner.lamps.push({ zone, object, ...(plinth && { plinth }), ...(file && { file }) });
};

/** Square to the run at `at`, on its left (-1) or right (1). */
const across = (run: readonly RoadNode[], at: number, side: number) => {
  const [a, b] = [run[Math.max(0, at - 1)]!, run[Math.min(run.length - 1, at + 1)]!];
  const [tx, tz] = [b.x - a.x, b.z - a.z];
  const out =
    Math.abs(tx) >= Math.abs(tz)
      ? { dx: 0, dz: Math.sign(side * tx) as -1 | 1 }
      : { dx: Math.sign(-side * tz) as -1 | 1, dz: 0 };
  return { out, face: { dx: -out.dx, dz: -out.dz } as CardinalDir };
};

interface Spot {
  readonly x: number;
  readonly z: number;
  readonly zone: number;
  readonly face: CardinalDir;
  /** How far from where the lamp is due, to choose among equals. */
  readonly near: number;
}

/** Cells from a cell to the way, by the greater axis; past OFF when further. */
const offWay = (planner: Planner, x: number, z: number) => {
  for (let d = 1; d <= OFF; d += 1)
    for (let i = -d; i <= d; i += 1)
      if (
        flagged(planner, x + i, z - d, RESERVED.street) ||
        flagged(planner, x + i, z + d, RESERVED.street) ||
        flagged(planner, x - d, z + i, RESERVED.street) ||
        flagged(planner, x + d, z + i, RESERVED.street)
      )
        return d;
  return OFF + 1;
};

/** Sets a lamp at the legal spot nearest the way, else notes why the nearest held none. */
const due = (
  planner: Planner,
  policy: LightPolicy,
  kind: LightPlan['omissions'][number]['due'],
  at: { readonly x: number; readonly z: number },
  spots: readonly Spot[],
) => {
  planner.candidates += 1;
  const ranked = spots
    .filter(({ x, z }) => !flagged(planner, x, z, RESERVED.street))
    .map((spot) => {
      const slope = slopeAt(planner, spot.zone, spot.x, spot.z);
      const raised = Number(typeof slope === 'number' && slope > 0);
      return { ...spot, raised, off: offWay(planner, spot.x, spot.z) };
    })
    .filter(({ off }) => off <= OFF)
    .sort(
      (a, b) => a.off - b.off || a.raised - b.raised || a.near - b.near || a.x - b.x || a.z - b.z,
    );
  let why: Omission | undefined;
  for (const spot of ranked) {
    const stood = standAt(planner, spot.zone, policy, spot, spot.face);
    if (typeof stood !== 'string') return keep(planner, spot.zone, policy, stood);
    // A cell that only the spacing refuses is the truer reason.
    why = stood === 'separation' ? stood : (why ?? stood);
  }
  planner.omissions.push({ at: `${at.x},${at.z}`, due: kind, reason: why ?? 'occupied' });
};

/** The cells off both sides of the way at steps of a run, the first step the nearest. */
const alongside = (
  planner: Planner,
  run: readonly RoadNode[],
  steps: readonly number[],
  sides: readonly number[],
) =>
  steps.flatMap((step, near) =>
    sides.flatMap((side) => {
      const { out, face } = across(run, step, side);
      const node = run[step]!;
      const found: Spot[] = [];
      for (let d = 1; d <= REACH && found.length < OFF; d += 1) {
        const [x, z] = [node.x + out.dx * d, node.z + out.dz * d];
        if (!flagged(planner, x, z, RESERVED.street))
          found.push({ x, z, zone: node.zone, face, near });
      }
      return found;
    }),
  );

const CORNERS = [
  { dx: -1, dz: -1 },
  { dx: 1, dz: -1 },
  { dx: 1, dz: 1 },
  { dx: -1, dz: 1 },
] as const;

type Quarter = (typeof CORNERS)[number];

/** The way a lamp in a quarter looks: along whichever axis meets the road first. */
const toward = (planner: Planner, x: number, z: number, { dx, dz }: Quarter): CardinalDir => {
  for (let d = 1; d <= OFF; d += 1) {
    if (flagged(planner, x - dx * d, z, RESERVED.street)) break;
    if (flagged(planner, x, z - dz * d, RESERVED.street)) return { dx: 0, dz: -dz as -1 | 1 };
  }
  return { dx: -dx as -1 | 1, dz: 0 };
};

/** The cells of one quarter round a junction, as far out as its corner and a little on. */
const quarter = (planner: Planner, node: RoadNode, mid: Anchor['mid'], out: Quarter) => {
  const from = (at: number, way: number) => (way > 0 ? Math.floor(at) : Math.ceil(at));
  const [cx, cz] = [from(mid.x, out.dx), from(mid.z, out.dz)];
  let edge = 1;
  while (edge < REACH && flagged(planner, cx + out.dx * edge, cz + out.dz * edge, RESERVED.street))
    edge += 1;
  const spots: Spot[] = [];
  for (let a = 1; a <= edge + OFF; a += 1)
    for (let b = 1; b <= edge + OFF; b += 1) {
      const [x, z] = [cx + out.dx * a, cz + out.dz * b];
      spots.push({ x, z, zone: node.zone, face: toward(planner, x, z, out), near: a + b });
    }
  return spots;
};

const anchor = (planner: Planner, { kind, node, run, mid }: Anchor) => {
  const policy = planner.input.policies.get(node.light ?? '');
  if (!policy) return;
  if (kind === 'junction') {
    for (const out of CORNERS) due(planner, policy, kind, node, quarter(planner, node, mid, out));
    return;
  }
  const steps = [0, 1, 2, 3].filter((step) => step < run.length);
  due(planner, policy, kind, node, alongside(planner, run, steps, [-1, 1]));
};

/** The distance of each cell of a run from its start. */
const arcOf = (run: readonly RoadNode[]) => {
  let far = 0;
  return run.map((node, at) => {
    const before = run[at - 1];
    if (before) far += Math.hypot(node.x - before.x, node.z - before.z);
    return far;
  });
};

const divide = (planner: Planner, run: readonly RoadNode[]) => {
  const policy = planner.input.policies.get(run[0]!.light ?? run[1]!.light ?? '');
  if (!policy?.spacing) return;
  const arc = arcOf(run);
  const length = arc[arc.length - 1]!;
  const parts = Math.ceil(length / policy.spacing);
  for (let k = 1; k < parts; k += 1) {
    const at = arc.findIndex((far) => far >= (k * length) / parts);
    const side = k % 2 ? -1 : 1;
    // A square lights itself by its entrances.
    const steps = SLIDES.map((slide) => at + slide).filter(
      (to) => to > 0 && to < run.length - 1 && run[to]!.surface !== 'plaza',
    );
    if (steps.length > 0)
      due(planner, policy, 'run', run[steps[0]!]!, alongside(planner, run, steps, [side]));
  }
};

export const planStreetlights = (input: LightInput): LightPlan => {
  const surfaces = new Map<string, string>();
  for (const { ground } of input.zones)
    for (const { x, z, surface } of ground)
      if (surface === 'plaza' || surface === 'bridge') surfaces.set(cellKey(x, z), surface);
  const road = roadOf(
    input.zones.flatMap(({ lines }, zone) => lines.map((line) => ({ ...line, zone }))),
    surfaces,
    (light) => input.policies.get(light ?? '')?.spacing !== undefined,
  );
  const reach = Math.max(
    1,
    ...[...input.policies.values()].map((policy) => policy.separation),
    ...input.fixed.map((light) => light.away),
  );
  const planner: Planner = {
    input,
    ground: input.zones.map(
      ({ ground }) => new Map(ground.map((cell) => [cellKey(cell.x, cell.z), cell])),
    ),
    near: new WorldSpatialBins(32),
    reach,
    lamps: [],
    omissions: [],
    candidates: 0,
  };
  for (const { x, z, away } of input.fixed) note(planner, x, z, away);
  for (const found of road.anchors) anchor(planner, found);
  for (const run of road.runs) divide(planner, run);
  const { lamps, omissions, candidates } = planner;
  return { lamps, omissions, candidates };
};
