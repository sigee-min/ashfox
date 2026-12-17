import type { WorldCompiledSettlement } from '../../src/compiler/world/contract';
import type { WorldWaypointRef } from '../../src/project/world/contract';
import assert from 'node:assert/strict';
import { insertMissedBridgeWaypoints } from '../../src/compiler/world/bridgeWaypoints';
import {
  resolveRoadWaypoints,
  assertWaypointsClearOfBuildings,
  indexRoadBuildings,
  type Xz,
} from '../../src/compiler/world/roadWaypoints';
import { validateWorldRoutes } from '../../src/project/world/validate';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { makeFixtureVillage } from '../support/worldpaving';
import { exhaustiveBounds } from './worldbinwork';

const file = 'routes.ashfox';
const source = parseWorldSource(
  `ashfox 1
world names {
 terrain { size = 64u; chunk_size = 32u; seed = 3; }
 region land { landform = continent; at = (0, 0); radius = 30; elevation = 10; climate = temperate; }
 road lane { from = (-20, 0); to = (20, 0); width = 4; surface = stone; }
 route trailway { kind = trail; from = land; to = (20, 12); width = 3; surface = dirt; }
}`,
  file,
);
const road = source.roads[0]!;

const checkSuggestions = (n: number) => {
  const regions = Array.from({ length: n }, (_, i) => ({
    ...source.regions[0]!,
    name: i ? 'ridge' + i : 'land',
  }));
  const roads = Array.from({ length: n }, () => road);
  const routes = Array.from({ length: n }, () => source.routes[0]!);
  const original = Set.prototype[Symbol.iterator];
  let copies = 0;
  Set.prototype[Symbol.iterator] = function () {
    if (this.has('land')) copies++;
    return original.call(this);
  };
  try {
    validateWorldRoutes({ ...source, roads, routes }, regions, new Set(), file);
    assert.equal(copies, 0);
    const invalid = { ...road, from: { kind: 'anchor', name: 'landd' } as const };
    assert.throws(
      () => validateWorldRoutes({ ...source, roads: [invalid] }, regions, new Set(), file),
      (e) => {
        assert.ok(e instanceof WorldInputError);
        assert.equal(e.detail.file, file);
        assert.equal(e.detail.actual, 'landd');
        assert.equal(e.detail.span?.start.line, 1);
        assert.equal(e.detail.span.start.column, 1);
        const [diagnostic] = e.diagnostics;
        assert.ok(diagnostic);
        assert.equal(diagnostic.actual, 'landd');
        assert.deepEqual(diagnostic.suggestions, ['land']);
        assert.equal(diagnostic.docs, 'ashfox docs world');
        assert.equal(
          diagnostic.message,
          'expected declared settlement or region anchor; got landd Did you mean "land"?',
        );
        assert.equal(diagnostic.hint, "Hint: run 'ashfox docs world'");
        assert.equal(e.message, `${diagnostic.message} ${diagnostic.hint}`);
        return true;
      },
    );
    assert.ok(copies > 0, 'missing anchor enumerates suggestions');
  } finally {
    Set.prototype[Symbol.iterator] = original;
  }
};

const bridge = (x: number, z: number) => ({ x, z, width: 4 });
const spline = {
  pts2d: [
    [0, 0],
    [100, 0],
    [100, 100],
  ],
  legEnds: [1, 2],
} as const;
const misses = [bridge(90, 30), bridge(20, 6), bridge(20, -6), bridge(70, 10), bridge(50, 2)];
const adjusted = insertMissedBridgeWaypoints(spline, spline.pts2d, misses)!;
assert.deepEqual(adjusted, [
  [0, 0],
  [20, -6],
  [20, 6],
  [70, 10],
  [100, 0],
  [90, 30],
  [100, 100],
]);
assert.deepEqual(insertMissedBridgeWaypoints(spline, spline.pts2d, misses.reverse()), adjusted);
assert.equal(insertMissedBridgeWaypoints(spline, spline.pts2d, [bridge(45, 0)]), null);

const measureMerge = (n: number, retrace = false) => {
  let reads = 0,
    tailReads = 0;
  const points = Array.from({ length: n + 1 }, (_, i): Xz => [(retrace ? i % 2 : i) * 10, 0]);
  const pts2d = new Proxy(points, {
    get(target, key, receiver) {
      if (key !== 'length') reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const waypoints = new Proxy(points, {
    get(target, key, receiver) {
      if (key !== 'length') tailReads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const legEnds = points.slice(1).map((_, i) => i + 1);
  const bridges = Array.from({ length: n }, (_, i) => bridge(9 - i / n, 6));
  const merged = insertMissedBridgeWaypoints({ pts2d, legEnds }, waypoints, bridges)!;
  assert.equal(merged.length, 2 * n + 1);
  assert.deepEqual(
    merged.slice(1, n + 1),
    bridges.reverse().map(({ x, z }) => [x, z]),
  );
  assert.deepEqual(merged.slice(n + 1), points.slice(1));
  assert.equal(tailReads, n + 1);
  assert.ok(reads <= 5 * n);
  return reads;
};

const exhaustiveDiagonal = (points: readonly Xz[], bridges: ReturnType<typeof bridge>[]) => {
  const hits = bridges.map(({ x, z }) => {
    let best = { distance: Infinity, segment: -1, t: 0 };
    for (let i = 0; i < points.length - 1; i++) {
      const [a, b] = points[i]!;
      const step = points[i + 1]![0] - a;
      // Both axes have the same step and every projection lies inside the segment.
      const t = ((x - a) * step + (z - b) * step) / (2 * step * step);
      const distance = Math.hypot(x - (a + t * step), z - (b + t * step));
      if (distance < best.distance) best = { distance, segment: i, t };
    }
    assert.ok(best.distance > 3.5);
    return { ...best, point: [x, z] };
  });
  hits.sort((a, b) => a.segment - b.segment || a.t - b.t);
  return points.flatMap((point, i) => [
    point,
    ...hits.filter((hit) => hit.segment === i).map((hit) => hit.point),
  ]);
};

const measureDiagonal = (n: number) => {
  const points = Array.from({ length: n + 1 }, (_, i): Xz => [10 * (i % 2), 10 * (i % 2)]);
  const bridges = Array.from({ length: n }, (_, i) => bridge(2 + i / n, 8)).reverse();
  let reads = 0;
  const pts2d = new Proxy(points, {
    get(target, key, receiver) {
      if (key !== 'length') reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const legEnds = points.slice(1).map((_, i) => i + 1);
  const merged = insertMissedBridgeWaypoints({ pts2d, legEnds }, points, bridges);
  assert.deepEqual(merged, exhaustiveDiagonal(points, bridges));
  // Indexing reads two endpoints per segment, then each projection reads two more.
  return (reads - 2 * n) / 2;
};

const { village } = makeFixtureVillage('medieval_town', 0, 0);
const building = village.entries[0]!.placement;
const verifyClearance = (n: number) => {
  let visits = 0;
  const distant = Array.from({ length: n }, (_, i) => ({
    ...building,
    get position() {
      visits++;
      return [i * 20, 12, 1000] as const;
    },
  }));
  const rotated = {
    ...building,
    alias: 'first',
    position: [20, 12, 8] as const,
    footprint: [4, 10] as const,
    facingDeg: 90 as const,
  };
  const sites = [
    { ...village, name: 'one', padElevation: 12, placements: distant },
    {
      ...village,
      name: 'two',
      padElevation: 12,
      placements: [rotated, { ...rotated, alias: 'second', footprint: [20, 20] as const }],
    },
  ];
  const test = () => {
    const at = indexRoadBuildings(sites);
    const clear = Array.from({ length: n }, (_, i): Xz => [i, -100]);
    assertWaypointsClearOfBuildings(road, clear, at, file);
    assert.equal(at(25, 10)?.placement.alias, 'first');
    assert.equal(at(25.01, 10)?.placement.alias, 'second');
    assert.throws(
      () => assertWaypointsClearOfBuildings(road, adjusted, at, file),
      (e) =>
        e instanceof WorldInputError &&
        e.detail.actual === '(20, 6) inside two.first' &&
        e.detail.span === road.span,
    );
  };
  test();
  assert.ok(visits <= 2 * n);
  exhaustiveBounds(test);
  assert.ok(visits >= n * n);
};

const town: WorldCompiledSettlement = {
  name: 'town',
  at: [0, 0],
  radius: 10,
  safeZone: 10,
  padElevation: 5,
  placements: [],
  gates: [{ id: 'east', roadName: 'lane', position: [10, 5, 0], outwardDir: [1, 0], width: 3 }],
};
const gate = { kind: 'anchor', name: town.name } as const;
const region = { kind: 'anchor', name: 'land' } as const;
const point = (x: number, z = 0): WorldWaypointRef => ({ kind: 'point', at: [x, z] });
const fromGate = (refs: WorldWaypointRef[], reverse: boolean) => {
  const route = [gate, ...refs, point(20)];
  const points = resolveRoadWaypoints(
    reverse ? route.reverse() : route,
    'lane',
    new Map([['land', [9, 0]]]),
    new Map([[town.name, town]]),
    false,
  );
  return reverse ? points.reverse() : points;
};

const verifyGateCleanup = (reverse: boolean) => {
  for (const refs of [
    [point(10), region],
    [point(9), region],
    [region, point(9)],
    [point(9.1), region],
  ]) {
    assert.deepEqual(fromGate(refs, reverse), [
      [10, 0],
      [9, 0],
      [20, 0],
    ]);
  }
  assert.deepEqual(fromGate([point(9), point(13), point(15)], reverse), [
    [10, 0],
    [13, 0],
    [15, 0],
    [20, 0],
  ]);
  for (const count of [1024, 2048]) {
    const rejected = Array.from({ length: count }, (_, i) => point(1, i % 2 ? 5 : -5));
    const splice = Array.prototype.splice;
    let moved = 0;
    Array.prototype.splice = function <T>(this: T[], start: number, remove = 0, ...items: T[]) {
      moved += this.length - start - remove;
      return splice.call(this, start, remove, ...items);
    };
    try {
      assert.deepEqual(fromGate(rejected, reverse), [
        [10, 0],
        [20, 0],
      ]);
      assert.ok(moved <= count);
    } finally {
      Array.prototype.splice = splice;
    }
  }
};

export const verifyWaypoints = () => {
  for (const reverse of [false, true]) verifyGateCleanup(reverse);
  for (const n of [32, 64]) {
    checkSuggestions(n);
    verifyClearance(n);
  }
  for (const retrace of [true, false]) {
    const small = measureMerge(128, retrace);
    assert.ok(measureMerge(256, retrace) <= 2.1 * small);
  }
  const projections = measureDiagonal(128);
  assert.ok(measureDiagonal(256) <= 2 * projections);
  // Equal projections, including zero-length segments, use the earliest leg.
  const tie = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
    [0, 10],
  ] as const;
  const path = { pts2d: tie, legEnds: [1, 2, 3, 4] };
  assert.deepEqual(insertMissedBridgeWaypoints(path, tie, [bridge(-5, 10), bridge(5, 5)]), [
    [0, 0],
    [5, 5],
    [10, 0],
    [10, 10],
    [-5, 10],
    [0, 10],
    [0, 10],
  ]);
  // The later diagonal has the lower box bound, but ties the first segment at distance 5.
  const folded = [
    [-5, -10],
    [-5, 15],
    [10, -5],
  ] as const;
  assert.deepEqual(
    insertMissedBridgeWaypoints({ pts2d: folded, legEnds: [1, 2] }, folded, [bridge(0, 0)]),
    [folded[0], [0, 0], folded[1], folded[2]],
  );
  const zero = [
    [0, 0],
    [0, 0],
    [10, 0],
  ] as const;
  assert.deepEqual(
    insertMissedBridgeWaypoints({ pts2d: zero, legEnds: [1, 2] }, zero, [bridge(-5, 0)]),
    [
      [0, 0],
      [-5, 0],
      [0, 0],
      [10, 0],
    ],
  );
};
