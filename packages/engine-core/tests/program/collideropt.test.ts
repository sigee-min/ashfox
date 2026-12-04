import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  computeModelColliders,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
  type ModelCollider,
  type StructureGrid,
} from '../../src';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import { runGreedyMergePass, type GreedyCluster } from '../../src/model/colliderHeap';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const loadStdLibs = (
  dir = path.join(REPO_ROOT, 'library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const walkAshfox = (dir: string, base = ''): DirectoryFile[] => {
  const out: DirectoryFile[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'dist' || e.name === 'build' || e.name === '.ashfox') continue;
    // Per-game pack workspaces under showcase/packs are compiled separately.
    if (!base && e.name === 'packs') continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkAshfox(full, rel));
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      out.push({ path: rel, source: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
};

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
      furnishCount: 0,
      weatheringCount: 0,
      rawSetCount: 1,
    },
  };
  const meta = buildPlayableStructureMeta(grid, [], grid.states.map(describeBlockState));
  assert.equal(meta.colliders.length, 1, '3x3x3 solid cube should merge into 1 collider');
}

// 2. Showcase collider regressions: planes excluded, hollow cavities & walkways preserved.
const wsDir = path.join(REPO_ROOT, 'showcase');
const cfg = fs.readFileSync(path.join(wsDir, '.ashfoxworkspace'), 'utf8');
const compiled = compileDirectoryWorkspace(cfg, walkAshfox(wsDir), loadStdLibs());
assert.equal(compiled.ok, true);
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
    'decorative leaf_card planes must be excluded from colliders',
  );

  // Pickup truck retains hollow cabin (SeatMount clearance probes stay unblocked)
  const truck = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'pickup_truck',
  );
  assert.ok(truck && truck.kind === 'model');
  const truckCols = computeModelColliders(truck.model, truck.telemetry);
  assert.ok(truckCols.colliders.length > 1, 'pickup_truck must NOT collapse to 1 sealed AABB');
  const seatProbes: readonly [number, number, number][] = [
    [-0.25, 0.78, -0.25],
    [0.25, 0.78, -0.25],
  ];
  for (const pt of seatProbes) {
    assert.equal(
      truckCols.colliders.some((c) => pointInBoxCollider(pt, c)),
      false,
      `pickup_truck cabin probe ${pt.join(',')} must remain unsealed`,
    );
  }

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

// Many overlapping boxes merge via incremental heap without quadratic/cubic rescan stalls
{
  const clusters: GreedyCluster[] = Array.from({ length: 800 }, (_, i) => ({
    boneGroup: '__static__',
    box: { min: [i * 0.001, 0, 0], max: [i * 0.001 + 1, 1, 1] },
  }));
  const startMs = performance.now();
  const merged = runGreedyMergePass(
    clusters,
    [],
    0.02,
    1.35,
    1,
    () => false,
    (a, b) => ({
      min: [
        Math.min(a.min[0], b.min[0]),
        Math.min(a.min[1], b.min[1]),
        Math.min(a.min[2], b.min[2]),
      ],
      max: [
        Math.max(a.max[0], b.max[0]),
        Math.max(a.max[1], b.max[1]),
        Math.max(a.max[2], b.max[2]),
      ],
    }),
  );
  const elapsedMs = performance.now() - startMs;
  assert.ok(merged.length <= 2, `Expected <= 2 merged clusters, got ${merged.length}`);
  assert.ok(elapsedMs < 1000, `Expected 800-box merge < 1000ms, got ${elapsedMs.toFixed(1)}ms`);
}

console.log('collider optimization regression tests ok');
