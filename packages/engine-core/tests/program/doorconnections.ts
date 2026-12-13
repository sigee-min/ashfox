import assert from 'node:assert/strict';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import {
  doorObstructions,
  nearestStreetPoint,
} from '../../src/compiler/world/village/doorConnections';
import { reassertVillagePlazaSurface } from '../../src/compiler/world/village/lanes';
import {
  gridCellIndex,
  type PlannedVillage,
  type Xz,
} from '../../src/compiler/world/village/contract';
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
  return best;
};

const scoreDoors = (entries: readonly Entry[], points: readonly Xz[]) => {
  const blocked = doorObstructions(entries);
  const graph = { ...village.streetGraph, edges: [{ ...village.streetGraph.edges[0]!, points }] };
  const plan = { ...village, entries, streetGraph: graph };
  return entries.map((e) => nearestStreetPoint(plan, e.doorThreshold, e.placement, blocked));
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
    assert.equal(destinations[0], points[entries.length - 1]);
  }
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
      role: 'farmhouse' as const,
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
    placement: { ...base.placement, alias: 'house0', role: 'inn' as const },
  };
  const reference = makeEnv(129, 128);
  reassertVillagePlazaSurface({ ...village, entries }, [...paths, missing], reference);
  aliases = 0;
  reassertVillagePlazaSurface(
    { ...village, entries: [...entries, duplicate] },
    [...paths, missing],
    env,
  );
  assert.ok(aliases >= n && aliases <= 3 * n, 'linear alias reads including pad and mask passes');
  assert.equal(env.roadSurface[gridCellIndex(env, -28, 20)], GRAVEL_SURFACE);
  assert.ok(env.roadMask[gridCellIndex(env, -28, 30)]! > 0.9);
  assert.deepEqual(env.heights, reference.heights);
  assert.deepEqual(env.roadSurface, reference.roadSurface);
  assert.deepEqual(env.roadMask, reference.roadMask);
};

export const verifyDoors = () => {
  verifyDestinations();
  assert.ok(visits(64) < 2.2 * visits(32));
  for (const n of [16, 32]) verifyPaint(n);
};
