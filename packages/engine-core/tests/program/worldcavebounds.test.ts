import { mock } from 'node:test';
import {
  indexCaveOpenings,
  collectCaveSubterraneanLights,
} from '../../src/compiler/world/subExtras';
import assert from 'node:assert/strict';
import { compileSubterraneanCaves } from '../../src/compiler/world/subterranean';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import {
  WORLD_CAVE_MAX_RASTER_CELLS,
  WORLD_CAVE_MAX_SAMPLES,
  WORLD_HEIGHT_LIMIT,
} from '../../src/project/world/limits';

const file = 'assets/worlds/cave_bounds.ashfox';
const size = 128;
const gridSize = 129;
const upper = WORLD_HEIGHT_LIMIT;
const lower = -upper;
const world = (caves: string): string => `ashfox 1
world cave_bounds {
  terrain { size = 128u; chunk_size = 64u; }
${caves}
}`;

const compile = (source: string, heights = new Float32Array(gridSize ** 2)) =>
  compileSubterraneanCaves(parseWorldSource(source, file), heights, gridSize, size, 1);

const testCoordinateBounds = (): void => {
  const invalid = '1000000';
  const tooHigh = `(0, ${invalid}, 0)`;
  const main = 'entrance = (0, 0); path = (4, 0);';
  const fixtures = [
    `entrance = ${tooHigh}; path = (4, 0);`,
    `entrance = (0, 0); exit = ${tooHigh};`,
    `entrance = (0, 0); path = [(4, 0), ${tooHigh}];`,
    `${main} chamber room { at = ${tooHigh}; }`,
    `${main} branch spur { from = ${tooHigh}; path = (4, 0); }`,
    `${main} branch spur { from = (0, 0); exit = ${tooHigh}; }`,
    `${main} branch spur { from = (0, 0); path = ${tooHigh}; }`,
  ];
  for (const fixture of fixtures) {
    for (const value of [-(upper + 1), Number(invalid)]) {
      const source = world(`  cave tunnel { ${fixture.replace(invalid, String(value))} }`);
      assert.throws(
        () => parseWorldSource(source, file),
        (err) => {
          assert.ok(err instanceof WorldInputError);
          const [diagnostic] = err.diagnostics;
          assert.ok(diagnostic);
          assert.equal(diagnostic.code, 'world.syntax');
          assert.equal(diagnostic.file, file);
          const span = diagnostic.location?.span;
          assert.ok(span);
          assert.equal(source.slice(span.start.offset, span.end.offset), String(value));
          return true;
        },
      );
    }
  }
};

const testAcceptedSampleOrder = (): void => {
  const source = world(`
  cave tunnel {
    entrance = (0, ${lower}, 0);
    path = [(2.5, ${lower}, 0), (2.5, ${lower}, 0), (2.5, ${lower}, 2)];
    chamber hall { at = (0, ${upper}, 0); }
    branch spur { from = (0, 0); path = (2, 0); exit = (4, 0); }
  }`);
  const { caves } = compile(source);
  const [tunnel] = caves;
  assert.ok(tunnel);
  assert.equal(tunnel.entrance[1], lower);
  assert.equal(tunnel.segments.length, 15);
  assert.deepEqual(tunnel.segments[3]?.center, [2.5, lower, 0]);
  assert.deepEqual(tunnel.segments[4]?.center, [2.5, lower, 0]);
  assert.deepEqual(tunnel.segments[6]?.center, [2.5, lower, 2]);
  assert.deepEqual(tunnel.portals[1]?.position, [4, -0.5, 0]);
  assert.deepEqual(
    tunnel.segments.flatMap((segment, index) => (segment.breakBefore ? [index] : [])),
    [7],
  );
  assert.deepEqual(compile(source), compile(source));
};

const verticalPath = (x: number, spans: number, tail?: number): string => {
  const path = Array.from({ length: spans }, (_, i) => `(${x}, ${i % 2 ? lower : upper}, 0)`);
  if (tail !== undefined) path.push(`(${x}, ${tail}, 0)`);
  return `[${path.join(', ')}]`;
};

const first = `entrance = (0, ${lower}, 0); path = ${verticalPath(0, 8)};`;
const second = (tail: number) => `path = ${verticalPath(8, 7, tail)};`;

const assertBudgetFailure = (action: () => unknown, owner: string, line: number): void => {
  assert.throws(action, (err) => {
    assert.ok(err instanceof WorldInputError);
    const [diagnostic] = err.diagnostics;
    assert.ok(diagnostic);
    assert.equal(diagnostic.code, 'world.bounds');
    assert.equal(diagnostic.file, file);
    assert.equal(diagnostic.location?.line, line);
    assert.match(diagnostic.message, new RegExp(String(WORLD_CAVE_MAX_SAMPLES)));
    assert.ok(diagnostic.message.includes(owner));
    return true;
  });
};

const testWorldSampleBudget = (): void => {
  const source = (tail: number) =>
    world(
      `  cave first { ${first} }\n  cave second { entrance = (8, ${lower}, 0); ${second(tail)} }`,
    );
  const heights = new Float32Array(gridSize ** 2);
  const parsed = parseWorldSource(source(lower + 1), file);
  let emissions = 0;
  const initial = parsed.caves[0]!;
  const observed = {
    ...initial,
    get waterLevel() {
      emissions++;
      return initial.waterLevel;
    },
  };
  assertBudgetFailure(
    () =>
      compileSubterraneanCaves(
        { ...parsed, caves: [observed, parsed.caves[1]!] },
        heights,
        gridSize,
        size,
        1,
      ),
    'cave second',
    5,
  );
  assert.equal(emissions, 0);
  assert.ok(heights.every((height) => height === 0));

  const { caves } = compile(source(lower + 2), heights);
  assert.equal(
    caves.reduce((sum, cave) => sum + cave.segments.length, 0),
    WORLD_CAVE_MAX_SAMPLES,
  );
  assert.equal(heights[64 * gridSize + 64], lower);
};

const testBranchSampleBudget = (): void => {
  const source = world(`  cave tunnel { ${first}
    branch spur { from = (8, ${lower}, 0); ${second(lower + 1)} }
  }`);
  assertBudgetFailure(() => compile(source), 'branch tunnel.spur', 5);
};

testCoordinateBounds();
testAcceptedSampleOrder();
testWorldSampleBudget();
testBranchSampleBudget();

const testStagedAprons = (): void => {
  const a = 'cave first { entrance = (0, -3.12, 0); path = (20, 0); }';
  const b = 'cave second { entrance = (-3.5, 0); path = (-14, 0); }';
  const n = 1025;
  const expected = new Float32Array(n * n).fill(10);
  const run = (source: string, h: Float32Array) =>
    compileSubterraneanCaves(parseWorldSource(world(source), file), h, n, 1024, 1);
  const firstCave = run(a, expected);
  const secondCave = run(b, expected);
  const actual = new Float32Array(n * n).fill(10);
  let reads = 0;
  let writes = 0;
  const observed = new Proxy(actual, {
    get(target, key) {
      assert.notEqual(key, 'slice');
      assert.notEqual(key, 'set');
      reads++;
      return Reflect.get(target, key);
    },
    set(target, key, value) {
      writes++;
      return Reflect.set(target, key, value);
    },
  });
  const combined = run(a + '\n' + b, observed);
  assert.deepEqual(combined.caves, [...firstCave.caves, ...secondCave.caves]);
  assert.deepEqual(
    combined.cavePortalMask,
    firstCave.cavePortalMask.map((v, i) => v | secondCave.cavePortalMask[i]!),
  );
  assert.deepEqual(actual, expected);
  assert.ok(writes > 0 && writes < 512 && reads < 1024);
};

const testCompleteExits = (): void => {
  const spur = 'branch spur { from = (0, 0, 0); path = (0, 0, 16); }';
  const vent = 'branch vent { from = (20, 0, 0); exit = (0, 0, 1); }';
  const sample = (branches: string) => {
    const cave = compile(
      world(`cave passage { entrance = (-24, 0, 0); path = (24, 0, 0); ${branches} }`),
    ).caves[0]!;
    const result = cave.segments.map((s) => {
      const [x, , z] = s.center;
      const near = cave.portals.some(
        (p) => Math.hypot(x - p.position[0], z - p.position[2]) <= Math.max(5.5, p.radius * 1.85),
      );
      assert.equal(
        s.ceilingY,
        near ? (s.branchId ? Math.max(3, cave.height * 0.85) : cave.height) : -3,
      );
      return [s.branchId ?? 'main', x, z, s.floorY, s.ceilingY];
    });
    return result.sort();
  };
  assert.deepEqual(sample(spur + vent), sample(vent + spur));
};

const testOpeningChecks = (): void => {
  const openings = Array.from({ length: 256 }, (_, i) => ({
    kind: 'portal' as const,
    position: [100 + i * 40, 0, 0] as const,
    radius: 3,
  }));
  const near = indexCaveOpenings([
    ...openings,
    { kind: 'portal', position: [0, 0, 0], radius: 2 },
    { kind: 'skylight', position: [7, 0, 0], radius: 2 },
  ]);
  const spy = mock.method(Math, 'hypot');
  try {
    for (let i = 0; i < 256; i++) assert.equal(near(-100 - i, 0), false);
    assert.equal(spy.mock.callCount(), 0);
  } finally {
    spy.mock.restore();
  }
  assert.ok(near(-5.5, 0));
  assert.ok(!near(-5.51, 0));
  assert.ok(near(5, 0));
  assert.ok(near(10, 0));
  assert.ok(!near(10.01, 0));
};
testStagedAprons();
testCompleteExits();
testOpeningChecks();

const testRasterBudget = () => {
  const n = 1025;
  const source = (extra: string) =>
    world(`
 cave first {entrance=(-512,0,0); path=(-511,0,0); radius=1019;
 chamber shaft {at=(-512,0,0); skylight=1022;} }
 cave last {entrance=(-512,0,0); path=(-511,0,0); radius=1019;
 chamber shaft { ${extra} } chamber edge {at=(-512,0,-512); skylight=1;} }`).replace(
      '128u',
      '1024u',
    );
  const run = (extra: string, h: Float32Array) =>
    compileSubterraneanCaves(parseWorldSource(source(extra), file), h, n, 1024, 1);
  // Four clipped rectangles and one 2x2 corner. Changing one to 1024² costs one more visit.
  assert.equal(4 * 1023 * 1025 + 4, WORLD_CAVE_MAX_RASTER_CELLS);
  const heights = new Float32Array(n * n);
  assert.equal(run('at=(-512,0,0); skylight=1022;', heights).cavePortalMask[512 * n], 3);
  const untouched = new Proxy(heights, {
    get() {
      throw Error('premature terrain read');
    },
    set() {
      throw Error('premature terrain write');
    },
  });
  assert.throws(
    () => run('at=(-512,0,-512); skylight=1023;', untouched),
    (err) => {
      assert.ok(err instanceof WorldInputError);
      const d = err.diagnostics[0]!;
      assert.equal(d.code, 'world.bounds');
      assert.match(d.message, /cave last/);
      assert.ok(d.message.includes(String(WORLD_CAVE_MAX_RASTER_CELLS)));
      return true;
    },
  );
};
testRasterBudget();

const testLightRuns = () => {
  const run = (branches: string) =>
    compile(world(`cave split {lighting=strip; entrance=(-50,0,0); path=(-32,0,0); ${branches}}`))
      .caves[0]!;
  const trunk = collectCaveSubterraneanLights([run('')]);
  assert.deepEqual(
    trunk.map((l) => l.id),
    ['sublight_split_2', 'sublight_split_10', 'sublight_split_18'],
  );
  const cave = run(
    'branch east {from=(50,0,0);path=(51,0,0);} branch north {from=(0,0,50);path=(0,0,51);}',
  );
  const lights = collectCaveSubterraneanLights([cave]);
  assert.deepEqual(lights.slice(0, 3), trunk);
  assert.equal(lights.length, 5);
  assert.deepEqual(
    lights.slice(3).map((l) => l.id),
    ['sublight_split_20', 'sublight_split_22'],
  );
  const east = lights[3]!.enclosure!,
    north = lights[4]!.enclosure!;
  assert.ok(east.min[0] > 45 && east.max[2] < 4);
  assert.ok(north.min[2] > 45 && north.max[0] < 4);
  assert.deepEqual(collectCaveSubterraneanLights([{ ...cave, lighting: 'none' }]), []);
};
testLightRuns();
