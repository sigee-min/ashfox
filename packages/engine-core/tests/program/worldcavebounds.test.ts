import * as carve from '../../src/compiler/world/carve';
import type { compileWorldFeatures } from '../../src/compiler/world/compileFeatures';
import { compileTestWorld } from '../support/world';

import { reserveCaveRaster } from '../../src/compiler/world/subRaster';
import { mock } from 'node:test';
import {
  collectCaveSubterraneanLights,
  indexCaveOpenings,
} from '../../src/compiler/world/subExtras';
import assert from 'node:assert/strict';
import { compileSubterraneanCaves } from '../../src/compiler/world/subterranean';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import {
  WORLD_GRID_MAX_SAMPLES,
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
    chamber hall { at = (0, ${upper - 6}, 0); }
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

const testRasterBudget = (): void => {
  const n = WORLD_GRID_MAX_SAMPLES;
  const side = n - 1;
  assert.equal(2 * n * n, WORLD_CAVE_MAX_RASTER_CELLS);
  const heights = new Float32Array(n * n);
  const watched = new Proxy(heights, {
    get() {
      throw new Error('terrain read before reservation');
    },
    set() {
      throw new Error('terrain write before reservation');
    },
  });
  const run = (body: string, grid: Float32Array) =>
    compileSubterraneanCaves(parseWorldSource(world(body), file), grid, n, side, 1);
  const main = 'entrance = (0,0,0); radius = 1024; path = (1,0,0);';
  const branch = 'branch spur { from = (1,0,0); exit = (2,0,0); radius = 1024; }';
  const passage = (extra: string) => `cave passage { ${main} ${branch} ${extra} }`;
  const edge = parseWorldSource(
    world(
      'cave edge { entrance = (0,0,0); path = (1,0,0); radius = 2; chamber corner { at = (-64,0,-64); size = (8,8,8); skylight = 1; } }',
    ),
    file,
  );
  assert.deepEqual(reserveCaveRaster(edge.caves, [], gridSize, size, 1)[0]!.shafts[0]!.bounds, {
    minX: 0,
    minZ: 0,
    maxX: 1,
    maxZ: 1,
  });
  assert.equal(run(passage(''), heights).caves[0]!.portals.length, 2);
  const reject = (body: string, owner: string) =>
    assert.throws(
      () => run(body, watched),
      (err) => {
        assert.ok(err instanceof WorldInputError);
        const d = err.diagnostics[0]!;
        assert.equal(d.code, 'world.bounds', d.message);
        assert.equal(d.file, file);
        assert.ok(d.message.includes(owner));
        assert.ok(d.message.includes(String(WORLD_CAVE_MAX_RASTER_CELLS)));
        return true;
      },
    );
  reject(passage('chamber edge { at = (0,0,0); skylight = 1; }'), 'skylight edge');
  const shafts = Array.from(
    { length: 256 },
    (_, i) => `chamber c${i} { at = (0,0,0); skylight = 1024; }`,
  ).join(' ');
  reject(
    `cave a { ${main} } cave b { entrance = (0,0); path = (1,0); ${shafts} }`,
    'cave b skylight c0',
  );
  reject(`cave a { ${main} exit = (2,0,0); ${branch} }`, 'branch spur');
};
testRasterBudget();

const testLightRuns = (): void => {
  const main = 'entrance = (0,0,0); path = (15,0,0); radius = 2; lighting = torch;';
  const lights = (extra: string) =>
    collectCaveSubterraneanLights(
      compile(world(`cave tunnel { ${main} ${extra} }`), new Float32Array(gridSize ** 2).fill(20))
        .caves,
    );
  const trunk = lights('');
  assert.deepEqual(
    trunk.map((l) => [l.id, l.position[0], l.enclosure?.min[0], l.enclosure?.max[0]]),
    [
      ['sublight_tunnel_2', 1.36, -2, 8.88],
      ['sublight_tunnel_12', 12.72, 4.88, 17],
    ],
  );
  const split = lights(`
 branch left { from = (-48,0,0); path = (-47,0,0); radius = 1; }
 branch right { from = (45,0,0); path = (47,0,0); radius = 1; }`);
  assert.deepEqual(split.slice(0, 2), trunk);
  assert.deepEqual(
    split.slice(2).map((l) => [l.id, l.position[0], l.enclosure?.min[0], l.enclosure?.max[0]]),
    [
      ['sublight_tunnel_17', -47, -49, -46],
      ['sublight_tunnel_20', 47, 44, 48],
    ],
  );
};
testLightRuns();

type Layout = Parameters<typeof compileWorldFeatures>[6];
type PartialPass<K extends keyof Layout['cavePass']> = Omit<Layout, 'cavePass'> & {
  cavePass: Pick<Layout['cavePass'], K>;
};
const rejectsPartial: [
  PartialPass<'caves'> extends Layout ? never : true,
  PartialPass<'cavePortalMask'> extends Layout ? never : true,
] = [true, true];
assert.ok(rejectsPartial.every(Boolean));

const testSingleCarve = () => {
  const spy = mock.fn(carve.compileCaves);
  const getter = mock.getter(require('../../src/compiler/world/carve'), 'compileCaves', () => spy);
  try {
    const product = compileTestWorld(
      parseWorldSource(world('cave tunnel { entrance = (0,0); path = (4,0); }'), file),
    );
    assert.equal(product.caves.length, 1);
    assert.equal(spy.mock.callCount(), 1);
  } finally {
    getter.mock.restore();
  }
};
testSingleCarve();

const chamberWorld = (at: string, height: number, skylight = 2) =>
  world(`
  cave first { entrance = (-24,-8,0); path = (-18,-8,0); }
  cave second { entrance = (0,0); path = (4,0);
    chamber hall { at = ${at}; size = (8,${height},8); skylight = ${skylight}; }
  }`);
for (const source of [
  chamberWorld('(8,0)', 100000000),
  chamberWorld('(8,0)', upper - 3),
  chamberWorld('(8,0)', upper - 3, 0),
  chamberWorld(`(8,${upper - 5},0)`, 6),
]) {
  const heights = new Float32Array(gridSize ** 2);
  assert.throws(
    () => compile(source, heights),
    (err) => {
      assert.ok(err instanceof WorldInputError);
      assert.equal(err.diagnostics[0]?.code, 'world.bounds');
      assert.equal(err.diagnostics[0]?.location?.line, 7);
      return true;
    },
  );
  assert.ok(heights.every((h) => h === 0));
}
assert.equal(compile(chamberWorld('(8,0)', upper - 4)).caves[1]!.chambers[0]!.center[1], lower);
const acceptedHall = compile(chamberWorld(`(8,${upper - 6},0)`, 6)).caves[1]!.chambers[0]!;
assert.equal(acceptedHall.center[1] + acceptedHall.height, upper);
