import { townFiles, WALLED_CITY_WORLD } from '../support/towns';
import { testThemes } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { testFixtures } from '../support/fixtures';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

import type { WorldProduct } from '../../src/compiler/world';
import type { WorldCompiledSettlement, WorldVillageProp } from '../../src/compiler/world/contract';
import { planAnimals } from '../../src/compiler/world/village/fauna';
import type { WorldLifeLoop } from '../../src/compiler/world/village/lifeTypes';
import { type FixtureCatalog } from '../../src/compiler/world/village/propCatalog';
import { planResidents } from '../../src/compiler/world/village/residents';
import {
  largestYardPatch,
  createVillageWalk,
  type VillageWalk,
} from '../../src/compiler/world/village/walkGrid';
import { parseWorldSource } from '../../src/project/world';
import { assertEveryoneWalks, checkedRoutes } from '../support/lifewalk';
import { compileTestWorld } from '../support/world';

const MIN_CANDIDATES = 150;
const SPACING_M = 5;
const PUBLIC_PROPS = [
  ['bench', 'village_bench'],
  ['market_stall', 'market_stall'],
  ['well', 'village_well'],
] as const;

/** Sets public props, turned every way, on a lattice across all the open ground of a settlement. */
const crowd = (world: WorldProduct, s: WorldCompiledSettlement): WorldCompiledSettlement => {
  const walk = createVillageWalk(world, s);
  const doors = s.placements.flatMap((p) => (p.doorThreshold ? [p.doorThreshold] : []));
  const extra: WorldVillageProp[] = [];
  for (let dz = -s.radius; dz <= s.radius; dz += SPACING_M) {
    for (let dx = -s.radius; dx <= s.radius; dx += SPACING_M) {
      const cell = walk.cellAt(s.at[0] + dx, s.at[1] + dz);
      if (!walk.isOpen(cell)) continue;
      const position = walk.pointOf(cell);
      if (doors.some(([x, z]) => Math.hypot(x - position[0], z - position[2]) < 3)) continue;
      const n = extra.length;
      const [kind, asset] = PUBLIC_PROPS[n % PUBLIC_PROPS.length]!;
      const facingDeg = (Math.floor(n / PUBLIC_PROPS.length) % 4) * 90;
      extra.push({ id: `${kind}_crowd_${n}`, kind, asset, position, facingDeg, scale: 1 });
    }
  }
  return { ...s, village: { ...s.village!, props: [...s.village!.props, ...extra] } };
};

interface SearchLog {
  readonly walk: VillageWalk;
  paths: number;
  /** Cells held by every path handed out, beyond the one each starts from. */
  steps: number;
  patches: number;
}

const logged = (walk: VillageWalk): SearchLog => {
  const log: SearchLog = {
    paths: 0,
    steps: 0,
    patches: 0,
    walk: {
      cellAt: (x, z) => walk.cellAt(x, z),
      pointOf: (cell) => walk.pointOf(cell),
      isOpen: (cell) => walk.isOpen(cell),
      isPaved: (cell) => walk.isPaved(cell),
      patchFrom: (seed, within) => {
        log.patches += 1;
        return walk.patchFrom(seed, within);
      },
      pathTo: (from, goal, within) => {
        log.paths += 1;
        const path = walk.pathTo(from, goal, within);
        log.steps += path ? path.length - 1 : 0;
        return path;
      },
    },
  };
  return log;
};

/** A loop of n stops, home included, is n walks: one to each stop after home and one back. */
const legsOf = (people: readonly { readonly loops: readonly WorldLifeLoop[] }[]): number =>
  people.flatMap((p) => p.loops).reduce((n, loop) => n + loop.stops.length, 0);

/** Cells walked by the emitted loops, counting those a straight stride passes over. */
const stepsOf = (people: readonly { readonly loops: readonly WorldLifeLoop[] }[]): number =>
  people
    .flatMap((p) => p.loops)
    .flatMap(({ points }) =>
      points.slice(1).map(([x, , z], i) => {
        const [px, , pz] = points[i]!;
        return Math.max(Math.abs(x - px), Math.abs(z - pz));
      }),
    )
    .reduce((a, b) => a + b, 0);

const planLife = (world: WorldProduct, s: WorldCompiledSettlement) => {
  const log = logged(createVillageWalk(world, s));
  const residents = planResidents(s, () => log.walk, world.fixtures);
  const { paths, steps, patches } = log;
  return { residents, animals: planAnimals(s, () => log.walk), paths, steps, patches };
};

// Full resident schedules after resolving every obstacle to supported cells, including side rotation and yard ownership.
// Reseeded for #2604 after unifying village hash2d onto math/noise.ts.
const residentDigests = new Map([
  [
    'high_citadel castle_citadel',
    '05b20b02763b9afd18f2db5c115ae8f66c7d0a62510ad82f670e51d0cd1aa353',
  ],
  ['high_citadel modern_urban', '0682195ecfe9b1dc593617d59518563e830736a10133564c291672a8b121ac2e'],
  [
    'river_hamlet medieval_town',
    '2bf894a0d7978d55120c67fbee67266a2e3a7e2464965de435bde79cbfd53136',
  ],
  ['river_hamlet modern_urban', '3b655a83d11804a2cc120f7c4f7bb747467aa80c1e0790abab059a35513e51cc'],
]);

const testOnlyChosenWalksAreSearched = (world: WorldProduct, s: WorldCompiledSettlement): void => {
  const { residents, animals, paths, steps, patches } = planLife(world, s);
  const label = `${s.name} ${s.theme?.tag ?? ''}`;
  assert.equal(
    createHash('sha256')
      .update(JSON.stringify(checkedRoutes(residents)))
      .digest('hex'),
    residentDigests.get(label),
  );
  assert.ok(residents.length > 0, `${label} is lived in`);
  assert.equal(paths, legsOf(residents), `${label} searches once per emitted leg`);
  assert.equal(steps, stepsOf(residents), `${label} stores only the paths it emits`);
  assert.ok(patches <= s.placements.length, `${label} floods each neighbourhood once`);
  assertEveryoneWalks({ ...world, settlements: [s] }, { residents, animals });
  const again = planLife(world, s);
  assert.deepEqual([again.residents, again.animals], [residents, animals], `${label} repeats`);
};

/** One search leaves nothing behind that another could see, whatever order they run in. */
const testSearchesAreIndependent = (world: WorldProduct, s: WorldCompiledSettlement): void => {
  const walk = createVillageWalk(world, s);
  const doors = s.placements.flatMap(({ doorThreshold: d }) =>
    d ? [walk.cellAt(d[0], d[1])] : [],
  );
  const home = doors.find((d) => walk.isOpen(d))!;
  const patch = walk.patchFrom(home);
  const goals = [...patch].filter((_, i) => i % 97 === 0);
  const routes = goals.map((goal) => walk.pathTo(home, goal));
  goals.forEach((goal, i) => {
    const route = routes[i]!;
    assert.deepEqual([route[0], route[route.length - 1]], [home, goal]);
    assert.ok(route.every((c) => walk.isOpen(c) && patch.has(c)));
  });
  for (let i = goals.length - 1; i >= 0; i -= 1) {
    assert.deepEqual(walk.pathTo(home, goals[i]!), routes[i]);
  }
  const far = goals[goals.length - 1]!;
  assert.deepEqual(walk.pathTo(home, home), [home]);
  assert.equal(walk.pathTo(home, far, new Set([home, far])), null, 'a fenced walk stays inside');
  assert.deepEqual([...walk.patchFrom(home, new Set([home, far]))], [home]);
};

/** Closed, out-of-grid, and excluded seeds or endpoints fail closed without leaking a walk. */
const testInvalidSeedsAndEndpoints = (world: WorldProduct, s: WorldCompiledSettlement): void => {
  const walk = createVillageWalk(world, s);
  const home = s.placements
    .flatMap(({ doorThreshold: d }) => (d ? [walk.cellAt(d[0], d[1])] : []))
    .find((d) => walk.isOpen(d))!;
  const far = [...walk.patchFrom(home)].find((c) => c !== home)!;
  const adjacent = walk.pathTo(home, far)![1]!;
  const built = s.placements[0]!.position;
  const closed = walk.cellAt(built[0], built[2]);
  const sentinel = walk.cellAt(s.at[0] + s.radius + 10_000, s.at[1] + s.radius + 10_000);
  const pastEnd = 1_000_000;
  assert.ok(closed >= 0 && !walk.isOpen(closed), 'building interior cell is in-bounds and closed');
  assert.equal(sentinel, -1, 'out-of-grid coordinates return the -1 sentinel');
  assert.equal(walk.isOpen(pastEnd), false);
  assert.deepEqual(walk.pathTo(home, home), [home]);
  assert.deepEqual(walk.pathTo(home, home, new Set([home])), [home]);
  assert.deepEqual(walk.pathTo(home, adjacent, new Set([home, adjacent])), [home, adjacent]);
  for (const invalid of [closed, sentinel, pastEnd]) {
    assert.equal(walk.patchFrom(invalid).size, 0);
    assert.equal(walk.patchFrom(invalid, new Set([invalid, home])).size, 0);
    assert.equal(walk.pathTo(invalid, invalid), null);
    assert.equal(walk.pathTo(invalid, home), null);
    assert.equal(walk.pathTo(home, invalid), null);
  }
  assert.equal(walk.patchFrom(home, new Set([adjacent])).size, 0);
  assert.equal(walk.pathTo(home, adjacent, new Set([home])), null);
  assert.equal(walk.pathTo(home, adjacent, new Set([adjacent])), null);
  assert.equal(walk.pathTo(home, home, new Set([adjacent])), null);
};

const isolatedDoors = (s: WorldCompiledSettlement, size: number) => {
  let visits = 0;
  const seeds: number[] = [];
  class Patch extends Set<number> {
    override has(cell: number) {
      visits++;
      return super.has(cell);
    }
  }
  const walk: VillageWalk = {
    cellAt: (x) => Math.round(x),
    pointOf: (x) => [x, 0, 0],
    isOpen: (x) => x >= 0,
    isPaved: () => true,
    patchFrom: (seed) => {
      seeds.push(seed);
      return new Patch(seed < 4 ? [seed & ~1, seed | 1] : [seed]);
    },
    pathTo: (x, y) => [x, y],
  };
  // Two tied components each have a duplicate threshold. Source order beats cell order.
  const cells = [3, 0, 2, 1, 3, 0, 2, 1, ...Array.from({ length: size }, (_, i) => 4 + i)];
  const placements = cells.map((cell, i) => ({
    ...s.placements[0]!,
    alias: `house_${i}`,
    doorThreshold: [cell, 0] as const,
  }));
  const residents = planResidents(
    { ...s, placements, theme: testThemes.modern_urban, village: { ...s.village!, props: [] } },
    () => walk,
    testFixtures,
  );
  assert.deepEqual(
    residents.map((r) => r.home),
    ['house_0', 'house_2', 'house_4', 'house_6'],
  );
  assert.deepEqual(seeds.slice(0, 2), [3, 0]);
  assert.equal(new Set(seeds).size, seeds.length);
  assert.ok(seeds.length >= size - 2);
  assert.ok(visits <= cells.length * 2, `${visits} door membership checks`);
};

const remoteMarket = (world: WorldProduct, s: WorldCompiledSettlement, size: number) => {
  const walk = createVillageWalk(world, s);
  const expected = planResidents(s, () => walk, world.fixtures);
  let visits = 0;
  const extra = Array.from({ length: size }, (_, i): WorldVillageProp => ({
    id: `market_stall_far_${i}`,
    kind: 'market_stall',
    asset: 'market_stall',
    position: [10000 + i, 0, 0],
    facingDeg: 0,
    scale: 1,
  }));
  const props = new Proxy([...extra, ...s.village!.props], {
    get(target, key, receiver) {
      if (typeof key === 'string' && Number.isInteger(Number(key))) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  assert.deepEqual(
    planResidents({ ...s, village: { ...s.village!, props } }, () => walk, world.fixtures),
    expected,
  );
  assert.equal(visits, props.length);
};

const residentFixture = (s: WorldCompiledSettlement) => {
  const fixtures: FixtureCatalog = {
    ...testFixtures,
    spring: {
      kind: 'spring',
      half: [2, 1],
      pursuit: { groups: ['water'], activity: 'draw_water', dwellS: 23, sides: ['right'] },
    },
  };
  const cells = new Set(Array.from({ length: 100 }, (_, i) => i));
  const walk: VillageWalk = {
    cellAt: (x) => Math.round(x),
    pointOf: (x) => [x, 0, 0],
    isOpen: (x) => cells.has(x),
    isPaved: () => true,
    patchFrom: () => cells,
    pathTo: (a, b) => [a, b],
  };
  const placements = ['house_east', 'house', 'other', 'last'].map((alias, i) => ({
    ...s.placements[0]!,
    alias,
    building: testStructureCatalog.building(['dwelling']),
    doorThreshold: [i, 0] as const,
  }));
  const prop = (asset: string, x: number): WorldVillageProp => ({
    id: asset,
    kind: fixtures[asset]!.kind,
    asset,
    position: [x, 0, 0],
    scale: 1,
    facingDeg: 0,
  });
  const garden = (ownerAlias: string, i: number, x: number): WorldVillageProp => ({
    ...prop('village_garden', x),
    ownerAlias,
    id: `garden_${ownerAlias}_${i}`,
  });
  const gardens = [
    garden('house_east', 0, 50),
    garden('house_east', 1, 60),
    garden('house', 0, 70),
    garden('house', 1, 80),
  ];
  const spring = prop('spring', 10);
  const well = prop('village_well', 30);
  return { spring, well, gardens, fixtures, placements, walk };
};

const testResidentProps = (s: WorldCompiledSettlement): void => {
  const { spring, well, gardens, fixtures, placements, walk } = residentFixture(s);
  const east = gardens.slice(0, 2);
  for (const [sources, plots, homes, own] of [
    [[spring, well], gardens, placements, true],
    [[well, spring], [...gardens.slice(2), ...east], [...placements].reverse(), true],
    [[spring, well], east, placements, false],
  ] as const) {
    const residents = planResidents(
      {
        ...s,
        placements: homes,
        theme: testThemes.medieval_town,
        village: { ...s.village!, props: [...sources, ...plots] },
      },
      () => walk,
      fixtures,
    );
    const visits = residents.map(({ home, loops }) => {
      const dawn = loops.find((loop) => loop.stages.includes('dawn'))!;
      const water = dawn.stops.find((stop) => stop.activity === 'draw_water')!;
      const chores = dawn.stops
        .filter((stop) => stop.activity === 'chores')
        .map((stop) => dawn.points[stop.at]![0]);
      assert.deepEqual(chores, home === 'house_east' ? [50] : own && home === 'house' ? [70] : []);
      return [dawn.points[water.at]![0], water.dwellS];
    });
    // The spring uses its right edge. The well rotates from its front to its left.
    const right = [13, 23],
      front = [30, 12],
      left = [28, 12];
    assert.deepEqual(
      visits,
      sources[0] === spring ? [right, front, right, left] : [front, right, left, right],
    );
  }
};

const city = compileTestWorld(parseWorldSource(WALLED_CITY_WORLD, 'walled_city.ashfox'), townFiles);
const dressing = city.settlements.flatMap((s) => s.village?.props ?? []);
for (const [kind, minimum] of Object.entries({
  kerb: 178,
  fence: 128,
  gate: 8,
  crop: 21,
  lantern: 45,
  bench: 22,
  bunting: 2,
})) {
  assert.ok(
    dressing.filter((p) => p.kind === kind).length >= minimum,
    kind + ' retains supported sites',
  );
}
const crowded = city.settlements.filter((s) => s.village).map((s) => crowd(city, s));
assert.ok(crowded.length >= 2);
testResidentProps(crowded[0]!);
const added = crowded.flatMap((s) => s.village!.props.filter((p) => p.id.includes('_crowd_')));
assert.ok(added.length >= MIN_CANDIDATES, `${added.length} candidate destinations`);
for (const n of [64, 128]) {
  isolatedDoors(crowded[0]!, n);
  remoteMarket(city, crowded[0]!, n);
}
for (const s of crowded) {
  testOnlyChosenWalksAreSearched(city, s);
  testOnlyChosenWalksAreSearched(city, { ...s, theme: testThemes.modern_urban });
  testSearchesAreIndependent(city, s);
  testInvalidSeedsAndEndpoints(city, s);
}

// Exact cell obstacles change routes while retaining all homes, animals and market stalls.
// Reseeded for #2604 after unifying village hash2d onto math/noise.ts.
const { animals, residents } = city.worldState.life!;
assert.equal(residents.length, 17);
assert.equal(animals.length, 24);
assert.equal(
  city.settlements.flatMap((s) => s.village?.props ?? []).filter((p) => p.kind === 'market_stall')
    .length,
  3,
);
assert.equal(
  createHash('sha256')
    .update(JSON.stringify([checkedRoutes(animals), checkedRoutes(residents)]))
    .digest('hex'),
  'a110e0334ab9cf72880cc1dc0a042dfa8e96b67c98170dfed1f5e793b3607f37',
);

// Inactive streetwalls have no village, but can still have tower placements.
const { village: omitted, ...wall } = crowded[0]!;
const inactive = { ...wall, theme: testThemes.modern_urban };
const unexpectedGrid = (): never => assert.fail('inactive settlement requested a walk');
assert.deepEqual(planAnimals(inactive, unexpectedGrid), []);
assert.deepEqual(planResidents(inactive, unexpectedGrid, city.fixtures), []);

const localPlans = crowded.map((s) => planLife(city, s));
const testLocalBlocks = (count: number): void => {
  let reads = 0;
  const remote = Array.from({ length: count }, (_, i) => ({
    ...city.civilBlocks![0]!,
    kind: 'plaza' as const,
    get x() {
      reads++;
      return 10000 + i;
    },
  }));
  const world = { ...city, civilBlocks: [...city.civilBlocks!, ...remote] };
  for (const [i, s] of crowded.entries()) {
    const expected = localPlans[i];
    const actual = planLife(world, s);
    assert.deepEqual(actual, expected);
    assert.equal(reads, count, 'only index construction touches distant blocks');
  }
};
testLocalBlocks(256);
testLocalBlocks(512);

const testResets = (s: WorldCompiledSettlement): void => {
  const walk = createVillageWalk(city, s);
  const home = s.placements
    .flatMap((p) => (p.doorThreshold ? [walk.cellAt(...p.doorThreshold)] : []))
    .find((c) => walk.isOpen(c))!;
  const patch = [...walk.patchFrom(home)];
  const next = patch[1]!;
  const far = patch.at(-1)!;
  const dist = Reflect.get(walk, 'dist');
  assert.ok(dist instanceof Float64Array);
  let resets = 0;
  const visited = new Set<number>();
  // Instrument the actual distance field, counting frontier writes as well as settled cells.
  Reflect.set(
    walk,
    'dist',
    new Proxy(dist, {
      set(target, key, value) {
        if (value === Infinity) resets++;
        else visited.add(Number(key));
        return Reflect.set(target, key, value);
      },
    }),
  );
  let previous = 0;
  for (const goal of [next, far, next, far, home, next]) {
    resets = 0;
    visited.clear();
    const path = walk.pathTo(home, goal, new Set([home, goal]));
    assert.deepEqual(path, goal === far ? null : goal === home ? [home] : [home, goal]);
    assert.equal(resets, previous);
    previous = visited.size;
    assert.ok(previous <= 2 && dist.length > 100);
  }
};
for (const s of crowded) testResets(s);

for (const size of [16, 32]) {
  // Cells separated by an empty row and column, then two equal-sized connected patches.
  const isolated = Array.from(
    { length: size * size },
    (_, i) => 2 * (i % size) + 4 * size * Math.floor(i / size),
  );
  const a = 4 * size * size;
  const cells = [...isolated, a, a + 1, a + 4, a + 5];
  let checks = 0;
  let visits = 0;
  class CountedPatch extends Set<number> {
    override has(cell: number): boolean {
      checks++;
      return super.has(cell);
    }
  }
  const best = largestYardPatch(
    {
      patchFrom(seed, pending) {
        assert.ok(pending?.has(seed));
        const reached = new CountedPatch(seed < a ? [seed] : [seed + 1, seed]);
        visits += reached.size;
        return reached;
      },
    },
    cells,
  );
  assert.deepEqual(best, [a, a + 1], 'first tie wins in reading order, independent of flood order');
  assert.equal(visits, isolated.length + 2);
  assert.ok(checks <= cells.length, 'membership checks fit a single reading-order pass');
}
console.log('worldlifepaths tests ok');
