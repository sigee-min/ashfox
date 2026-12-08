import assert from 'node:assert/strict';
import {
  computeModelColliders,
  type ModelCollider,
  type SceneNode,
  type StructureGrid,
} from '../../src';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import { runGreedyMergePass, type GreedyCluster } from '../../src/model/colliderHeap';
import type { SceneGraph } from '../../src/model/scene';
import { compileShowcaseCoreCached } from '../support/showcasecache';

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
    voxels,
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
const compiled = compileShowcaseCoreCached();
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
  const faces = { north: face, south: face, east: face, west: face, up: face, down: face };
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

console.log('collider optimization regression tests ok');
