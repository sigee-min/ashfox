import {
  WORLD_TIME_STAGES,
  type WorldTimeStage,
} from '../../../../../library/sdk/spec/worldManifest';
import { hash2d } from '../../../math/noise';
import type { Vec3 } from '../../../model/identity';
import type { ThemeLife } from '../biome';
import type {
  BoulevardSection,
  Destination,
  PropSide,
  ResidentPursuit,
  SettlementTheme,
  WorldAnimal,
  WorldBirdFlock,
  WorldCompiledLane,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldLifeLoop,
  WorldLifeStop,
  WorldResident,
  WorldVehicleLoop,
  WorldVillageProp,
} from '../contract';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
  placementLocalOffset,
  WorldSpatialBins,
} from '../footprint';
import { streetSection } from '../roadCore';
import { corridorTrips, worldPoint } from './boulevard';
import { BENCH_SEAT } from './dressing';
import type { FixtureCatalog } from '../contract';
import { fixtureSpecOf } from './fixtures';
import { isArterialLane, isSecondaryOrAlley, laneLength } from './lanes';
import {
  type CorridorSite,
  headingDeg,
  type LitBuilding,
  sampleBoulevardGradeY,
  siteProfile,
  type Xz,
} from './contract';
import { largestYardPatch, type VillageWalk } from './nav';
import { round2 } from '@ashfox/internal-contracts';

export interface LifeThemes {
  readonly life: ReadonlyMap<SettlementTheme, ThemeLife>;
  readonly boulevard: SettlementTheme;
}

export const lifeSites = (
  settlements: readonly WorldCompiledSettlement[],
  sections: readonly BoulevardSection[],
  themes?: LifeThemes,
): readonly (WorldCompiledSettlement | CorridorSite)[] => {
  if (!themes || !sections.length) return settlements;
  const walls = new Map(settlements.map((s) => [s.boulevardIndex, s]));
  const theme = themes.boulevard;
  const corridors = themes.life.get(theme)!.corridors;
  return [
    ...settlements.filter((s) => s.boulevardIndex === undefined),
    ...sections.map((section, i) => {
      const wall = walls.get(i);
      return {
        section,
        theme,
        corridors,
        radius: wall?.radius ?? section.length / 2,
        name: wall?.name ?? section.name,
        placements: wall?.placements ?? [],
      };
    }),
  ];
};
/** A cell where something is done. */
interface LifeSpot {
  readonly cell: number;
  readonly activity: string;
  readonly facingDeg: number;
  readonly dwellS: number;
  readonly seat?: Vec3;
}

const SIDE_DIR: Readonly<Record<PropSide, Xz>> = {
  front: [0, 1],
  left: [-1, 0],
  right: [1, 0],
  back: [0, -1],
};

const STAND_OFF_M = [0.55, 0.9, 1.3] as const;

/** Open cells beside a prop, in side order. */
const cellsBeside = (
  walk: VillageWalk,
  prop: WorldVillageProp,
  half: Xz,
  sides: readonly PropSide[],
): readonly number[] => {
  const rad = (prop.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  return sides.flatMap((side) => {
    const [dx, dz] = SIDE_DIR[side];
    for (const off of STAND_OFF_M) {
      const [x, z] = [dx * (half[0] + off), dz * (half[1] + off)];
      const cell = walk.cellAt(prop.position[0] + c * x + s * z, prop.position[2] - s * x + c * z);
      if (walk.isOpen(cell)) return [cell];
    }
    return [];
  });
};

/** Drops points a straight level stride passes over anyway; stops always keep theirs. */
const isPassedStraight = (a: Vec3, b: Vec3, c: Vec3): boolean =>
  b[0] - a[0] === c[0] - b[0] && b[2] - a[2] === c[2] - b[2] && a[1] === b[1] && b[1] === c[1];

/**
 * Walks from `home` through each spot and back along real ground. A spot that cannot be reached is
 * left out; a walk with nowhere to go is no walk. `within` fences the whole walk in.
 */
const traceLoop = (
  walk: VillageWalk,
  stages: readonly WorldTimeStage[],
  home: LifeSpot,
  spots: readonly LifeSpot[],
  within?: ReadonlySet<number>,
): WorldLifeLoop | null => {
  const cells: number[] = [home.cell];
  const stopAt = new Map<number, LifeSpot>([[0, home]]);
  for (const spot of spots) {
    if (spot.cell === home.cell) continue;
    const leg = walk.pathTo(cells[cells.length - 1]!, spot.cell, within);
    if (!leg) continue;
    cells.push(...leg.slice(1));
    stopAt.set(cells.length - 1, spot);
  }
  if (cells.length === 1) return null;
  const back = walk.pathTo(cells[cells.length - 1]!, home.cell, within);
  if (!back) return null;
  cells.push(...back.slice(1));
  const path = cells.map((c) => walk.pointOf(c));
  const points: Vec3[] = [];
  const stops: WorldLifeStop[] = [];
  path.forEach((p, i) => {
    const spot = stopAt.get(i);
    const [before, after] = [path[i - 1], path[i + 1]];
    if (!spot && before && after && isPassedStraight(before, p, after)) return;
    points.push(p);
    if (!spot) return;
    const { activity, facingDeg, dwellS, seat } = spot;
    stops.push({ at: points.length - 1, activity, facingDeg, dwellS, ...(seat ? { seat } : {}) });
  });
  return { stages, points, stops };
};
const DOOR_DWELL_S = 20;

type Profile = SettlementTheme['population'][number];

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

interface ResidentFixture {
  readonly prop: WorldVillageProp;
  readonly half: Xz;
  readonly pursuit: ResidentPursuit;
}

class SettlementLife {
  private readonly destinations = new Map<Destination, (readonly LifeSpot[])[]>();
  private readonly yards = new Map<string, Map<string, ResidentFixture>>();

  private readonly hub: ReadonlySet<number>;

  constructor(
    private readonly walk: VillageWalk,
    props: readonly WorldVillageProp[],
    doors: readonly number[],
    fixtures: FixtureCatalog,
  ) {
    this.hub = largestNeighbourhood(walk, doors);
    for (const prop of props) {
      const spec = fixtureSpecOf(fixtures, prop.asset);
      if (!spec?.pursuit) continue;
      const fixture = { prop, half: spec.half, pursuit: spec.pursuit };
      if (spec.pursuit.groups.length) this.addDestination(fixture);
      if (prop.ownerAlias !== undefined) this.indexYard(prop.ownerAlias, fixture);
    }
  }

  private indexYard(owner: string, fixture: ResidentFixture): void {
    const { kind } = fixture.prop;
    const yard = this.yards.get(owner);
    if (!yard) this.yards.set(owner, new Map([[kind, fixture]]));
    else if (!yard.has(kind)) yard.set(kind, fixture);
  }

  private addDestination(fixture: ResidentFixture): void {
    const spots = this.spotsOf(fixture);
    if (!spots.length) return;
    for (const group of fixture.pursuit.groups) {
      const list = this.destinations.get(group);
      if (list) list.push(spots);
      else this.destinations.set(group, [spots]);
    }
  }

  spotAt(cell: number, look: Omit<LifeSpot, 'cell'>): LifeSpot | null {
    return this.hub.has(cell) ? { cell, ...look } : null;
  }

  private spotsOf({ prop, half, pursuit }: ResidentFixture): readonly LifeSpot[] {
    return cellsBeside(this.walk, prop, half, pursuit.sides).flatMap((cell) => {
      const [x, , z] = this.walk.pointOf(cell);
      const facingDeg = pursuit.outward
        ? Math.round(prop.facingDeg)
        : headingDeg([x, z], [prop.position[0], prop.position[2]]);
      const { activity, dwellS } = pursuit;
      const seat = activity === 'sit' ? seatContact(prop) : undefined;
      return this.spotAt(cell, { activity, dwellS, facingDeg, ...(seat ? { seat } : {}) }) ?? [];
    });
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
    const yard = this.yards.get(alias);
    if (!yard) return [];
    return kinds.flatMap((kind) => {
      const fixture = yard.get(kind);
      return fixture ? this.spotsOf(fixture).slice(0, 1) : [];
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
  readonly profile: Profile;
  readonly turn: number;
}

const scheduledLoops = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
  home: LifeSpot,
  profile: Profile,
) =>
  profile.schedule.flatMap(({ from, to, activity }) => {
    const stages = WORLD_TIME_STAGES.filter((_, i) => {
      const hour = ((i + 1) * 6) % 24;
      return from < to ? hour >= from && hour < to : hour >= from || hour < to;
    });
    if (!stages.length) return [];
    const [x, , z] = walk.pointOf(home.cell);
    const distance = (spot: LifeSpot) => {
      const [dx, , dz] = walk.pointOf(spot.cell);
      return (dx - x) ** 2 + (dz - z) ** 2;
    };
    const stops = s.placements
      .filter((p) => p.building?.activities?.includes(activity))
      .map((p) => doorSpot(life, walk, p))
      .filter(isNotNull)
      .filter((p) => p.cell !== home.cell);
    const goal = stops.sort((a, b) => distance(a) - distance(b))[0];
    return goal ? (traceLoop(walk, stages, home, [{ ...goal, activity }]) ?? []) : [];
  });

/** Morning chores and water, a day's work with errands, then an evening out; nights are indoors. */
const dailyLoops = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
  tavern: LifeSpot | null,
  { home, alias, profile, turn }: Household,
): readonly WorldLifeLoop[] => {
  if (profile.schedule.length) return scheduledLoops(s, walk, life, home, profile);
  const work = life.own(alias, profile.work);
  const fields = profile.fields ? fieldSpots(s, walk, life, turn) : [];
  const water = life.public('water', turn);
  const errands = life.public(turn % 3 === 2 ? 'notices' : 'shopping', turn);
  const rest = life.public('rest', turn);
  const evening = tavern && !profile.host && turn % 3 !== 1 ? [tavern, ...rest] : rest;
  return [
    traceLoop(walk, ['dawn'], home, [...water, ...work.slice(0, 1)]),
    traceLoop(walk, ['noon'], home, [...work, ...fields, ...errands, ...rest.slice(turn % 2)]),
    traceLoop(walk, [WORLD_TIME_STAGES[2]], home, [...work.slice(0, 1), ...evening]),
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

const household = (r: Profile, p: WorldCompiledPlacement) =>
  r.route === 'household' && (!r.yard || r.yard === siteProfile(p.building).yard);

const homesOf = (s: WorldCompiledSettlement, budget: number): readonly WorldCompiledPlacement[] => {
  const homes = s.placements.filter(
    (p) => !p.building?.policy?.nonresident && s.theme!.population.some((r) => household(r, p)),
  );
  // Trades first; beyond the limit, chance picks which cottages stay quiet.
  const rank = (p: WorldCompiledPlacement): number =>
    (p.building?.policy?.residential ? 1 : 0) +
    hash2d(p.position[0], p.position[2], 701, 'decimeter') * 0.9;
  return [...homes].sort((a, b) => rank(a) - rank(b)).slice(0, budget);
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
    traceLoop(walk, [WORLD_TIME_STAGES[2]], home, evening),
  ];
  if (turn % 2 === 0) loops.push(traceLoop(walk, ['night'], home, [...stopB, ...peer]));
  return loops.filter(isNotNull);
};

const planCommuters = (
  choices: readonly Profile[],
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
  budget: number,
): readonly WorldResident[] => {
  const candidates = s.placements
    .map((p) => ({ p, home: doorSpot(life, walk, p) }))
    .filter((entry): entry is { p: WorldCompiledPlacement; home: LifeSpot } => entry.home !== null)
    .slice(0, budget);
  const doorSpots = candidates.map((c) => c.home);
  return candidates.flatMap(({ p, home }, turn) => {
    const id = `resident_${s.name}_${p.alias}`;
    const profile = chooseResident(choices, id);
    const loops = commuterLoops(walk, life, doorSpots, home, turn);
    return person(s.name, id, p.alias, profile, loops);
  });
};

/** FNV-1a of a resident id: the same id always wears the same commuter outfit. */
const residentHash = (id: string): number => {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
};

const chooseResident = (choices: readonly Profile[], id: string) => {
  const hash = residentHash(id);
  if (choices.every((r) => r.share === choices[0]!.share)) return choices[hash % choices.length]!;
  let target = (hash / 2 ** 32) * choices.reduce((sum, r) => sum + r.share, 0);
  return choices.find((r) => (target -= r.share) < 0) ?? choices[choices.length - 1]!;
};

const person = (
  settlement: string,
  id: string,
  home: string,
  profile: Profile,
  loops: readonly WorldLifeLoop[],
): readonly WorldResident[] =>
  loops.length
    ? [
        {
          id,
          settlement,
          home,
          trade: profile.trade,
          carry: profile.carry,
          speedMps: profile.speed,
          model: profile.model,
          loops,
        },
      ]
    : [];

const corridorResidents = (site: CorridorSite, budget: number) => {
  const choices = [...site.corridors.keys()];
  if (!choices.length) return [];
  return corridorTrips(site, budget).flatMap(({ home, loop }, turn) => {
    const id = `resident_${site.name}_${turn}`;
    const profile = chooseResident(choices, id);
    return person(site.name, id, home, profile, [
      { ...loop, stages: site.corridors.get(profile)! },
    ]);
  });
};

/** Gives each home someone whose day runs between real doors, wells, stalls, benches and work. */
export const planResidents = (
  s: WorldCompiledSettlement | CorridorSite,
  getWalk: (() => VillageWalk) | undefined,
  fixtures: FixtureCatalog,
  budget = Infinity,
): readonly WorldResident[] => {
  if (budget <= 0) return [];
  if ('section' in s) return corridorResidents(s, budget);
  if (
    !getWalk ||
    !s.theme?.population.length ||
    !s.village ||
    !s.placements.some((p) => p.doorThreshold)
  )
    return [];
  const walk = getWalk();
  const doors = s.placements.map((p) => doorCell(walk, p)).filter((c) => walk.isOpen(c));
  if (doors.length === 0) return [];
  const life = new SettlementLife(walk, s.village.props, doors, fixtures);
  const commuters = s.theme.population.filter((r) => r.route === 'commute');
  if (commuters.length) return planCommuters(commuters, s, walk, life, budget);
  return planVillageResidents(s, walk, life, budget);
};

const planVillageResidents = (
  s: WorldCompiledSettlement,
  walk: VillageWalk,
  life: SettlementLife,
  budget: number,
): readonly WorldResident[] => {
  const inn = s.placements.find((p) => p.building?.policy?.gather);
  const tavern = inn ? doorSpot(life, walk, inn) : null;
  const patrol = s.theme!.population.filter((r) => r.route === 'patrol');

  const posts = patrol.length ? s.placements.filter((p) => p.building?.policy?.guard_post) : [];
  const guards = posts.slice(0, Math.min(2, budget)).flatMap((p, i) => {
    const home = doorSpot(life, walk, p);
    if (!home) return [];
    const round = watchRound(s, walk, life);
    const rounds = i === 0 ? round : [...round].reverse();
    const loop = traceLoop(walk, WORLD_TIME_STAGES, home, rounds);
    return person(
      s.name,
      `resident_${s.name}_${p.alias}`,
      p.alias,
      chooseResident(patrol, `resident_${s.name}_${p.alias}`),
      loop ? [loop] : [],
    );
  });
  const folk = homesOf(s, budget - guards.length).flatMap((p, turn) => {
    const home = doorSpot(life, walk, p);
    if (!home) return [];
    const choices = s.theme!.population.filter((r) => household(r, p));
    const profile = chooseResident(choices, `resident_${s.name}_${p.alias}`);
    return person(
      s.name,
      `resident_${s.name}_${p.alias}`,
      p.alias,
      profile,
      dailyLoops(s, walk, life, tavern, { home, alias: p.alias, profile, turn }),
    );
  });
  return [...folk, ...guards];
};
/** Ground one herd or brood keeps to. */
interface AnimalYard {
  readonly id: string;
  readonly box: PlacementBox;
  readonly profile: SettlementTheme['animals'][number];
  readonly accepts: (x: number, z: number) => boolean;
}

const DAYLIGHT: readonly WorldTimeStage[] = WORLD_TIME_STAGES.slice(0, -1);

const YARD_RANGE_M = 5;

const selectHerd = (s: WorldCompiledSettlement, habitat: string, roll: number) =>
  s.theme!.animals.find((a) => a.habitat === habitat && (roll -= a.share) < 0);

const FORAGE_SPOTS = 4;

/** Cells a yard needs before anything living fits in it. */
const MIN_YARD_CELLS = 8;

/** Animals forage behind and beside their own house, never in a neighbour's yard. */
const householdYards = (s: WorldCompiledSettlement): readonly AnimalYard[] => {
  const bins = new WorldSpatialBins<PlacementBox>(YARD_RANGE_M * 2);
  for (const p of s.placements) bins.add(placementBounds(p), p);
  return s.placements.flatMap((p): readonly AnimalYard[] => {
    const kit = siteProfile(p.building).yard;
    const [x, , z] = p.position;
    const profile = selectHerd(s, kit, hash2d(x, z, 719, 'decimeter'));
    if (!profile) return [];
    const isOwnGround = (cx: number, cz: number): boolean => {
      if (placementLocalOffset(p, cx, cz)[1] >= p.footprint[1] * 0.5) return false;
      // The home box bounds the search. Only a strictly closer neighbour can displace it.
      const d = distToPlacementBox(p, cx, cz);
      return bins
        .queryRadius(cx, cz, d)
        .every((q) => q === p || distToPlacementBox(q, cx, cz) >= d);
    };
    const footprint: Xz = [p.footprint[0] + YARD_RANGE_M * 2, p.footprint[1] + YARD_RANGE_M * 2];
    return [
      {
        id: p.alias,
        box: { ...p, footprint },
        profile,
        accepts: isOwnGround,
      },
    ];
  });
};

const pastures = (s: WorldCompiledSettlement): readonly AnimalYard[] =>
  (s.village?.farmPlots ?? []).flatMap((f): readonly AnimalYard[] => {
    const profile = selectHerd(s, f.cropKind, hash2d(f.center[0], f.center[1], 743, 'decimeter'));
    if (!profile) return [];
    return [
      {
        id: f.id,
        box: {
          position: [f.center[0], 0, f.center[1]],
          facingDeg: f.facingDeg,
          footprint: f.size,
        },
        profile,
        accepts: () => true,
      },
    ];
  });

/** Connected open cells of a yard, largest patch first in reading order. */
const yardGround = (walk: VillageWalk, yard: AnimalYard): readonly number[] => {
  const b = placementBounds(yard.box);
  const cells: number[] = [];
  for (let z = Math.floor(b.minZ) + 0.5; z < b.maxZ; z += 1) {
    for (let x = Math.floor(b.minX) + 0.5; x < b.maxX; x += 1) {
      const cell = walk.cellAt(x, z);
      if (!walk.isOpen(cell) || walk.isPaved(cell) || !isPointInPlacement(yard.box, x, z, -0.5))
        continue;
      if (yard.accepts(x, z)) cells.push(cell);
    }
  }
  return largestYardPatch(walk, cells);
};

const wander = (
  walk: VillageWalk,
  yard: AnimalYard,
  ground: readonly number[],
  nth: number,
): WorldLifeLoop | null => {
  const [x, , z] = yard.box.position;
  const spot = (k: number): LifeSpot => {
    const roll = hash2d(x + k * 3.1, z - nth * 7.7, 733, 'decimeter');
    const cell = ground[Math.floor(roll * ground.length) % ground.length]!;
    return {
      cell,
      activity: 'forage',
      facingDeg: Math.floor(hash2d(x - k, z + nth, 739, 'decimeter') * 360) % 360,
      dwellS: Math.round(yard.profile.dwell * (1 + roll)),
    };
  };
  const [home, ...rest] = Array.from({ length: FORAGE_SPOTS }, (_, k) => spot(k));
  const stages = yard.profile.daylight ? DAYLIGHT : WORLD_TIME_STAGES;
  return traceLoop(walk, stages, home!, rest, new Set(ground));
};

/** Resolve groups only on connected ground in their selected habitat. */
export const planAnimals = (
  s: WorldCompiledSettlement,
  getWalk: () => VillageWalk,
): readonly WorldAnimal[] => {
  if (!s.theme?.animals.length) return [];
  return [...householdYards(s), ...pastures(s)].flatMap((yard) => {
    const walk = getWalk();
    const ground = yardGround(walk, yard);
    if (ground.length < MIN_YARD_CELLS) return [];
    return Array.from({ length: yard.profile.herd }, (_, i): readonly WorldAnimal[] => {
      const loop = wander(walk, yard, ground, i);
      if (!loop) return [];
      const id = `${yard.profile.model}_${s.name}_${yard.id}_${i + 1}`;
      return [
        {
          id,
          settlement: s.name,
          yard: yard.id,
          species: yard.profile.model,
          feed: yard.profile.feed,
          scale: yard.profile.scale,
          speedMps: yard.profile.speed,
          loops: [loop],
        },
      ];
    }).flat();
  });
};
type Vehicle = SettlementTheme['vehicles'][number];

const MIN_LANE_LEN_M = 12;

const MAX_VEHICLES_PER_SETTLEMENT = 14;

/** Offsets a lane polyline laterally to the right-hand driving side of the carriageway. */
const offsetLanePoints = (
  points: readonly Vec3[],
  lateralM: number,
  direction: 1 | -1,
): readonly Vec3[] =>
  Array.from({ length: points.length }, (_, index) => {
    const i = direction === 1 ? index : points.length - 1 - index;
    const pt = points[i]!;
    const prev = points[i - direction] ?? pt;
    const next = points[i + direction] ?? pt;
    const dx = next[0] - prev[0];
    const dz = next[2] - prev[2];
    const len = Math.hypot(dx, dz) || 1;
    const [rx, rz] = [-dz / len, dx / len];
    return [round2(pt[0] + rx * lateralM), round2(pt[1]), round2(pt[2] + rz * lateralM)] as const;
  });

const laneSpeed = (profile: Vehicle, seq: number) =>
  round2(profile.speed + (seq % 3) * profile.increment);

const buildVehicleLoop = (
  profile: Vehicle,
  settlement: string,
  seq: number,
  points: readonly Vec3[],
  speedMps = laneSpeed(profile, seq),
): WorldVehicleLoop => {
  const { model, kind, colors } = profile;
  const color = Number.parseInt(colors[seq % colors.length]!.slice(1), 16);
  return {
    id: `vehicle_${settlement}_${seq}`,
    settlement,
    kind,
    model,
    color,
    speedMps,
    points,
    closed: false,
    stages: WORLD_TIME_STAGES,
  };
};

const vehicleAt = (fleet: readonly Vehicle[], seq: number) => {
  let index = seq % fleet.reduce((n, v) => n + v.share, 0);
  return fleet.find((v) => (index -= v.share) < 0)!;
};

const boulevardLoops = ({ section, theme, name }: CorridorSite): WorldVehicleLoop[] => {
  const fleet = theme.vehicles.filter((v) => v.lane === 'drive');
  if (!fleet.length || section.length < MIN_LANE_LEN_M) return [];
  return section.carriageways.flatMap((lane) => {
    const bars = new Set(
      section.crossings.map((c) => c.stopBars.find((b) => b.side === lane.side)!.station),
    );
    const stations = [...new Set([...section.gradeProfile.map((p) => p.station), ...bars])].sort(
      (a, b) => lane.direction * (a - b),
    );
    const points = stations.map((station): Vec3 => {
      const [x, z] = worldPoint(section, station, lane.centerOffset);
      return [x, sampleBoulevardGradeY(section.gradeProfile, station), z];
    });
    const holds = stations.flatMap((station, at) => (bars.has(station) ? [{ at, dwellS: 2 }] : []));
    const seq = lane.index + 1;
    const profile = vehicleAt(fleet, seq);
    const speedMps = laneSpeed(profile, seq);
    // Equal pace on one lane. Even a follower passing every hold during its
    // headway must have six horizontal metres of travel left before the leader.
    const gap = 6 * Math.hypot(1, theme.slope) + holds.reduce((d, h) => d + h.dwellS * speedMps, 0);
    const length = Math.max(1, Math.min(4, Math.floor(section.length / gap)));
    return Array.from({ length }, (_, i) => ({
      ...buildVehicleLoop(profile, name, seq + i * section.laneCount, points, speedMps),
      holds,
      phase: (i + seq / (section.laneCount + 1)) / length,
    }));
  });
};

const driveLoops = (
  theme: SettlementTheme,
  settlement: string,
  lanes: readonly WorldCompiledLane[],
  matches: (lane: WorldCompiledLane) => boolean,
): WorldVehicleLoop[] => {
  const out: WorldVehicleLoop[] = [];
  for (const lane of lanes) {
    if (!matches(lane) || laneLength(lane.points, MIN_LANE_LEN_M) < MIN_LANE_LEN_M) continue;
    const section = streetSection(theme, lane);
    for (let i = section.lanes.length - 1; i >= 0; i--) {
      const strip = section.lanes[i]!;
      const fleet = theme.vehicles.filter((v) => v.lane === strip.use);
      if (!fleet.length) continue;
      const vehicle = vehicleAt(fleet, out.length + 1);
      const offset = (strip.offset / section.width) * lane.width;
      const points = offsetLanePoints(lane.points, Math.abs(offset), offset < 0 ? -1 : 1);
      out.push(buildVehicleLoop(vehicle, settlement, out.length + 1, points));
      if (out.length === MAX_VEHICLES_PER_SETTLEMENT) return out;
    }
  }
  return out;
};

/** Compiles smoothly animated arterial lane vehicle loops for modern urban settlements. */
export const planVehicles = (
  s: WorldCompiledSettlement | CorridorSite,
): readonly WorldVehicleLoop[] => {
  if ('section' in s) return boulevardLoops(s);
  if (!s.theme?.vehicles.length || !s.village) return [];
  const arterial = driveLoops(s.theme, s.name, s.village.lanes, isArterialLane);
  return arterial.length
    ? arterial
    : driveLoops(s.theme, s.name, s.village.lanes, isSecondaryOrAlley);
};
export interface RoofedBuilding extends LitBuilding {
  readonly roofY: number;
}

const FLOCK_CLEARANCE_M = 6;

/** Birds wheel around the tallest roof, well above it. */
export const birdsOver = (
  s: Pick<WorldCompiledSettlement, 'name' | 'radius'>,
  buildings: readonly RoofedBuilding[],
  model: string | undefined,
): readonly WorldBirdFlock[] => {
  if (model === undefined) return [];
  const tallest = buildings.reduce<RoofedBuilding | null>(
    (a, b) => (a && a.roofY >= b.roofY ? a : b),
    null,
  );
  if (!tallest) return [];
  const [x, , z] = tallest.placement.position;
  return [
    {
      id: `flock_${s.name}`,
      model,
      settlement: s.name,
      center: [round2(x), round2(tallest.roofY + FLOCK_CLEARANCE_M), round2(z)],
      radius: round2(Math.min(26, Math.max(10, s.radius * 0.4))),
      count: Math.min(14, 5 + Math.floor(buildings.length / 2)),
      stages: DAYLIGHT,
    },
  ];
};
