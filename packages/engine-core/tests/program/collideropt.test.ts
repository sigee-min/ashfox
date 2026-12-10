import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import {
  computeModelColliders,
  type ModelCollider,
  type SceneNode,
  type StructureGrid,
} from '../../src';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import {
  buildGroupGrid,
  forEachClusterNeighbor,
  reindexCluster,
  type BoxBounds,
} from '../../src/model/colliderGrid';
import { runGreedyMergePass, type GreedyCluster } from '../../src/model/colliderHeap';
import type { SceneGraph } from '../../src/model/scene';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';

const pointInBoxCollider = (pt: readonly [number, number, number], c: ModelCollider): boolean => {
  if (c.shape !== 'box') return false;
  return (
    pt[0] >= c.min[0] + 1e-4 &&
    pt[0] <= c.max[0] - 1e-4 &&
    pt[1] >= c.min[1] + 1e-4 &&
    pt[1] <= c.max[1] - 1e-4 &&
    pt[2] >= c.min[2] + 1e-4 &&
    pt[2] <= c.max[2] - 1e-4
  );
};

// 1. Solid 3x3x3 voxel grid merges into 1 single collider (6-face-occluded interior voxel skipped).
{
  const voxels = new Int32Array(27).fill(1);
  const grid: StructureGrid = {
    id: 'solid3',
    dataVersion: 3955,
    density: 1,
    seed: 1,
    size: [3, 3, 3],
    states: ['minecraft:air', 'minecraft:stone_bricks'],
    voxels: publishReadonly(voxels),
    customTags: new Array(27).fill(null),
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 1,
    },
  };
  const meta = buildPlayableStructureMeta(grid, [], grid.states.map(describeBlockState));
  assert.equal(meta.colliders.length, 1, '3x3x3 solid cube should merge into 1 collider');
}

// 2. Showcase collider regressions: planes excluded, hollow cavities & walkways preserved.
// Only these three showcase entries are asserted; their reachable slice compiles the same
// products without the full showcase core.
const compiled = sliceShowcaseWorkspaceCached({
  models: ['berry_thicket', 'treasure_chest'],
  structures: ['tavern'],
});
if (compiled.ok) {
  // Berry thicket excludes decorative planes (top leaf cards reach >0.9m while cube AABB stops at 0.84m)
  const thicket = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'berry_thicket',
  );
  assert.ok(thicket && thicket.kind === 'model');
  const thicketCols = computeModelColliders(thicket.model, thicket.telemetry);
  assert.ok(thicketCols.colliders.length >= 1 && thicketCols.colliders.length <= 8);
  assert.ok(
    thicketCols.aabb.max[1] < 0.86,
    'berry_thicket colliders fit compact bush volume without protruding cards',
  );

  // Treasure chest keeps openable interior cavity & lid separate from base
  const chest = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'treasure_chest',
  );
  assert.ok(chest && chest.kind === 'model');
  const chestCols = computeModelColliders(chest.model, chest.telemetry);
  assert.ok(chestCols.colliders.length > 1, 'treasure_chest must NOT collapse to 1 sealed AABB');
  const chestInteriorPt: readonly [number, number, number] = [0, 5 / 16, 0];
  assert.equal(
    chestCols.colliders.some((c) => pointInBoxCollider(chestInteriorPt, c)),
    false,
    'treasure_chest interior cavity must remain unsealed',
  );

  // Tavern colliders stay bounded with all clear_path_cells & doorways unobstructed. Stairs,
  // slabs, panes and fences collide by block shape (stepped treads, not unit cubes), which
  // costs boxes on stair roofs; the cap bounds that growth.
  const tavern = compiled.products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === 'tavern',
  );
  assert.ok(tavern && tavern.kind === 'structure');
  assert.ok(
    tavern.structure.playableMeta.colliders.length <= 600,
    `Expected tavern colliders <= 600, got ${tavern.structure.playableMeta.colliders.length}`,
  );
  assert.equal(tavern.structure.audit.passed, true);
}

const unionTwo = (a: GreedyCluster['box'], b: GreedyCluster['box']): GreedyCluster['box'] => ({
  min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
  max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
});

const boxContainsPoint = (
  pt: readonly [number, number, number],
  box: GreedyCluster['box'],
): boolean =>
  pt[0] >= box.min[0] - 1e-4 &&
  pt[0] <= box.max[0] + 1e-4 &&
  pt[1] >= box.min[1] - 1e-4 &&
  pt[1] <= box.max[1] + 1e-4 &&
  pt[2] >= box.min[2] - 1e-4 &&
  pt[2] <= box.max[2] + 1e-4;

// Many overlapping boxes merge via bounded candidate heap without quadratic/cubic rescan stalls
{
  const clusters: GreedyCluster[] = Array.from({ length: 800 }, (_, i) => ({
    boneGroup: '__static__',
    box: { min: [i * 0.001, 0, 0], max: [i * 0.001 + 1, 1, 1] },
  }));
  const startMs = performance.now();
  const merged = runGreedyMergePass(clusters, [], 0.02, 1.35, 1, () => false, unionTwo);
  const elapsedMs = performance.now() - startMs;
  assert.ok(merged.length <= 2, `Expected <= 2 merged clusters, got ${merged.length}`);
  assert.ok(elapsedMs < 1000, `Expected 800-box merge < 1000ms, got ${elapsedMs.toFixed(1)}ms`);
}

// Scale regression (#414): 4,096 coincident and shifted overlapping boxes stay bounded in memory & time
{
  const coincident: GreedyCluster[] = Array.from({ length: 4096 }, () => ({
    boneGroup: '__static__',
    box: { min: [0, 0, 0], max: [1, 1, 1] },
  }));
  const memBefore = process.memoryUsage().heapUsed;
  const startMs = performance.now();
  const mergedA = runGreedyMergePass(coincident, [], 0.02, 1.35, 1, () => false, unionTwo);
  const elapsedMs = performance.now() - startMs;
  const memDeltaMb = (process.memoryUsage().heapUsed - memBefore) / (1024 * 1024);
  const mergedB = runGreedyMergePass(coincident, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.equal(
    mergedA.length,
    1,
    `Expected 4,096 coincident boxes to merge to 1, got ${mergedA.length}`,
  );
  assert.deepEqual(mergedA[0]!.box, { min: [0, 0, 0], max: [1, 1, 1] });
  assert.deepEqual(mergedB, mergedA, '4,096 coincident box merge must be deterministic');
  assert.ok(
    elapsedMs < 1000,
    `Expected 4,096 coincident merge < 1000ms, got ${elapsedMs.toFixed(1)}ms`,
  );
  assert.ok(memDeltaMb < 64, `Expected bounded heap delta < 64MB, got ${memDeltaMb.toFixed(1)}MB`);
}

// Scale regression (#414): 16,384 coincident boxes (max compiler node budget) & 4,096 X-aligned non-overlapping boxes
{
  const maxBudgetBoxes: GreedyCluster[] = Array.from({ length: 16384 }, () => ({
    boneGroup: '__static__',
    box: { min: [0, 0, 0], max: [1, 1, 1] },
  }));
  const startMaxMs = performance.now();
  const mergedMax = runGreedyMergePass(maxBudgetBoxes, [], 0.02, 1.35, 1, () => false, unionTwo);
  const elapsedMaxMs = performance.now() - startMaxMs;
  assert.equal(
    mergedMax.length,
    1,
    `Expected 16,384 coincident boxes to merge to 1, got ${mergedMax.length}`,
  );
  assert.ok(
    elapsedMaxMs < 1500,
    `Expected 16,384-box merge < 1500ms, got ${elapsedMaxMs.toFixed(1)}ms`,
  );

  const disjointSameX: GreedyCluster[] = Array.from({ length: 4096 }, (_, i) => ({
    boneGroup: '__static__',
    box: { min: [0, i * 10, 0], max: [1, i * 10 + 1, 1] },
  }));
  const startDisjointMs = performance.now();
  const mergedDisjoint = runGreedyMergePass(
    disjointSameX,
    [],
    0.02,
    1.35,
    1,
    () => false,
    unionTwo,
  );
  const elapsedDisjointMs = performance.now() - startDisjointMs;
  assert.equal(mergedDisjoint.length, 4096, 'Disjoint Y-spaced boxes must not merge');
  assert.ok(
    elapsedDisjointMs < 1000,
    `Expected 4,096 X-aligned disjoint scan < 1000ms, got ${elapsedDisjointMs.toFixed(1)}ms`,
  );
}

// Scale regression (#414): animation boneGroup partitioning and cavity preservation at 4,096 overlapping boxes
{
  const groups = ['__static__', 'bone_lid', 'bone_handle'] as const;
  const multiGroup: GreedyCluster[] = Array.from({ length: 4096 }, (_, i) => ({
    boneGroup: groups[i % groups.length]!,
    box: { min: [0, 0, 0], max: [1, 1, 1] },
  }));
  const mergedGroups = runGreedyMergePass(multiGroup, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.equal(mergedGroups.length, 3, 'Merging must never cross animated boneGroup boundaries');
  assert.deepEqual(mergedGroups.map((c) => c.boneGroup).sort(), [...groups].sort());

  const probe: readonly [number, number, number] = [0.5, 0.5, 0.5];
  const hollowWalls: GreedyCluster[] = Array.from({ length: 4096 }, (_, i) => ({
    boneGroup: '__static__',
    box: i < 2048 ? { min: [0, 0, 0], max: [0.2, 1, 1] } : { min: [0.8, 0, 0], max: [1, 1, 1] },
  }));
  const mergedHollow = runGreedyMergePass(
    hollowWalls,
    [probe],
    1.0,
    10,
    1,
    (u, a, b, probes) =>
      probes.some(
        (p) => boxContainsPoint(p, u) && !boxContainsPoint(p, a) && !boxContainsPoint(p, b),
      ),
    unionTwo,
  );
  assert.equal(mergedHollow.length, 2, 'Two walls separated by a cavity probe must stay unmerged');
  assert.equal(
    mergedHollow.some((c) => boxContainsPoint(probe, c.box)),
    false,
    'Cavity probe must remain unsealed at scale',
  );
}

// Scale regression (#414): end-to-end computeModelColliders on 4,096 coincident prop cubes
{
  const face = { enabled: true, textureId: null };
  const faces = {
    north: face,
    south: face,
    east: face,
    west: face,
    up: face,
    down: face,
  };
  const nodes: Record<string, SceneNode> = {};
  const roots: string[] = [];
  for (let i = 0; i < 4096; i += 1) {
    const id = `c_${String(i).padStart(4, '0')}`;
    roots.push(id);
    nodes[id] = {
      id,
      name: id,
      kind: 'cube',
      parentId: null,
      visible: true,
      transform: {
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        pivot: [0, 0, 0],
      },
      inflate: 0,
      mirror: false,
      boxUv: false,
      faces,
      geometryMode: 'axis-box',
      bounds: { from: [0, 0, 0], to: [16, 16, 16] },
    };
  }
  const scene: SceneGraph = { nodes, roots };
  const startMs = performance.now();
  const resA = computeModelColliders({ scene, profile: 'prop' });
  const elapsedMs = performance.now() - startMs;
  const resB = computeModelColliders({ scene, profile: 'prop' });
  assert.equal(
    resA.colliders.length,
    1,
    `Expected 1 merged box collider, got ${resA.colliders.length}`,
  );
  assert.deepEqual(resA.aabb, { min: [0, 0, 0], max: [1, 1, 1] });
  assert.deepEqual(resB, resA, 'computeModelColliders must be deterministic at 4,096 boxes');
  assert.ok(
    elapsedMs < 1500,
    `Expected computeModelColliders(4096) < 1500ms, got ${elapsedMs.toFixed(1)}ms`,
  );
}

// Regression (#426): 2,048 isolated Y-lanes with two bridged X-boxes each must merge to 2,048 colliders
{
  const lanes: GreedyCluster[] = [];
  for (let i = 0; i < 2048; i += 1) {
    const y = i * 3;
    lanes.push({
      boneGroup: '__static__',
      box: { min: [0, y, 0], max: [1, y + 1, 1] },
    });
    lanes.push({
      boneGroup: '__static__',
      box: { min: [1.01, y, 0], max: [2.01, y + 1, 1] },
    });
  }
  const mergedLanes = runGreedyMergePass(lanes, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.equal(
    mergedLanes.length,
    2048,
    `Expected 2,048 isolated Y-lanes to merge into 2,048 colliders, got ${mergedLanes.length}`,
  );
  assert.deepEqual(mergedLanes[0]!.box, { min: [0, 0, 0], max: [2.01, 1, 1] });
  assert.deepEqual(mergedLanes[2047]!.box, {
    min: [0, 2047 * 3, 0],
    max: [2.01, 2047 * 3 + 1, 1],
  });
}

// Regression (#426): relaxed-pass chain merge reindexes moved survivor bounds before neighbor lookup
{
  const relaxed: GreedyCluster[] = [
    { boneGroup: '__static__', box: { min: [2.07, 0, 0], max: [3.07, 1, 1] } },
    { boneGroup: '__static__', box: { min: [1.04, 0, 0], max: [2.04, 1, 1] } },
    { boneGroup: '__static__', box: { min: [0, 0, 0], max: [1, 1, 1] } },
  ];
  for (let i = 0; i < 7; i += 1) {
    const x = 0.1 * (i + 1);
    const y = 10 * (i + 1);
    relaxed.push({
      boneGroup: '__static__',
      box: { min: [x, y, 0], max: [x + 1, y + 1, 1] },
    });
  }
  relaxed.push({
    boneGroup: '__static__',
    box: { min: [1.5, 100, 0], max: [2.5, 101, 1] },
  });
  for (let k = relaxed.length; k < 4096; k += 1) {
    const off = 200 + k * 5;
    relaxed.push({
      boneGroup: '__static__',
      box: { min: [off, off, 0], max: [off + 1, off + 1, 1] },
    });
  }
  const mergedRelaxed = runGreedyMergePass(relaxed, [], 0.05, 2.2, 8, () => false, unionTwo);
  assert.equal(
    mergedRelaxed.length,
    4094,
    `Expected relaxed-pass chain merge to yield 4,094 colliders, got ${mergedRelaxed.length}`,
  );
  assert.deepEqual(mergedRelaxed[0]!.box, {
    min: [0, 0, 0],
    max: [3.07, 1, 1],
  });
}

// Regression (#426): equal-waste corner ties preserve deterministic Y-gap merge priority
{
  const corner: GreedyCluster[] = [
    {
      boneGroup: '__static__',
      box: { min: [0, 0.515, 0], max: [1, 1.015, 0.5] },
    },
    { boneGroup: '__static__', box: { min: [0, 0, 0], max: [1, 0.5, 0.5] } },
    {
      boneGroup: '__static__',
      box: { min: [0, 0, 0.515], max: [1, 0.5, 1.015] },
    },
  ];
  const mergedCorner = runGreedyMergePass(corner, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.deepEqual(
    mergedCorner.map((c) => c.box),
    [
      { min: [0, 0, 0], max: [1, 1.015, 0.5] },
      { min: [0, 0, 0.515], max: [1, 0.5, 1.015] },
    ],
    'Equal-waste corner must bridge Y gap before Z gap',
  );
}

// Regression (#426): finite far-away box with small cell count must route to fallback without hanging
{
  const farMin = 1e17;
  const farMax = 1e17 + 16;
  const farBoxes: GreedyCluster[] = [
    { boneGroup: '__static__', box: { min: [0, 0, 0], max: [1, 1, 1] } },
    { boneGroup: '__static__', box: { min: [0.5, 0, 0], max: [1.5, 1, 1] } },
    { boneGroup: '__static__', box: { min: [10, 0, 0], max: [11, 1, 1] } },
    { boneGroup: '__static__', box: { min: [farMin, 0, 0], max: [farMax, 1, 1] } },
    { boneGroup: '__static__', box: { min: [farMin, 0, 0], max: [farMax, 1, 1] } },
  ];
  const mergedFarA = runGreedyMergePass(farBoxes, [], 0.02, 1.35, 1, () => false, unionTwo);
  const mergedFarB = runGreedyMergePass(farBoxes, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.equal(
    mergedFarA.length,
    3,
    `Expected 3 merged far-away clusters, got ${mergedFarA.length}`,
  );
  assert.deepEqual(mergedFarA[2]!.box, { min: [farMin, 0, 0], max: [farMax, 1, 1] });
  assert.deepEqual(mergedFarB, mergedFarA, 'Far-away box fallback merge must be deterministic');
}

// Regression (#426): crowded bucket stays sorted after survivor moves/reindexes so neighbors are found
{
  const crowded: GreedyCluster[] = [
    { boneGroup: '__static__', box: { min: [1.6, 0, 0], max: [1.7, 0.1, 0.1] } },
    { boneGroup: '__static__', box: { min: [0.15, 0, 0], max: [1.61, 0.1, 0.1] } },
    { boneGroup: '__static__', box: { min: [-1.26, 0, 0], max: [0.14, 0.05, 0.1] } },
    { boneGroup: '__static__', box: { min: [-1.26, 0.05, 0], max: [0.14, 0.1, 0.1] } },
  ];
  for (let i = 0; i < 40; i += 1) {
    const x = 0.2 + i * 0.03;
    crowded.push({
      boneGroup: '__static__',
      box: { min: [x, 0.5, 0], max: [x + 0.01, 0.6, 0.1] },
    });
  }
  for (let k = crowded.length; k < 4096; k += 1) {
    const off = 200 + k * 5;
    crowded.push({
      boneGroup: '__static__',
      box: { min: [off, off, 0], max: [off + 1, off + 1, 1] },
    });
  }
  const mergedCrowded = runGreedyMergePass(crowded, [], 0.02, 1.2, 1, () => false, unionTwo);
  assert.equal(
    mergedCrowded.length,
    4093,
    `Expected crowded reindexed survivor to merge with compatible neighbor, got ${mergedCrowded.length}`,
  );
  assert.deepEqual(mergedCrowded[0]!.box, {
    min: [-1.26, 0, 0],
    max: [1.7, 0.1, 0.1],
  });
}

// Regression (#426): reversed Y-lanes & adversarial long-box fallback merges stay subquadratic
{
  const revLanes: GreedyCluster[] = Array.from({ length: 4096 }, (_, k) => {
    const [x, y] = [k & 1 ? 0 : 1.01, (k >> 1) * 3];
    return { boneGroup: '__static__', box: { min: [x, y, 0], max: [x + 1, y + 1, 1] } };
  });
  const mergedRev = runGreedyMergePass(revLanes, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.equal(mergedRev.length, 2048);
  assert.deepEqual(mergedRev[0]!.box, { min: [0, 0, 0], max: [2.01, 1, 1] });
  assert.deepEqual(mergedRev[2047]!.box, { min: [0, 2047 * 3, 0], max: [2.01, 2047 * 3 + 1, 1] });

  const mkBox = (x: number, w: number): BoxBounds => ({ min: [x, 0, 0], max: [x + w, 1, 1] });
  const makeAdversarial = (units: number, pairs: number): BoxBounds[] => [
    ...Array.from({ length: pairs * 2 }, (_, k) => mkBox((k >> 1) * 500 + (k & 1 ? 0 : 0.05), 240)),
    ...Array.from({ length: units }, (_, i) => mkBox((pairs + 1) * 500 + i * 5, 1)),
  ];
  const measureFallback = (units: number, pairs: number): number => {
    const boxes = makeAdversarial(units, pairs);
    const ids = boxes.map((_, i) => i);
    const grid = buildGroupGrid(boxes, ids, 0.02, boxes.length);
    const alive = new Uint8Array(boxes.length).fill(1);
    const seen = new Int32Array(boxes.length);
    let reads = 0;
    const proxy = new Proxy(boxes, {
      get: (t, p, r) => {
        if (typeof p === 'string' && p !== 'length' && !Number.isNaN(Number(p))) reads += 1;
        return Reflect.get(t, p, r);
      },
    });
    for (let i = 0; i < pairs; i += 1) {
      const [a, b] = [i * 2, i * 2 + 1];
      const oldBox = boxes[a]!;
      boxes[a] = unionTwo(oldBox, boxes[b]!);
      alive[b] = 0;
      reindexCluster(grid, proxy, a, oldBox, boxes[a]!);
      let hits = 0;
      forEachClusterNeighbor(grid, proxy, alive, seen, i + 1, a, 0.02, 8, () => (hits += 1));
      assert.ok(hits > 0 && hits <= 8);
    }
    return reads;
  };
  const [s, l] = [measureFallback(256, 64), measureFallback(1024, 256)];
  assert.ok(l <= s * 6.5 && l <= 256 * 200, `Expected subquadratic fallback: s=${s}, l=${l}`);
  const adv = makeAdversarial(1024, 128).map((box) => ({ boneGroup: '__static__', box }));
  const advOut = runGreedyMergePass(adv, [], 0.02, 1.35, 1, () => false, unionTwo);
  assert.equal(advOut.length, 1024 + 128);
}

console.log('collider optimization regression tests ok');
