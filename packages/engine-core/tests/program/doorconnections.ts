import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import {
  doorObstructions,
  indexStreetPoints,
} from '../../src/compiler/world/village/doorConnections';
import {
  compileVillageLanes,
  reassertVillagePlazaSurface,
} from '../../src/compiler/world/village/lanes';
import {
  gridCellIndex,
  type PlannedVillage,
  type Xz,
} from '../../src/compiler/world/village/contract';
import {
  detourDoorPath,
  detourGraphEdgesAroundEntries,
} from '../../src/compiler/world/village/streetDetour';
import { GRAVEL_SURFACE } from '../../src/compiler/world/village/paving';
import { makeFixtureVillage, makeEnv } from '../support/worldpaving';

const { village, lanes } = makeFixtureVillage('medieval_town', 0, 0);
const base = village.entries[0]!;
type Entry = PlannedVillage['entries'][number];

const exhaustive = (entry: Entry, entries: readonly Entry[], points: readonly Xz[]) => {
  const [x, z] = entry.doorThreshold;
  let best = village.plazaCenter,
    score = Infinity;
  for (const pt of points) {
    const dx = pt[0] - x,
      dz = pt[1] - z;
    const hits = ({ placement }: Entry) => {
      for (let i = 1; i <= 6; i++) {
        if (isPointInPlacement(placement, x + dx * (i / 7), z + dz * (i / 7), 0.4)) return true;
      }
      return false;
    };
    const d = Math.hypot(dx, dz) + Number(hits(entry)) * 500 + Number(entries.some(hits)) * 250;
    if (d < score) {
      best = pt;
      score = d;
    }
  }
  return { target: best, score };
};

const scoreDoors = (entries: readonly Entry[], points: readonly Xz[]) => {
  const blocked = doorObstructions(entries);
  const graph = { ...village.streetGraph, edges: [{ ...village.streetGraph.edges[0]!, points }] };
  const plan = { ...village, entries, streetGraph: graph };
  const nearest = indexStreetPoints(plan);
  return entries.map((e) => nearest(e, blocked));
};

const verifyDestinations = () => {
  const points: readonly Xz[] = [
    [4, 15],
    [4, 1],
    [15, 8],
    [-12, 8],
  ];
  const blocker = {
    ...base,
    placement: {
      ...base.placement,
      position: [4, 12, 12] as const,
      footprint: [2, 6] as const,
      facingDeg: 90 as const,
    },
  };
  for (const entries of [[base], [base, blocker]]) {
    const destinations = scoreDoors(entries, points);
    assert.deepEqual(
      destinations,
      entries.map((e) => exhaustive(e, entries, points)),
    );
    assert.equal(destinations[0]!.target, points[entries.length - 1]);
  }
};

const streetProbes = (n: number) => {
  let probes = 0;
  const entries = Array.from({ length: n }, (_, i) => {
    const x = (i % 16) * 30,
      z = Math.floor(i / 16) * 30;
    return {
      ...base,
      doorThreshold: [x, z] as const,
      placement: { ...base.placement, position: [x + 5, 12, z] as const },
    };
  });
  const points = entries.map(
    ({ doorThreshold: [x, z] }) =>
      new Proxy([x - 1, z] as const, {
        get(target, key, receiver) {
          if (key === '0' || key === '1') probes++;
          return Reflect.get(target, key, receiver);
        },
      }),
  );
  const edge = { ...village.streetGraph.edges[0]!, points };
  const nearest = indexStreetPoints({
    ...village,
    entries,
    streetGraph: { ...village.streetGraph, edges: [edge] },
  });
  const blocked = doorObstructions(entries);
  probes = 0;
  entries.forEach((entry, i) => assert.equal(nearest(entry, blocked).target, points[i]));
  assert.ok(probes > 0 && probes < 100 * n);
  return probes;
};

const visits = (n: number) => {
  let probes = 0;
  const entries = Array.from({ length: n }, (_, i) => {
    const x = i * 30;
    return {
      ...base,
      doorThreshold: [x, 10] as const,
      placement: {
        ...base.placement,
        get position() {
          probes++;
          return [x, 12, 16] as const;
        },
      },
    };
  });
  const destinations = scoreDoors(entries, [
    [0, 0],
    [1, 0],
    [2, 0],
  ]);
  assert.equal(destinations.length, n);
  assert.ok(probes > 0 && probes <= 40 * n);
  return probes;
};

const verifyPaint = (n: number) => {
  const env = makeEnv(129, 128);
  let aliases = 0;
  const entries = Array.from({ length: n }, (_, i) => ({
    ...base,
    placement: {
      ...base.placement,
      building: testStructureCatalog.building(['farmhouse']),
      get alias() {
        aliases++;
        return 'house' + i;
      },
    },
  }));
  const points = [
    [-30, 12, 20],
    [-26, 12, 20],
  ] as const;
  const guarded = new Proxy(points, {
    get(target, key, receiver) {
      assert.notEqual(key, 'map', 'paint must not remap points or collect unused triples');
      return Reflect.get(target, key, receiver);
    },
  });
  const paths = entries.map((_, i) => ({
    ...lanes.at(-1)!,
    targetAlias: 'house' + i,
    points: guarded,
  }));
  const missing = {
    ...paths[0]!,
    targetAlias: 'missing',
    points: [
      [-30, 12, 30],
      [-26, 12, 30],
    ] as const,
  };
  const duplicate = {
    ...base,
    placement: {
      ...base.placement,
      alias: 'house0',
      building: testStructureCatalog.building(['inn']),
    },
  };
  const reference = makeEnv(129, 128);
  reassertVillagePlazaSurface({ ...village, entries }, [...paths, missing], reference, []);
  aliases = 0;
  reassertVillagePlazaSurface(
    { ...village, entries: [...entries, duplicate] },
    [...paths, missing],
    env,
    [],
  );
  assert.ok(aliases >= n && aliases <= 3 * n, 'linear alias reads including pad and mask passes');
  assert.equal(env.roadSurface[gridCellIndex(env, -28, 20)], GRAVEL_SURFACE);
  assert.ok(env.roadMask[gridCellIndex(env, -28, 30)]! > 0.9);
  assert.deepEqual(env.heights, reference.heights);
  assert.deepEqual(env.roadSurface, reference.roadSurface);
  assert.deepEqual(env.roadMask, reference.roadMask);
};

const connector = (depth: number, wetX?: number, obstacle: Xz = [-5, 8]) => {
  const env = makeEnv(65, 64);
  if (wetX !== undefined) {
    const idx = gridCellIndex(env, wetX, 8);
    env.riverMask[idx] = 1;
    env.baseHeights[idx] = env.seaLevel;
  }
  const other = {
    ...base,
    placement: {
      ...base.placement,
      alias: 'other',
      position: [obstacle[0], 12, obstacle[1]] as const,
      footprint: [2, depth] as const,
    },
  };
  const edge = {
    ...village.streetGraph.edges[0]!,
    points: [
      [-16, 8],
      [-14, 8],
    ] as const,
  };
  const plan = {
    ...village,
    entries: depth ? [base, other] : [base],
    streetGraph: { ...village.streetGraph, edges: [edge] },
  };
  const result = compileVillageLanes(plan, env, 'village.ashfox');
  const path = result.lanes.find((l) => l.targetAlias === 'hall');
  if (!path) {
    assert.equal(env.roadMask[gridCellIndex(env, -10, 8)], 0, 'no partial approach');
    return undefined;
  }
  const points = path.points.map(([x, , z]) => [x, z] as const);
  for (const [i, [x, z]] of points.entries()) {
    const [ax, az] = points[i - 1] ?? [x, z];
    for (const t of [0, 0.5, 1]) {
      const idx = gridCellIndex(env, ax + (x - ax) * t, az + (z - az) * t);
      assert.ok(env.roadMask[idx]! >= 0.9);
    }
  }
  return points;
};

const verifyDetours = () => {
  assert.equal(connector(0, 4), undefined, 'wet door');
  assert.equal(connector(0, -8), undefined, 'wet approach');
  assert.equal(connector(80), undefined, 'no bypass inside the map');
  assert.deepEqual(
    connector(2, undefined, [3, 7])?.at(-1),
    [4, 9],
    'meet the dry edge of a partly occupied doorway',
  );
  const straight = Array.from({ length: 19 }, (_, i) => [i - 14, 8]);
  assert.deepEqual(connector(0), straight);
  assert.deepEqual(connector(2), [
    ...straight.slice(0, 8),
    [-7, 9],
    [-8, 10],
    [-8, 11],
    [-7, 11],
    [-6, 11],
    [-5, 11],
    [-3, 11],
    [-2, 11],
    [-2, 10],
    [-3, 9],
    ...straight.slice(11),
  ]);
};

const streetEntry = (x: number, z: number, doorThreshold: Xz = [x + 4, z]): Entry => ({
  ...base,
  doorThreshold,
  placement: { ...base.placement, position: [x, 12, z], footprint: [2, 4], facingDeg: 90 },
});

const verifyStreetQueries = () => {
  const env = makeEnv(65, 64);
  const edge = (z: number) => ({
    ...village.streetGraph.edges[0]!,
    points: [
      [-12, z],
      [12, z],
    ] as const,
  });
  const route = (entries: readonly Entry[], z = 0) =>
    detourGraphEdgesAroundEntries(env, [edge(z)], entries, true)[0]!.points;
  const center = streetEntry(0, 0);
  // A rotated footprint reaches z=-1. Exactly 1.85 farther still triggers the setback.
  assert.deepEqual(route([center], -2.85)[4], [-8, -2]);
  assert.ok(route([center], -2.851).every(([, z]) => z === -3));
  const pushed = [streetEntry(-12, 0, [-6, 4]), streetEntry(-6, 4, [0, 4])];
  assert.deepEqual(route(pushed)[0], [0, 4]);
  // Exhaustive routing chooses different bypasses in the two insertion orders.
  const pair = [streetEntry(3, 0), streetEntry(-3, 0)];
  const expected = route(pair);
  assert.deepEqual(expected[2], [-10, 0]);
  assert.deepEqual(route([...pair].reverse())[2], [-10, 1]);
  for (const n of [32, 64]) {
    let reads = 0;
    const remote = Array.from({ length: n }, (_, i) => ({
      ...base,
      get placement() {
        reads++;
        return streetEntry(i * 8, 100).placement;
      },
    }));
    const entries = [...remote, ...pair];
    const blocked = doorObstructions(entries);
    assert.equal(blocked([-12, 8], [12, 8]), false);
    assert.ok(reads > 0);
    reads = 0;
    const edges = detourGraphEdgesAroundEntries(
      env,
      Array.from({ length: n }, () => edge(8)),
      entries,
      true,
    );
    assert.equal(edges.length, n);
    assert.deepEqual(route(entries), expected);
    assert.deepEqual(
      detourDoorPath(edge(8).points, entries, env, {}, 2.4),
      detourDoorPath(edge(8).points, pair, env, {}, 2.4),
    );
    assert.equal(reads, 0, 'remote placements are never tested after indexing');
  }
};

export const verifyDoors = () => {
  verifyDetours();
  verifyStreetQueries();
  verifyDestinations();
  for (const points of [
    [],
    [
      [4, 9],
      [4, 7],
    ],
    [
      [8, 8],
      [10, 8],
    ],
    [
      [7, 8],
      [-300, 8],
    ],
  ] as const) {
    assert.deepEqual(scoreDoors([base], points), [exhaustive(base, [base], points)]);
  }
  assert.ok(streetProbes(512) < 3 * streetProbes(256));
  assert.ok(visits(64) < 2.2 * visits(32));
  for (const n of [16, 32]) verifyPaint(n);
};
