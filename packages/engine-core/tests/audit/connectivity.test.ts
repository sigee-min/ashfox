import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { compareText } from '@ashfox/internal-contracts';
import { buildObbBroadPhase } from '../../src/audit/model/broadPhase';
import type { AuditObb } from '../../src/audit/model/geometry';
import { obbsTouchWithin } from '../../src/audit/model/shearedBox';
import { findFloatingComponents } from '../../src/audit/model/silhouette';

const makeBoxObb = (
  nodeId: string,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  angled = false,
): AuditObb => {
  const ax = angled ? ([Math.SQRT1_2, Math.SQRT1_2, 0] as const) : ([1, 0, 0] as const);
  const ay = angled ? ([-Math.SQRT1_2, Math.SQRT1_2, 0] as const) : ([0, 1, 0] as const);
  const az = [0, 0, 1] as const;
  const rx = Math.abs(ax[0]) * hx + Math.abs(ay[0]) * hy;
  const ry = Math.abs(ax[1]) * hx + Math.abs(ay[1]) * hy;
  return {
    nodeId,
    parentId: null,
    center: [cx, cy, cz],
    half: [hx, hy, hz],
    ax,
    ay,
    az,
    corners: [],
    aabbMin: [cx - rx, cy - ry, cz - hz],
    aabbMax: [cx + rx, cy + ry, cz + hz],
    volume: hx * hy * hz * 8,
    angled,
    isPlane: false,
    solidPlane: false,
    opaque: true,
  };
};

const referenceFindFloatingComponents = (
  obbs: readonly AuditObb[],
  margin = 0.15,
): readonly string[] => {
  if (obbs.length <= 1) return [];
  const visited = new Uint8Array(obbs.length);
  const components: number[][] = [];
  for (let i = 0; i < obbs.length; i += 1) {
    if (visited[i] !== 0) continue;
    const queue = [i];
    const comp: number[] = [];
    visited[i] = 1;
    while (queue.length > 0) {
      const cur = queue.pop()!;
      comp.push(cur);
      for (let next = 0; next < obbs.length; next += 1) {
        if (visited[next] !== 0) continue;
        if (obbsTouchWithin(obbs[cur]!, obbs[next]!, margin)) {
          visited[next] = 1;
          queue.push(next);
        }
      }
    }
    components.push(comp);
  }
  if (components.length <= 1) return [];
  let mainIndex = 0;
  let maxVolume = -1;
  for (let i = 0; i < components.length; i += 1) {
    const vol = components[i]!.reduce((sum, idx) => sum + obbs[idx]!.volume, 0);
    if (vol > maxVolume) {
      maxVolume = vol;
      mainIndex = i;
    }
  }
  const floating: string[] = [];
  for (let i = 0; i < components.length; i += 1) {
    if (i === mainIndex) continue;
    for (const idx of components[i]!) floating.push(obbs[idx]!.nodeId);
  }
  return floating.sort(compareText);
};

// 1. Wide left-spanning bridge + out-of-order nodes + rotated OBBs + equal-volume tie
const mixedScene: AuditObb[] = [
  makeBoxObb('right_leaf', 9.0, 0, 0, 1, 1, 1),
  makeBoxObb('left_anchor', 1.0, 0, 0, 1, 1, 1),
  makeBoxObb('wide_bridge', 5.0, 0, 0, 5.0, 0.5, 0.5),
  makeBoxObb('mid_detached_y', 5.0, 4.0, 0, 1, 1, 1),
  makeBoxObb('angled_touch', 1.5, 1.5, 0, 1, 0.5, 0.5, true),
  makeBoxObb('floater_b', 20.0, 0, 0, 1, 1, 1),
  makeBoxObb('floater_a', 21.8, 0, 0, 1, 1, 1),
];
const mixedIndex = buildObbBroadPhase(mixedScene);
assert.deepEqual(
  findFloatingComponents(mixedIndex, 0.15),
  referenceFindFloatingComponents(mixedScene, 0.15),
);
assert.deepEqual(
  findFloatingComponents(mixedIndex, 0.0),
  referenceFindFloatingComponents(mixedScene, 0.0),
);

// Equal-volume components tie-break by smallest original index
const tiedScene: AuditObb[] = [
  makeBoxObb('comp_first', 0, 0, 0, 1, 1, 1),
  makeBoxObb('comp_second', 10, 0, 0, 1, 1, 1),
];
assert.deepEqual(
  findFloatingComponents(buildObbBroadPhase(tiedScene), 0.15),
  referenceFindFloatingComponents(tiedScene, 0.15),
);

// 2. Deterministic pseudo-random fuzz parity across scattered clusters
let seed = 0x13579bdf;
const nextRand = (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0xffffffff;
};
for (let trial = 0; trial < 25; trial += 1) {
  const obbs: AuditObb[] = [];
  for (let i = 0; i < 40; i += 1) {
    obbs.push(
      makeBoxObb(
        `n_${i}`,
        (nextRand() - 0.5) * 30,
        (nextRand() - 0.5) * 10,
        (nextRand() - 0.5) * 10,
        0.4 + nextRand() * 1.4,
        0.4 + nextRand() * 1.4,
        0.4 + nextRand() * 1.4,
        i % 4 === 0,
      ),
    );
  }
  assert.deepEqual(
    findFloatingComponents(buildObbBroadPhase(obbs), 0.15),
    referenceFindFloatingComponents(obbs, 0.15),
  );
}

// 3. Large-scene sweep-and-prune check (2,000 parts in main chain + 20 floating islands)
const largeScene: AuditObb[] = [];
for (let i = 1999; i >= 0; i -= 1) {
  largeScene.push(makeBoxObb(`main_${i}`, i * 1.8, (i % 5) * 0.1, 0, 1.0, 1.0, 1.0));
}
for (let i = 0; i < 20; i += 1) {
  largeScene.push(makeBoxObb(`island_${i}`, 5000 + i * 5, 0, 0, 0.5, 0.5, 0.5));
}
const t0 = performance.now();
const largeFloating = findFloatingComponents(buildObbBroadPhase(largeScene), 0.15);
const elapsedMs = performance.now() - t0;
assert.equal(largeFloating.length, 20);
assert.equal(largeFloating[0], 'island_0');
assert.equal(largeFloating[19], 'island_9');
assert.ok(elapsedMs < 2000, `Expected sweep-and-prune on 2020 OBBs < 2000ms, got ${elapsedMs}ms`);

console.log(`OBB connectivity sweep-and-prune ok (2020 OBBs in ${elapsedMs.toFixed(1)}ms)`);
