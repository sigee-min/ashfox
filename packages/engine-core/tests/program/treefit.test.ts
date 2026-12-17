import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, parseWorldSource } from '../../src';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { leafBindings } from '../../src/compiler/surface/surfaceLookup';
import type { WorldScatterInstance } from '../../src/compiler/world/contract';
import { PlacementResolver } from '../../src/compiler/world/placement';
import { reserveScatter } from '../../src/compiler/world/placementFacts';
import { planTreeStamp } from '../../src/compiler/world/treeStamp';
import { compileWorldTreeVariant } from '../../src/compiler/world/treeVariant';
import { testStructureCatalog, testSurfaces } from '../support/look';
import { compileTestWorld } from '../support/world';

const file = 'fork.ashfox';
const source = `ashfox 1
structure fork {
  traits { tags = [tree]; } size = (11b, 9b, 11b); origin_y = -1;
  palette { wood = willow_log; foliage = birch_leaves; }
  limb { from = (5b, -1b, 5b); to = (5b, 5b, 5b); radius = 0.34; end_radius = 0.2; block = wood; }
  limb { from = (5b, 0b, 5b); to = (3b, 0b, 5b); radius = 0.22; end_radius = 0.14; block = wood; }
  limb { from = (5b, 2.2b, 5b); to = (8b, 2.2b, 5b); radius = 0.2; end_radius = 0.12; block = wood; }
  canopy { at = (8b, 5b, 5b); radii = (1.1, 0.9, 1.1); density = 100; block = foliage; }
}`;
const { grid } = compileStructureUnits(
  testStructureCatalog,
  file,
  new Map([[file, parseStructureSource(source, file)]]),
  {},
  (_, s) => s,
);
const tree = compileWorldTreeVariant('fork', grid, leafBindings(testSurfaces));
assert.ok(tree.hierarchy, 'fork tree compiles a TreeHierarchy');
assert.ok(tree.rootFootprint.length >= 4, 'root footprint captures trunk + root reach');
assert.ok(tree.canopyClearanceM !== null && tree.canopyClearanceM >= 3.5);
assert.ok(tree.bounds && tree.bounds[0] <= -2 && tree.bounds[3] >= 4);

const base = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world fit {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
}`,
    'fit.ashfox',
  ),
);
const heightfield = {
  ...base.heightfield,
  heights: base.heightfield.heights.slice().fill(5),
  waterLevel: base.heightfield.waterLevel.slice().fill(-20),
};
const candidate: WorldScatterInstance = {
  scatterName: 'fork',
  asset: 'english_oak',
  position: [0.5, 5, 0.5],
  scale: 1,
  rotationY: 0,
  biome: 'temperate_grass',
};

// Keep the post fixed and find a near-zero yaw plan (|yaw| < 0.08 rad) plus a rotated one (> 1.2 rad).
// Under near-zero yaw, a 2 m post fits cleanly under the 2.2 m bough while a 3 m post hits it,
// and a 4 m post fits under the crown at x = 4 while a 5.5 m post hits it.
let alignedSeed: number | null = null;
let rotatedSeed: number | null = null;
for (let seed = 0; seed < 4096 && (alignedSeed === null || rotatedSeed === null); seed++) {
  const world = {
    ...base,
    heightfield,
    trees: { english_oak: [tree] },
    source: { ...base.source, terrain: { ...base.source.terrain, seed } },
  };
  const plan = planTreeStamp(world, candidate.asset, 0, 0)!;
  if (plan.mirrorX || plan.yEmbed || Math.abs(plan.scale - 1) > 0.05) continue;
  if (alignedSeed === null && (plan.yawRad < 0.06 || plan.yawRad > Math.PI * 2 - 0.06))
    alignedSeed = seed;
  if (rotatedSeed === null && Math.abs(plan.yawRad - Math.PI * 0.5) < 0.08) rotatedSeed = seed;
}
assert.ok(
  alignedSeed !== null && rotatedSeed !== null,
  'found aligned and rotated continuous plans',
);
for (const [seed, isAligned] of [
  [alignedSeed, true],
  [rotatedSeed, false],
] as const) {
  const world = {
    ...base,
    heightfield,
    trees: { english_oak: [tree] },
    source: { ...base.source, terrain: { ...base.source.terrain, seed } },
  };
  for (const [x, solidM, blocked] of [
    [-2, 1, isAligned],
    [3, 2, false],
    [3, 3, isAligned],
    [4, 4, false],
    [4, 5.5, isAligned],
  ] as const) {
    const fixtures = {
      ...base.fixtures,
      post: { kind: 'post', half: [0.5, 0.5] as const, solidM },
    };
    const post: WorldScatterInstance = {
      ...candidate,
      asset: 'post',
      scatterName: 'obstacle',
      position: [x + 0.5, 5, 0.5],
    };
    const resolver = new PlacementResolver(heightfield, world);
    assert.equal(reserveScatter(resolver, fixtures, post), null);
    const error = reserveScatter(resolver, fixtures, candidate);
    if (blocked) assert.match(error!, /occupied by obstacle/);
    else assert.equal(error, null);
    const audit = evaluateWorldAudit({ ...world, fixtures, scatters: [post, candidate] });
    const gate = audit.hardGates.find((g) => g.id === 'block_placement')!;
    assert.equal(gate.passed, !blocked, gate.message);
    assert.deepEqual(gate.targets, error ? [error] : []);
  }
}
