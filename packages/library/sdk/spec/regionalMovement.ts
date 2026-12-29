/**
 * How residents and animals of a regional world walk, and how a way across it is found.
 *
 * A walk is a closed loop from the placement of an actor, so where it stands follows from its id,
 * the ground around its home and the time alone: a tile may leave and return, loads may arrive in
 * any order and a still picture starts over, without any state to keep or to double. Hosts run
 * the `movement` cases of `regionalVectors.json` and stand their actors on the same cells. The
 * places of a walk are picked by 32-bit FNV-1a of `id/index` over the cells reachable from home,
 * in the order the search from home found them.
 *
 * Positions are blocks in X and Z and half-block ticks in Y. Neighbours are taken in the order
 * +X, +Z, -X, -Z.
 */

export const REGIONAL_MOVEMENT = {
  /** Blocks around its home that an actor walks in. */
  radius: 8,
  /** Places it visits before it comes home. */
  stops: 3,
  /** Ticks one step may climb or drop. */
  climbTicks: 2,
  /** Cells a search looks at before it gives up. */
  searchCells: 65_536,
} as const;

/**
 * The tick of walkable ground in a column. `null` where nobody stands, which holds for every column
 * outside the world; `undefined` only for a column of a tile that exists and is not loaded.
 */
export type RegionalGround = (x: number, z: number) => number | null | undefined;

export type RegionalCell = readonly [x: number, z: number, tick: number];

export type RegionalWay =
  | { readonly status: 'found'; readonly cells: readonly RegionalCell[] }
  | { readonly status: 'no-path' | 'unavailable' };

const STEPS = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;

type Crossing = (from: RegionalCell, to: RegionalCell) => boolean | undefined;
function regionalFrontier(start: RegionalCell, cross: Crossing) {
  const order: RegionalCell[] = [start];
  const from = new Map<string, RegionalCell | null>([[start.join(), null]]);
  const visit = (cell: RegionalCell, x: number, z: number, y: number) => {
    if (
      Math.abs(y - cell[2]) > REGIONAL_MOVEMENT.climbTicks ||
      order.length >= REGIONAL_MOVEMENT.searchCells
    )
      return;
    const next: RegionalCell = [x, z, y];
    const key = next.join();
    if (from.has(key)) return;
    if (!cross(cell, next)) return;
    from.set(key, cell);
    order.push(next);
  };
  const wayTo = (end: RegionalCell): RegionalCell[] | undefined => {
    if (!from.has(end.join())) return;
    const way: RegionalCell[] = [];
    for (let cell: RegionalCell | null = end; cell; cell = from.get(cell.join()) ?? null)
      way.push(cell);
    return way.reverse();
  };
  return { order, visit, wayTo };
}

/** Breadth first from `start`, over the cells `within` allows, until `goal` is reached. */
const flood = (
  ground: RegionalGround,
  start: RegionalCell,
  within: (x: number, z: number) => boolean,
  cross: Crossing,
  goal?: RegionalCell,
  floors?: (x: number, z: number) => readonly number[],
) => {
  let unloaded = false;
  const { order, visit, wayTo } = regionalFrontier(start, (a, b) => {
    const allowed = cross(a, b);
    if (allowed === undefined) unloaded = true;
    return allowed;
  });
  for (let at = 0; at < order.length && order.length < REGIONAL_MOVEMENT.searchCells; at += 1) {
    const cell = order[at]!;
    if (goal && cell.every((n, i) => goal[i] === n)) break;
    for (const [dx, dz] of STEPS) {
      const x = cell[0] + dx;
      const z = cell[1] + dz;
      if (!within(x, z)) continue;
      const tick = ground(x, z);
      if (tick === undefined) {
        unloaded = true;
        continue;
      }
      if (tick !== null) visit(cell, x, z, tick);
      for (const y of floors?.(x, z) ?? []) visit(cell, x, z, y);
    }
  }
  return {
    order,
    wayTo,
    cut: unloaded || order.length >= REGIONAL_MOVEMENT.searchCells,
  };
};

/**
 * The shortest way between two columns. `unavailable` says that the loaded ground or the bound of
 * the search does not tell whether there is one.
 */
export const findRegionalWay = (
  ground: RegionalGround,
  from: readonly [number, number, number?],
  to: readonly [number, number, number?],
  floors: (x: number, z: number) => readonly number[],
  cross: Crossing,
): RegionalWay => {
  const resolve = ([x, z, y]: typeof from) => {
    const road = ground(x, z);
    if (road === undefined || y === undefined || y === road) return road;
    return floors(x, z).includes(y) ? y : null;
  };
  const start = resolve(from),
    end = resolve(to);
  if (start === undefined || end === undefined) return { status: 'unavailable' };
  if (start === null || end === null) return { status: 'no-path' };
  const goal: RegionalCell = [to[0], to[1], end];
  const found = flood(ground, [from[0], from[1], start], () => true, cross, goal, floors);
  const cells = found.wayTo(goal);
  return cells ? { status: 'found', cells } : { status: found.cut ? 'unavailable' : 'no-path' };
};

/** FNV-1a over the UTF-8 bytes. */
const hash = (text: string): number =>
  new TextEncoder()
    .encode(text)
    .reduce((h, byte) => Math.imul(h ^ byte, 0x01000193) >>> 0, 0x811c9dc5);

export interface RegionalActor {
  /** The id of its placement. */
  readonly id: string;
  /** Its home, in blocks. */
  readonly x: number;
  readonly z: number;
  /** Blocks per second, and the seconds it stays at each place. */
  readonly speed: number;
  readonly dwell: number;
}

export interface RegionalPose {
  readonly x: number;
  readonly z: number;
  readonly tick: number;
  /** Quarter turn it faces, as for placements: 0 is +Z, 1 is +X. */
  readonly turn: 0 | 1 | 2 | 3;
  readonly walking: boolean;
}

/**
 * The legs of the loop an actor walks, or `undefined` while ground within its radius is unloaded
 * or its home is no place to stand.
 */
export const planRegionalWalk = (
  ground: RegionalGround,
  { id, x, z }: Pick<RegionalActor, 'id' | 'x' | 'z'>,
): readonly (readonly RegionalCell[])[] | undefined => {
  const [hx, hz] = [Math.floor(x), Math.floor(z)];
  const { radius, stops } = REGIONAL_MOVEMENT;
  const within = (cx: number, cz: number) => (cx - hx) ** 2 + (cz - hz) ** 2 <= radius ** 2;
  for (let dz = -radius; dz <= radius; dz += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      if (within(hx + dx, hz + dz) && ground(hx + dx, hz + dz) === undefined) return undefined;
    }
  }
  const tick = ground(hx, hz);
  if (typeof tick !== 'number') return undefined;
  const home: RegionalCell = [hx, hz, tick];
  const reachable = flood(ground, home, within, () => true).order;
  const places = Array.from(
    { length: stops },
    (_, at) => reachable[hash(`${id}/${at}`) % reachable.length]!,
  );
  const legs: (readonly RegionalCell[])[] = [];
  let here = home;
  for (const next of [...places, home]) {
    // A step down may not lead back up, so a place without a way from here is passed over.
    const way = flood(ground, here, within, () => true, next).wayTo(next);
    if (!way) continue;
    legs.push(way);
    here = next;
  }
  return legs;
};

const turnOf = (dx: number, dz: number): RegionalPose['turn'] =>
  dz > 0 ? 0 : dx > 0 ? 1 : dz < 0 ? 2 : 3;

/** Where the actor stands `seconds` into the simulation. */
export const regionalPoseAt = (
  legs: readonly (readonly RegionalCell[])[],
  { speed, dwell }: Pick<RegionalActor, 'speed' | 'dwell'>,
  seconds: number,
): RegionalPose => {
  const spans = legs.map((leg) => (speed > 0 ? (leg.length - 1) / speed : 0) + dwell);
  const period = spans.reduce((sum, span) => sum + span, 0);
  let left = period > 0 ? seconds % period : 0;
  let at = 0;
  while (at < legs.length - 1 && left >= spans[at]!) left -= spans[at++]!;
  const leg = legs[at]!;
  const along = Math.min(leg.length - 1, left * Math.max(0, speed));
  const step = Math.min(leg.length - 2, Math.floor(along));
  const from = leg[Math.max(0, step)]!;
  const to = leg[step + 1] ?? from;
  const t = Math.max(0, along - Math.max(0, step));
  return {
    x: from[0] + 0.5 + (to[0] - from[0]) * t,
    z: from[1] + 0.5 + (to[1] - from[1]) * t,
    tick: from[2] + (to[2] - from[2]) * t,
    turn: leg.length > 1 ? turnOf(to[0] - from[0], to[1] - from[1]) : 0,
    walking: along < leg.length - 1,
  };
};

/** A case of `regionalVectors.json` under `movement`: a way, or the pose of its actor. */
export interface RegionalMovementCase {
  /** Rows of Z, columns of X from `origin`: a digit is walkable ground at that tick, a space is
   * unloaded, anything else is taken. */
  readonly rows: readonly string[];
  readonly upper?: readonly string[];
  readonly origin: readonly number[];
  readonly from?: readonly number[];
  readonly to?: readonly number[];
  /** Columns of the world, `[minX, minZ, maxX, maxZ]` without the upper ones. */
  readonly world?: readonly number[];
  /** The column the actor is at home in. */
  readonly home?: readonly number[];
  readonly milliseconds?: number;
}

/**
 * What a host answers to a case: the way, or the pose with X, Z and tick in thousandths, or
 * `null` while the actor is suspended.
 */
export const answerRegionalCase = (
  actor: { readonly id: string; readonly blocksPerSecond: number; readonly dwellSeconds: number },
  { rows, upper, origin, world, from, to, home, milliseconds = 0 }: RegionalMovementCase,
): unknown => {
  const ground: RegionalGround = (x, z) => {
    if (world && (x < world[0]! || z < world[1]! || x >= world[2]! || z >= world[3]!)) return null;
    const mark = rows[z - origin[1]!]?.[x - origin[0]!];
    return mark === ' ' ? undefined : mark === undefined || mark === '#' ? null : Number(mark);
  };
  if (!home)
    return findRegionalWay(
      ground,
      [from![0]!, from![1]!, from![2]],
      [to![0]!, to![1]!, to![2]],
      (x, z) => {
        const value = upper?.[z - origin[1]!]?.[x - origin[0]!];
        return value ? [Number(value)] : [];
      },
      () => true,
    );
  const walker = {
    id: actor.id,
    x: home[0]! + 0.5,
    z: home[1]! + 0.5,
    speed: actor.blocksPerSecond,
    dwell: actor.dwellSeconds,
  };
  const legs = planRegionalWalk(ground, walker);
  if (!legs) return null;
  const { x, z, tick, turn, walking } = regionalPoseAt(legs, walker, milliseconds / 1000);
  const thousandths = (value: number) => Math.round(value * 1000);
  return { x: thousandths(x), z: thousandths(z), tick: thousandths(tick), turn, walking };
};
