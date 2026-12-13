import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

import type { WorldProduct } from '../../src/compiler/world';
import type { WorldCompiledSettlement, WorldVillageProp } from '../../src/compiler/world/contract';
import { largestYardPatch, planAnimals } from '../../src/compiler/world/village/fauna';
import type { WorldLifeLoop } from '../../src/compiler/world/village/lifeTypes';
import { planResidents } from '../../src/compiler/world/village/residents';
import { createVillageWalk, type VillageWalk } from '../../src/compiler/world/village/walkGrid';
import { parseWorldSource } from '../../src/project/world';
import { assertEveryoneWalks } from '../support/lifewalk';
import { WALLED_CITY_WORLD } from '../support/towns';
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
  const residents = planResidents(s, () => log.walk);
  const { paths, steps, patches } = log;
  return { residents, animals: planAnimals(s, () => log.walk), paths, steps, patches };
};

const testOnlyChosenWalksAreSearched = (world: WorldProduct, s: WorldCompiledSettlement): void => {
  const { residents, animals, paths, steps, patches } = planLife(world, s);
  const label = `${s.name} ${s.regime ?? ''}`;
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

const city = compileTestWorld(
  parseWorldSource(WALLED_CITY_WORLD, 'walled_city.ashfox'),
  {},
  { tavern: 'inn', thatch_cottage: 'dwelling' },
);
const crowded = city.settlements.filter((s) => s.village).map((s) => crowd(city, s));
assert.ok(crowded.length >= 2);
const added = crowded.flatMap((s) => s.village!.props.filter((p) => p.id.includes('_crowd_')));
assert.ok(added.length >= MIN_CANDIDATES, `${added.length} candidate destinations`);
for (const s of crowded) {
  testOnlyChosenWalksAreSearched(city, s);
  testOnlyChosenWalksAreSearched(city, { ...s, regime: 'modern_urban' });
  testSearchesAreIndependent(city, s);
  testInvalidSeedsAndEndpoints(city, s);
}

// Captured with the exhaustive village compiler after locked-pad river routing at 46fcd034ab.
assert.equal(
  createHash('sha256')
    .update(JSON.stringify([city.worldState.life?.animals, city.worldState.life?.residents]))
    .digest('hex'),
  '0453240e42056752df4f98290d294cbe887678008f3f3b1023ff0f98ff433f7d',
);

// Inactive streetwalls have no village, but can still have tower placements.
const { village: omitted, ...wall } = crowded[0]!;
const inactive = { ...wall, regime: 'modern_urban' as const };
const unexpectedGrid = (): never => assert.fail('inactive settlement requested a walk');
assert.deepEqual(planAnimals(inactive, unexpectedGrid), []);
assert.deepEqual(planResidents(inactive, unexpectedGrid), []);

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
  for (const s of crowded) {
    const expected = planLife(city, s);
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
