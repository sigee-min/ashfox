/**
 * The one place that decides where a road light stands, over all zones at once. Fixtures already
 * set are reserved first, then junction corners and entrances take lamps, then the runs between
 * them are divided evenly, sides in turn. A lamp stands on level ground or, where the ground round
 * it slopes gently, on a one-block plinth; what has no legal spot nearby is left out with why.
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

/** Cells to look out from the middle of a street, and past its way for a legal spot. */
const REACH = 16;
const BANDS = 3;
/** Steps along a run a lamp may move from where it is due. */
const SLIDES = [0, 1, -1, 2, -2, 3, -3];
const FOOT_MAY = RESERVED.side | RESERVED.hedge;
const STANDS_NOT = RESERVED.street | RESERVED.walk | RESERVED.sight | RESERVED.house;
const KEPT_CLEAR = RESERVED.walk | RESERVED.sight | RESERVED.taken;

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

/** The first legal spot outward from a road cell, past the way itself. */
const outward = (
  planner: Planner,
  node: RoadNode,
  policy: LightPolicy,
  { dx, dz }: { dx: number; dz: number },
  face: CardinalDir,
): Stood | Omission => {
  let why: Omission | undefined;
  for (let d = 1, tried = 0; d <= REACH && tried < BANDS; d += 1) {
    const cell = { x: node.x + dx * d, z: node.z + dz * d };
    if (flagged(planner, cell.x, cell.z, RESERVED.street)) continue;
    tried += 1;
    const stood = standAt(planner, node.zone, policy, cell, face);
    if (typeof stood !== 'string') return stood;
    why ??= stood;
  }
  return why ?? 'occupied';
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

interface Try {
  readonly node: RoadNode;
  readonly out: { dx: number; dz: number };
  readonly face: CardinalDir;
}

/** Sets a lamp at the first of the tries that holds one, else notes why the first did not. */
const due = (
  planner: Planner,
  policy: LightPolicy,
  kind: LightPlan['omissions'][number]['due'],
  tries: readonly Try[],
) => {
  planner.candidates += 1;
  let why: Omission | undefined;
  for (const { node, out, face } of tries) {
    const stood = outward(planner, node, policy, out, face);
    if (typeof stood !== 'string') return keep(planner, node.zone, policy, stood);
    why ??= stood;
  }
  const { x, z } = tries[0]!.node;
  planner.omissions.push({ at: `${x},${z}`, due: kind, reason: why! });
};

const CORNERS = [
  { dx: -1, dz: -1 },
  { dx: 1, dz: -1 },
  { dx: 1, dz: 1 },
  { dx: -1, dz: 1 },
] as const;

const anchor = (planner: Planner, { kind, node, run }: Anchor) => {
  const policy = planner.input.policies.get(node.light ?? '');
  if (!policy) return;
  if (kind === 'junction') {
    for (const out of CORNERS)
      due(planner, policy, kind, [{ node, out, face: { dx: -out.dx as -1 | 1, dz: 0 } }]);
    return;
  }
  const tries = [0, 1, 2, 3]
    .filter((at) => at < run.length)
    .flatMap((at) => [-1, 1].map((side) => ({ node: run[at]!, ...across(run, at, side) })));
  due(planner, policy, kind, tries);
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
    const tries = SLIDES.map((slide) => at + slide)
      .filter((to) => to > 0 && to < run.length - 1 && run[to]!.surface !== 'plaza')
      .map((to) => ({ node: run[to]!, ...across(run, to, side) }));
    if (tries.length > 0) due(planner, policy, 'run', tries);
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
