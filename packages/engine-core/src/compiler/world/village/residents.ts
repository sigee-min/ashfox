import type {
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldVillageProp,
} from '../contract';
import { hash2d, type Xz } from './contract';
import type { WorldLifeActivity, WorldLifeLoop, WorldResident, WorldTrade } from './lifeTypes';
import { cellsBeside, headingDeg, traceLoop, type LifeSpot } from './lifeLoop';
import { BENCH_SEAT } from './propCatalog';
import { buildingRoleProfile, type YardKit } from './roles';
import type { VillageWalk } from './walkGrid';
import {
  WORLD_TIME_STAGES,
  type WorldNpcArchetype,
} from '../../../../../../packages/library/sdk/spec/worldManifest';

/** Enough people to fill a market street without one behind every window. */
const MAX_RESIDENTS = 24;
const DOOR_DWELL_S = 20;

const TRADES: Readonly<Record<YardKit, WorldTrade | null>> = {
  cottage: 'villager',
  shopfront: 'shopkeeper',
  forge: 'smith',
  inn: 'innkeeper',
  farm: 'farmer',
  civic: null,
  none: null,
};

interface Pursuit {
  readonly activity: WorldLifeActivity;
  readonly dwellS: number;
  readonly sides: Parameters<typeof cellsBeside>[2];
  /** Seated people look the way the seat does; everyone else looks at what they are doing. */
  readonly outward?: true;
}

const ALL_SIDES = ['front', 'left', 'right', 'back'] as const;
const CHORE: Pursuit = { activity: 'chores', dwellS: 14, sides: ALL_SIDES };

/** What a villager does at each kind of prop. */
const PURSUITS: Readonly<Record<string, Pursuit>> = {
  well: { activity: 'draw_water', dwellS: 12, sides: ALL_SIDES },
  fountain: { activity: 'draw_water', dwellS: 12, sides: ALL_SIDES },
  market_stall: { activity: 'browse', dwellS: 15, sides: ['front', 'left', 'right'] },
  bench: { activity: 'sit', dwellS: 30, sides: ['front'], outward: true },
  notice_board: { activity: 'read_notices', dwellS: 10, sides: ['front'] },
  bus_shelter: { activity: 'watch', dwellS: 16, sides: ['front'] },
  vending_machine: { activity: 'browse', dwellS: 10, sides: ['front'] },
  cafe_table_set: { activity: 'browse', dwellS: 18, sides: ALL_SIDES },
  anvil: { activity: 'smith', dwellS: 40, sides: ALL_SIDES },
  coal_pile: CHORE,
  trough: CHORE,
  woodpile: CHORE,
  garden: CHORE,
  laundry: CHORE,
  crates: CHORE,
  barrels: CHORE,
  hay: CHORE,
};
const YARD_WORK: Readonly<Record<WorldTrade, readonly string[]>> = {
  villager: ['garden', 'laundry', 'woodpile'],
  farmer: ['hay', 'garden', 'woodpile'],
  smith: ['anvil', 'coal_pile', 'trough'],
  shopkeeper: ['crates', 'barrels'],
  innkeeper: ['barrels', 'trough'],
  guard: [],
  commuter: [],
};

const seatContact = ({ position: [x, y, z], scale }: WorldVillageProp) =>
  [x, y + (BENCH_SEAT.layer + 1) * BENCH_SEAT.voxelM * scale, z] as const;

/** The connected streets most front doors open onto. */
const largestNeighbourhood = (walk: VillageWalk, doors: readonly number[]): ReadonlySet<number> => {
  let best: ReadonlySet<number> = new Set();
  let count = 0;
  const counts = new Map<number, number>();
  for (const cell of doors) counts.set(cell, (counts.get(cell) ?? 0) + 1);
  let remaining = doors.length;
  // Map order is door order, including when multiple thresholds share a cell.
  for (const seed of counts.keys()) {
    if (remaining <= count) break;
    const patch = walk.patchFrom(seed);
    let n = 0;
    for (const cell of patch) {
      n += counts.get(cell) ?? 0;
      counts.delete(cell);
    }
    if (n > count) [best, count] = [patch, n];
    remaining -= n;
  }
  return best;
};

type Destination = 'water' | 'notices' | 'shopping' | 'rest' | 'morning' | 'midday';

const DESTINATIONS: Readonly<Record<string, readonly Destination[]>> = {
  well: ['water'],
  fountain: ['water', 'morning'],
  notice_board: ['notices'],
  market_stall: ['shopping'],
  bench: ['rest', 'midday'],
  bus_shelter: ['morning'],
  vending_machine: ['morning', 'midday'],
  cafe_table_set: ['midday'],
};

const YARD_KINDS = new Set(Object.values(YARD_WORK).flat());

class SettlementLife {
  private readonly destinations = new Map<Destination, (readonly LifeSpot[])[]>();
  private readonly yards = new Map<string, WorldVillageProp>();

  private readonly hub: ReadonlySet<number>;
  private readonly spots = new Map<string, readonly LifeSpot[]>();

  constructor(
    private readonly walk: VillageWalk,
    props: readonly WorldVillageProp[],
    doors: readonly number[],
  ) {
    this.hub = largestNeighbourhood(walk, doors);
    for (const prop of props) {
      const groups = DESTINATIONS[prop.kind];
      if (groups) this.addDestination(prop, groups);
      this.indexYard(prop);
    }
  }

  private addDestination(prop: WorldVillageProp, groups: readonly Destination[]): void {
    const spots = this.spotsOf(prop);
    if (!spots.length) return;
    for (const group of groups) {
      const list = this.destinations.get(group);
      if (list) list.push(spots);
      else this.destinations.set(group, [spots]);
    }
  }

  private indexYard(prop: WorldVillageProp): void {
    // Aliases can contain underscores. Preserve first-prefix ownership even if unreachable.
    const { id } = prop;
    if (!YARD_KINDS.has(prop.kind)) return;
    for (let i = id.indexOf('_', prop.kind.length + 1); i >= 0; i = id.indexOf('_', i + 1)) {
      const prefix = id.slice(0, i);
      if (!this.yards.has(prefix)) this.yards.set(prefix, prop);
    }
  }

  spotAt(cell: number, look: Omit<LifeSpot, 'cell'>): LifeSpot | null {
    return this.hub.has(cell) ? { cell, ...look } : null;
  }

  private spotsOf(prop: WorldVillageProp): readonly LifeSpot[] {
    const known = this.spots.get(prop.id);
    if (known) return known;
    const pursuit = PURSUITS[prop.kind];
    const made = !pursuit
      ? []
      : cellsBeside(this.walk, prop, pursuit.sides).flatMap((cell) => {
          const [x, , z] = this.walk.pointOf(cell);
          const facingDeg = pursuit.outward
            ? Math.round(prop.facingDeg)
            : headingDeg([x, z], [prop.position[0], prop.position[2]]);
          const { activity, dwellS } = pursuit;
          const seat = activity === 'sit' ? seatContact(prop) : undefined;
          return (
            this.spotAt(cell, { activity, dwellS, facingDeg, ...(seat ? { seat } : {}) }) ?? []
          );
        });
    this.spots.set(prop.id, made);
    return made;
  }

  /** The `turn`-th place in the village to pursue something, so neighbours spread out. */
  public(group: Destination, turn: number): readonly LifeSpot[] {
    const all = this.destinations.get(group);
    if (!all) return [];
    const at = all[turn % all.length]!;
    return [at[Math.floor(turn / all.length) % at.length]!];
  }

  /** Work waiting in one building's own yard. */
  own(alias: string, kinds: readonly string[]): readonly LifeSpot[] {
    return kinds.flatMap((kind) => {
      const prop = this.yards.get(`${kind}_${alias}`);
      return prop ? this.spotsOf(prop).slice(0, 1) : [];
    });
  }
}

const doorCell = (walk: VillageWalk, p: WorldCompiledPlacement): number =>
  p.doorThreshold ? walk.cellAt(p.doorThreshold[0], p.doorThreshold[1]) : -1;

const doorSpot = (
  life: SettlementLife,
  walk: VillageWalk,
  p: WorldCompiledPlacement,
): LifeSpot | null => {
  const cell = doorCell(walk, p);
  if (cell < 0) return null;
  const facingDeg = (p.facingDeg + 180) % 360;
  return life.spotAt(cell, { activity: 'door', dwellS: DOOR_DWELL_S, facingDeg });
};

const isNotNull = <T>(v: T | null): v is T => v !== null;

const fieldSpots = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
  turn: number,
): readonly LifeSpot[] => {
  const plots = s.village?.farmPlots ?? [];
  const plot = plots[turn % Math.max(1, plots.length)];
  if (!plot) return [];
  const reach = Math.max(1, Math.min(plot.size[0], plot.size[1]) * 0.25);
  return [
    [reach, 0],
    [0, reach],
    [-reach, -reach],
  ]
    .map(([dx, dz]) =>
      life.spotAt(walk.cellAt(plot.center[0] + dx!, plot.center[1] + dz!), {
        activity: 'tend_field',
        dwellS: 25,
        facingDeg: Math.round(plot.facingDeg),
      }),
    )
    .filter(isNotNull);
};

interface Household {
  readonly home: LifeSpot;
  readonly alias: string;
  readonly trade: WorldTrade;
  readonly turn: number;
}

/** Morning chores and water, a day's work with errands, then an evening out; nights are indoors. */
const dailyLoops = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
  tavern: LifeSpot | null,
  { home, alias, trade, turn }: Household,
): readonly WorldLifeLoop[] => {
  const work = life.own(alias, YARD_WORK[trade]);
  const fields = trade === 'farmer' ? fieldSpots(s, walk, life, turn) : [];
  const water = life.public('water', turn);
  const errands = life.public(turn % 3 === 2 ? 'notices' : 'shopping', turn);
  const rest = life.public('rest', turn);
  const evening = tavern && trade !== 'innkeeper' && turn % 3 !== 1 ? [tavern, ...rest] : rest;
  return [
    traceLoop(walk, ['dawn'], home, [...water, ...work.slice(0, 1)]),
    traceLoop(walk, ['noon'], home, [...work, ...fields, ...errands, ...rest.slice(turn % 2)]),
    traceLoop(walk, ['golden_hour'], home, [...work.slice(0, 1), ...evening]),
  ].filter(isNotNull);
};

const WATCH_POSTS = 4;

/** Gates and street ends in order around the village, so a patrol circles it. */
const watchRound = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
): readonly LifeSpot[] => {
  const [cx, cz] = s.village!.plazaCenter;
  const ends = s
    .village!.lanes.filter((l) => !l.targetAlias && l.points.length > 0)
    .flatMap((l): readonly Xz[] =>
      [l.points[0]!, l.points[l.points.length - 1]!].map(([x, , z]) => [x, z]),
    );
  const angle = ([x, z]: Xz): number => Math.atan2(z - cz, x - cx);
  const far = ([x, z]: Xz): number => Math.hypot(x - cx, z - cz);
  const posts: Xz[] = [];
  for (const p of [...ends].sort((a, b) => far(b) - far(a) || angle(a) - angle(b))) {
    if (posts.length >= WATCH_POSTS || far(p) < s.village!.plazaRadius) break;
    if (posts.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 12)) continue;
    posts.push(p);
  }
  return posts
    .sort((a, b) => angle(a) - angle(b))
    .map((p) =>
      life.spotAt(walk.cellAt(p[0], p[1]), {
        activity: 'watch',
        dwellS: 12,
        facingDeg: headingDeg([cx, cz], p),
      }),
    )
    .filter(isNotNull);
};

const GUARD_POSTS: ReadonlySet<string> = new Set(['watchtower', 'keep', 'gate']);

const homesOf = (s: WorldCompiledSettlement): readonly WorldCompiledPlacement[] => {
  const homes = s.placements.filter(
    (p) => p.role !== 'barn' && p.role !== 'mill' && TRADES[buildingRoleProfile(p.role).yard],
  );
  // Trades first; beyond the limit, chance picks which cottages stay quiet.
  const rank = (p: WorldCompiledPlacement): number =>
    (p.role === 'dwelling' || p.role === 'row_house' ? 1 : 0) +
    hash2d(p.position[0], p.position[2], 701) * 0.9;
  return [...homes].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_RESIDENTS);
};

const commuterLoops = (
  walk: VillageWalk,
  life: SettlementLife,
  doors: readonly LifeSpot[],
  home: LifeSpot,
  turn: number,
): readonly WorldLifeLoop[] => {
  const stopA = life.public('morning', turn);
  const stopB = life.public('midday', turn + 1);
  const peer = doors.length > 1 ? [doors[(turn + 1) % doors.length]!] : [];
  const morning = [...stopA, ...peer];
  const midday = [...stopA, ...stopB, ...peer];
  const evening = [...stopB, ...stopA];
  const loops = [
    traceLoop(walk, ['dawn'], home, morning),
    traceLoop(walk, ['noon'], home, midday),
    traceLoop(walk, ['golden_hour'], home, evening),
  ];
  if (turn % 2 === 0) loops.push(traceLoop(walk, ['night'], home, [...stopB, ...peer]));
  return loops.filter(isNotNull);
};

const planModernCommuters = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
): readonly WorldResident[] => {
  const candidates = s.placements
    .map((p) => ({ p, home: doorSpot(life, walk, p) }))
    .filter((entry): entry is { p: WorldCompiledPlacement; home: LifeSpot } => entry.home !== null)
    .slice(0, MAX_RESIDENTS);
  const doorSpots = candidates.map((c) => c.home);
  return candidates.flatMap(({ p, home }, turn) => {
    const loops = commuterLoops(walk, life, doorSpots, home, turn);
    return loops.length === 0
      ? []
      : [
          {
            id: `resident_${s.name}_${p.alias}`,
            settlement: s.name,
            home: p.alias,
            trade: 'commuter' as const,
            archetype: archetypeOf('commuter', `resident_${s.name}_${p.alias}`),
            loops,
          },
        ];
  });
};

const TRADE_ARCHETYPES: Readonly<Record<Exclude<WorldTrade, 'commuter'>, WorldNpcArchetype>> = {
  villager: 'npc_villager',
  farmer: 'npc_farmer',
  smith: 'npc_smith',
  shopkeeper: 'npc_merchant',
  innkeeper: 'npc_merchant',
  guard: 'npc_guard',
};
const COMMUTER_ARCHETYPES: readonly WorldNpcArchetype[] = [
  'npc_commuter_suit',
  'npc_commuter_casual',
  'npc_commuter_coat',
];

/** FNV-1a of a resident id: the same id always wears the same commuter outfit. */
const residentHash = (id: string): number => {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
};

/** The showcase humanoid a resident renders as: by trade, or by id hash for modern commuters. */
const archetypeOf = (trade: WorldTrade, id: string): WorldNpcArchetype =>
  trade === 'commuter'
    ? COMMUTER_ARCHETYPES[residentHash(id) % COMMUTER_ARCHETYPES.length]!
    : TRADE_ARCHETYPES[trade];

/** Gives each home someone whose day runs between real doors, wells, stalls, benches and work. */
export const planResidents = (
  s: WorldCompiledSettlement,
  getWalk: () => VillageWalk,
): readonly WorldResident[] => {
  if (!s.village || !s.placements.some((p) => p.doorThreshold)) return [];
  const walk = getWalk();
  const doors = s.placements.map((p) => doorCell(walk, p)).filter((c) => walk.isOpen(c));
  if (doors.length === 0) return [];
  const life = new SettlementLife(walk, s.village.props, doors);
  if (s.regime === 'modern_urban') return planModernCommuters(s, walk, life);
  return planVillageResidents(s, walk, life);
};

const planVillageResidents = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
): readonly WorldResident[] => {
  const inn = s.placements.find((p) => p.role === 'inn');
  const tavern = inn ? doorSpot(life, walk, inn) : null;
  const person = (
    p: WorldCompiledPlacement,
    trade: WorldTrade,
    loops: readonly WorldLifeLoop[],
  ): readonly WorldResident[] =>
    loops.length === 0
      ? []
      : [
          {
            id: `resident_${s.name}_${p.alias}`,
            settlement: s.name,
            home: p.alias,
            trade,
            archetype: archetypeOf(trade, `resident_${s.name}_${p.alias}`),
            loops,
          },
        ];
  const folk = homesOf(s).flatMap((p, turn) => {
    const home = doorSpot(life, walk, p);
    if (!home) return [];
    const trade = TRADES[buildingRoleProfile(p.role).yard]!;
    return person(
      p,
      trade,
      dailyLoops(s, walk, life, tavern, { home, alias: p.alias, trade, turn }),
    );
  });
  const posts = s.placements.filter((p) => p.role && GUARD_POSTS.has(p.role));
  const guards = posts.slice(0, 2).flatMap((p, i) => {
    const home = doorSpot(life, walk, p);
    if (!home) return [];
    const round = watchRound(s, walk, life);
    const rounds = i === 0 ? round : [...round].reverse();
    const loop = traceLoop(walk, WORLD_TIME_STAGES, home, rounds);
    return person(p, 'guard', loop ? [loop] : []);
  });
  return [...folk, ...guards];
};
