import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  distSegmentToPlacementBox,
  distToPlacementBox,
  placementsOverlap,
  type PlacementBox,
} from '../../src/compiler/world/footprint';
import { forestCrownIntersectsSettlement } from '../../src/compiler/world/landUse';
import {
  TREE_SCALE_TIERS,
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type StreetOrCourtyardSpeciesId,
} from '../../src/compiler/world/treeCatalog';
import {
  WORLD_PROP_CATALOG,
  isWorldPropAsset,
  propSpecOf,
} from '../../src/compiler/world/village/propCatalog';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import {
  VILLAGE_TREE_DENSITY,
  villageTreeSpaceOf,
} from '../../src/compiler/world/village/villageTrees';
import { planTreeStamp } from '../../src/export/targets/gltf/world/worldTreePlan';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileShowcaseWorld } from '../support/showworld';
import { TOWN_SRC } from '../support/towns';
import {
  assertSettlementTreeTiers,
  assertShowcaseVillageTrees,
  densityGateOf,
  villageTrees,
} from '../support/villagetrees';
import { VILLAGE_TREE_IMPORTS, compileTestWorld } from '../support/world';

/*
 * #345: village dressing plants catalog species through the one world tree resolver. A tree a
 * settlement plants without its species import is a `world.import` error at that settlement,
 * never a silent drop; planted trees stamp in chunks that stay inside the GLB byte budget.
 */

// 1. Fail closed: the town without its village species imports, then with only one of them.
const BARE_TOWN = TOWN_SRC.replace(`${VILLAGE_TREE_IMPORTS}\n`, '');
assert.notEqual(BARE_TOWN, TOWN_SRC, 'the town fixture imports the village species');
const expectVillageImportFailure = (label: string, source: string): void => {
  const settlementLine = source.split('\n').findIndex((l) => l.includes('settlement aldwick')) + 1;
  assert.throws(
    () => compileTestWorld(parseWorldSource(source, 'medieval_town.ashfox')),
    (err: unknown) => {
      assert.ok(err instanceof WorldInputError, `${label}: WorldInputError`);
      assert.equal(err.detail.code, 'world.import', `${label}: code`);
      assert.match(err.message, /village aldwick asset [a-z_]+ to resolve through an imported/);
      assert.match(err.message, /add import "\.\.\/structures\/trees\/[a-z_]+\.ashfox" as/);
      assert.match(err.message, /[a-z_]+ not imported/);
      assert.equal(err.diagnostics[0]?.location?.line, settlementLine, `${label}: settlement span`);
      return true;
    },
    label,
  );
};
expectVillageImportFailure('no village species', BARE_TOWN);
const forestOnly = BARE_TOWN.replace(
  'world medieval_town {\n',
  'world medieval_town {\n  import "../structures/trees/english_oak.ashfox" as english_oak;\n',
);
expectVillageImportFailure('forest species only', forestOnly);

// 2. With the imports, every planted tree is an imported catalog species that really stamps.
const town = compileTestWorld(parseWorldSource(TOWN_SRC, 'medieval_town.ashfox'));
// Crown-vs-lane and crown-vs-plaza tests deliberately extend those footprints
// beyond the settlement's central radius so a center-only check cannot pass.
const probe = town.settlements[0]!;
const remoteFootprint = {
  ...probe,
  at: [0, 0] as const,
  radius: 1,
  safeZone: 1,
  placements: [],
  village: {
    ...probe.village!,
    plazaCenter: [30.5, -20.5] as const,
    plazaRadius: 3,
    exclusionMasks: [],
    lanes: [
      {
        ...probe.village!.lanes[0]!,
        width: 4,
        points: [
          [30, 0, 0],
          [40, 0, 0],
        ] as const,
      },
    ],
  },
};
assert.equal(forestCrownIntersectsSettlement('english_oak', 35.5, 10, [remoteFootprint]), true);
assert.equal(forestCrownIntersectsSettlement('english_oak', 35.5, 11, [remoteFootprint]), false);
assert.equal(forestCrownIntersectsSettlement('english_oak', 41.5, -20.5, [remoteFootprint]), true);
assert.equal(forestCrownIntersectsSettlement('english_oak', 42.5, -20.5, [remoteFootprint]), false);
assert.equal(forestCrownIntersectsSettlement('orchard_tree', 35.5, 10, [remoteFootprint]), false);

const townTrees = villageTrees(town);
assertSettlementTreeTiers(town);
const forestIdExcluded: Extract<StreetOrCourtyardSpeciesId, 'english_oak'> extends never
  ? true
  : false = true;
assert.equal(forestIdExcluded, true);
assert.ok(townTrees.length > 0, 'the town plants trees');
for (const { s, p } of townTrees) {
  assert.ok(
    TREE_SPECIES_IDS.some((id) => id === p.asset),
    `${p.id} names a catalog species`,
  );
  const plan = planTreeStamp(town, p.asset, Math.floor(p.position[0]), Math.floor(p.position[2]));
  assert.ok(plan, `${s.name} ${p.id} (${p.asset}) stamps a catalog design`);
}
const plaza = townTrees.find(({ p }) => p.id === 'tree_plaza');
assert.ok(plaza, 'the green has its shade tree');
assert.ok(['orchard_tree', 'blossom_maple'].includes(plaza.p.asset));
for (const { p } of townTrees.filter(({ p }) => p.id.startsWith('orchard_'))) {
  assert.equal(p.asset, 'orchard_tree', `${p.id} is a fruit tree`);
}
for (const { p } of townTrees.filter(({ p }) => p.id.startsWith('tree_yard_'))) {
  assert.ok(['orchard_tree', 'blossom_maple'].includes(p.asset), `${p.id} is a yard species`);
}
for (const { p } of townTrees.filter(({ p }) => p.id.startsWith('tree_alley_'))) {
  assert.ok(['orchard_tree', 'blossom_maple'].includes(p.asset), `${p.id} is an alley species`);
}

// 2b. #506: density SSOT is frozen, deterministic across compiles, clears roofs/roads, and fails closed.
assert.ok(Object.isFrozen(VILLAGE_TREE_DENSITY), 'VILLAGE_TREE_DENSITY is frozen');
for (const regime of ['rural', 'medieval_town', 'castle_citadel', 'modern_urban'] as const) {
  assert.ok(Object.isFrozen(VILLAGE_TREE_DENSITY[regime]), `${regime} row is frozen`);
  for (const space of ['plaza', 'alley', 'yard'] as const) {
    const r = VILLAGE_TREE_DENSITY[regime][space];
    assert.ok(Object.isFrozen(r) && Object.isFrozen(r.canopyCoverage), `${regime}.${space} frozen`);
    assert.ok(r.minCount >= 0 && r.minCount <= r.maxCount, `${regime}.${space} count range`);
    assert.ok(
      r.canopyCoverage[0] >= 0 &&
        r.canopyCoverage[0] <= r.canopyCoverage[1] &&
        r.canopyCoverage[1] <= 1,
      `${regime}.${space} canopy range`,
    );
  }
}

const townSecond = compileTestWorld(parseWorldSource(TOWN_SRC, 'medieval_town.ashfox'));
assert.deepEqual(
  villageTrees(town).map(({ p }) => [p.id, p.asset, p.position]),
  villageTrees(townSecond).map(({ p }) => [p.id, p.asset, p.position]),
  'village tree placement is deterministic across two compiles',
);

assert.equal(densityGateOf(town).passed, true, 'medieval_town passes village_tree_density');
assert.ok(
  townTrees.some(({ p }) => villageTreeSpaceOf(p.id) === 'plaza'),
  'town plants plaza trees',
);
assert.ok(
  townTrees.some(({ p }) => villageTreeSpaceOf(p.id) === 'yard'),
  'town plants yard trees',
);

// Crown-vs-building roof-clearance edge check on every village tree in town.
for (const { s, p } of townTrees) {
  const space = villageTreeSpaceOf(p.id);
  if (!space) continue;
  const meta = TREE_SPECIES_META[p.asset as keyof typeof TREE_SPECIES_META];
  const minCrown = TREE_SCALE_TIERS[meta.tier].maxSpreadM * 0.5;
  for (const b of s.placements) {
    const d = distToPlacementBox(b, p.position[0], p.position[2]);
    assert.ok(
      d >= minCrown - 1e-6,
      `${p.id} clears ${b.alias} roof (${d.toFixed(2)} >= ${minCrown})`,
    );
  }
}

// Failure-path regression: density 0 (under-density) and max + 1 (over-density) fail closed.
const withSettlementProps = (
  product: WorldProduct,
  mutate: (
    props: NonNullable<WorldProduct['settlements'][number]['village']>['props'],
  ) => NonNullable<WorldProduct['settlements'][number]['village']>['props'],
): WorldProduct => ({
  ...product,
  settlements: product.settlements.map((s) =>
    s.village ? { ...s, village: { ...s.village, props: mutate(s.village.props) } } : s,
  ),
});

const barePlaza = withSettlementProps(town, (props) =>
  props.filter((p) => villageTreeSpaceOf(p.id) !== 'plaza'),
);
const bareGate = densityGateOf(barePlaza);
assert.equal(bareGate.passed, false, '0 plaza trees fails village_tree_density');
assert.ok(
  bareGate.targets.some((t) => t.endsWith(':plaza_count_low')),
  'reports plaza_count_low',
);

const overPlaza = withSettlementProps(town, (props) => [
  ...props,
  ...Array.from({ length: VILLAGE_TREE_DENSITY.medieval_town.plaza.maxCount + 1 }, (_, i) => ({
    id: `tree_plaza_extra_${i}`,
    kind: 'tree',
    asset: 'blossom_maple',
    position: [0.5 + i * 5, 0, 0.5] as const,
    facingDeg: 0,
    scale: 1,
  })),
]);
const overGate = densityGateOf(overPlaza);
assert.equal(overGate.passed, false, 'exceeding maxCount fails village_tree_density');
assert.ok(
  overGate.targets.some((t) => t.endsWith(':plaza_count_high')),
  'reports plaza_count_high',
);

// 3. The micro-voxel street tree prop is gone; boulevards plant real `urban_street_tree`s.
assert.equal(isWorldPropAsset('street_tree_grate'), false);
assert.ok(!Object.keys(WORLD_PROP_CATALOG).some((k) => /(^|_)tree(_|$)/.test(k)), 'no prop tree');
const metro = compileShowcaseWorld('metro_crossing');
const cbd = compileShowcaseWorld('cbd_towers');
const street = TREE_SCALE_TIERS.street;

const auditStreetCrowns = (product: WorldProduct): void => {
  assertSettlementTreeTiers(product);
  const trees = villageTrees(product).filter(({ p }) => p.asset === 'urban_street_tree');
  assert.ok(trees.length > 0, `${product.id} plants street trees`);
  const crowns: PlacementBox[] = trees.map(({ p }) => ({
    position: p.position,
    facingDeg: 0,
    footprint: [street.maxSpreadM, street.maxSpreadM],
  }));
  const props = product.settlements.flatMap((s) => s.village?.props ?? []);
  const lamps: PlacementBox[] = props
    .filter((p) => p.asset === 'modern_streetlight')
    .map((p) => {
      const [w, d] = propSpecOf('modern_streetlight').half;
      return { position: p.position, facingDeg: p.facingDeg, footprint: [w * 2, d * 2] };
    });
  const lanes = [
    ...product.roads.filter((r) => r.routeKind !== 'ferry'),
    ...product.settlements.flatMap((s) =>
      (s.village?.lanes ?? []).filter((l) => l.targetAlias === undefined),
    ),
  ];
  const buildings = product.settlements.flatMap((s) => s.placements);
  for (const [i, { p }] of trees.entries()) {
    const crown = crowns[i]!;
    const [x, , z] = p.position;
    assert.ok(
      buildings.every((b) => !placementsOverlap(crown, b)),
      `${p.id} clears facades`,
    );
    assert.ok(
      crowns.every((other, j) => i === j || !placementsOverlap(crown, other)),
      `${p.id} clears neighbouring crowns`,
    );
    assert.ok(
      lamps.every((lamp) => !placementsOverlap(crown, lamp)),
      `${p.id} clears lamp heads`,
    );
    for (const lane of lanes) {
      for (let k = 1; k < lane.points.length; k += 1) {
        const [a, b] = [lane.points[k - 1]!, lane.points[k]!];
        assert.ok(
          distSegmentToPlacementBox(crown, [a[0], a[2]], [b[0], b[2]]) >= lane.width / 2,
          `${p.id} clears carriageway`,
        );
      }
    }
    const plan = planTreeStamp(product, p.asset, Math.floor(x), Math.floor(z))!;
    assert.equal(plan.yEmbed, 0);
    assert.ok(
      plan.variant.heightM >= street.minHeightM && plan.variant.heightM <= street.maxHeightM,
    );
    const { cells, palette } = plan.variant;
    for (let j = 0; j < cells.length; j += 4) {
      if (palette[cells[j + 3]!]!.includes('leaves'))
        assert.ok(cells[j + 1]! >= street.minClearanceM);
    }
    const hf = product.heightfield;
    const [gx, gz] = [x, z].map((v) => Math.round((v + hf.size / 2) / hf.cellSize));
    assert.equal(
      hf.roadSurface[gz! * hf.gridSize + gx!],
      URBAN_ROAD_SURFACE_CODES.treeGrate,
      `${p.id} stands in a grate pit`,
    );
  }
};

auditStreetCrowns(metro);
auditStreetCrowns(cbd);
assert.ok(
  villageTrees(metro).some(({ p }) => p.id.startsWith('arterial_')),
  'metro boulevards plant trees',
);

// 4. Chunk GLB budget with the village and street trees stamped; villagetrees2 covers the
// remaining showcase worlds.
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  assertShowcaseVillageTrees(metro);
  // Modern urban yard=0 boundary: adding a yard tree to metro_crossing fails closed.
  const metroBadYard = withSettlementProps(metro, (props) => [
    ...props,
    {
      id: 'tree_yard_illegal_1',
      kind: 'tree',
      asset: 'urban_street_tree',
      position: [10.5, 8, 10.5] as const,
      facingDeg: 0,
      scale: 1,
    },
  ]);
  const metroBadGate = densityGateOf(metroBadYard);
  assert.equal(metroBadGate.passed, false, 'modern_urban yard tree fails village_tree_density');
  assert.ok(metroBadGate.targets.includes('central_crossing:yard_count_high'));
  console.log('villagetrees: village dressing plants imported catalog species, fail closed');
};
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
