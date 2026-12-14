import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import {
  forestCrownIntersectsSettlement,
  hitsSettlementFootprint,
} from '../../src/compiler/world/landUse';
import {
  TREE_SCALE_TIERS,
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type StreetOrCourtyardSpeciesId,
} from '../../src/compiler/world/treeCatalog';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { isWorldPropAsset } from '../../src/compiler/world/village/propCatalog';
import { STANDARD_FIXTURES } from '../../src/compiler/world/village/propCatalog';
import { streetTreeSiteViolation } from '../../src/compiler/world/village/streetTreeSite';
import {
  VILLAGE_TREE_DENSITY,
  villageTreeSpaceOf,
} from '../../src/compiler/world/village/villageTrees';
import { getChunkBlockProps } from '../../src/export/targets/gltf/world/worldTreeIndex';

import { planTreeStamp } from '../../src/compiler/world/treeStamp';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { transitGrid } from '../support/district';
import { TOWN_SRC } from '../support/towns';
import {
  assertCustomFixtureClearance,
  assertCrownCorners,
  assertGeneratedStreetPoiClearance,
  assertSettlementTreeTiers,
  assertVillageTrees,
  auditStreetCrowns,
  chunkOriginFor,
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
  placements: [
    {
      settlement: probe.name,
      alias: 'outer_house',
      structure: 'thatch_cottage',
      position: [0, 0, -40] as const,
      facingDeg: 0 as const,
      footprint: [4, 4] as const,
      padElevation: 0,
      maxClearanceDelta: 0,
      doorThreshold: [0, -45.5] as const,
    },
  ],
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
          [30, 0, 0.5],
          [40, 0, 0.5],
        ] as const,
      },
    ],
  },
};
// Widened lane (width/2 + 0.5 = 2.5m from z = 0.5 -> z = 3.0; + 8.5m oak crown = 11.5m).
assert.equal(forestCrownIntersectsSettlement('english_oak', 35.5, 11, [remoteFootprint]), true);
assert.equal(forestCrownIntersectsSettlement('english_oak', 35.5, 12, [remoteFootprint]), false);
// Classified plaza (plazaRadius + 1.4 = 4.4m; + 8.5m oak crown = 12.9m from x = 30.5).
assert.equal(forestCrownIntersectsSettlement('english_oak', 42.5, -20.5, [remoteFootprint]), true);
assert.equal(forestCrownIntersectsSettlement('english_oak', 43.5, -20.5, [remoteFootprint]), false);
// Building yard (+4.5m -> x = 6.5; + 8.5m crown = 15.0m) and door approach (+1.6m from z = -45.5).
assert.equal(forestCrownIntersectsSettlement('english_oak', 14.5, -40.5, [remoteFootprint]), true);
assert.equal(forestCrownIntersectsSettlement('english_oak', 15.5, -40.5, [remoteFootprint]), false);
assert.equal(forestCrownIntersectsSettlement('english_oak', 0.5, -55.5, [remoteFootprint]), true);
assert.equal(forestCrownIntersectsSettlement('english_oak', 0.5, -56.5, [remoteFootprint]), false);
assert.equal(forestCrownIntersectsSettlement('orchard_tree', 35.5, 11, [remoteFootprint]), false);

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
assert.ok(!Object.keys(STANDARD_FIXTURES).some((k) => /(^|_)tree(_|$)/.test(k)), 'no prop tree');
const metro = transitGrid();
const cbd = transitGrid(48);
const street = TREE_SCALE_TIERS.street;

auditStreetCrowns(metro);
auditStreetCrowns(cbd);
assert.ok(
  villageTrees(metro).some(({ p }) => p.id.startsWith('arterial_')),
  'metro boulevards plant trees',
);

// 3b. Authored street-tree POIs and scatters share the same crown, lamp, lane, facade and pit contract.
const URBAN_POI_BASE = `ashfox 1
world authored_street_trees {
  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 128u; chunk_size = 64u; seed = 19; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 16; climate = temperate; blend = 0; }
  settlement civic { at = (0, 0); radius = 34; safe_zone = 36; tier = town; plan = grid; palette = concrete_glass; dressing = medium; buildings { tavern as hall; } }
  scatter stray_street { asset = urban_street_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }
}`;
const urbanBase = compileTestWorld(parseWorldSource(URBAN_POI_BASE, 'urban_base.ashfox'));
auditStreetCrowns(urbanBase);
assert.ok(
  urbanBase.scatters.length > 0,
  'wild street-tree scatter still places outside settlements',
);
assert.equal(
  evaluateWorldAudit(urbanBase).hardGates.find((g) => g.id === 'scatter_avoidance')?.passed,
  true,
);
const civic = urbanBase.settlements[0]!;
const badLanePt = civic.village!.lanes.find((l) => !l.targetAlias)!.points[0]!;
const badFacade = civic.placements[0]!;
const compileStreet = (pois: string, base = URBAN_POI_BASE) =>
  compileTestWorld(
    parseWorldSource(
      base.replace('  scatter stray_street', `${pois}\n  scatter stray_street`),
      'street_poi.ashfox',
    ),
  );
const withPinnedFacade = URBAN_POI_BASE.replace(
  'buildings { tavern as hall; }',
  `buildings { tavern as hall { at = (${badFacade.position[0]}, ${badFacade.position[2]}); } }`,
);
const expectStreetPoiFail = (label: string, pois: string, match: RegExp, base = URBAN_POI_BASE) =>
  assert.throws(
    () => compileStreet(pois, base),
    (err: unknown) =>
      err instanceof WorldInputError &&
      err.detail.code === 'world.layout' &&
      match.test(err.message),
    label,
  );
expectStreetPoiFail(
  'carriageway',
  `  poi bad_tree { asset = urban_street_tree; at = (${Math.floor(badLanePt[0]) + 0.5}, ${Math.floor(badLanePt[2]) + 0.5}); }`,
  /poi bad_tree street tree crown and grate pit/,
);
expectStreetPoiFail(
  'facade',
  `  poi bad_tree { asset = urban_street_tree; at = (${badFacade.position[0] + badFacade.footprint[0] * 0.5 + 1.5}, ${badFacade.position[2] + 0.5}); }`,
  /poi bad_tree street tree crown and grate pit/,
  withPinnedFacade,
);
const streetEnvOf = (p: WorldProduct) => ({
  settlements: p.settlements,
  roads: p.roads,
  terrain: p.heightfield,
});
let clearSite: readonly [number, number] | null = null;
for (let z = -32; z <= 32 && !clearSite; z += 1) {
  for (let x = -32; x <= 32 && !clearSite; x += 1) {
    const pt: readonly [number, number] = [x + 0.5, z + 0.5];
    if (
      hitsSettlementFootprint(pt[0], pt[1], street.maxSpreadM * 0.5, urbanBase.settlements) &&
      streetTreeSiteViolation(pt, streetEnvOf(urbanBase)) === null
    ) {
      clearSite = pt;
    }
  }
}
assert.ok(clearSite, 'urban fixture has a valid sidewalk/yard site for an authored street POI');
const withLampAtClear = withSettlementProps(urbanBase, (props) => [
  ...props,
  {
    id: 'probe_lamp',
    kind: 'lantern',
    asset: 'modern_streetlight',
    position: [clearSite[0] + 1.5, 16, clearSite[1]] as const,
    facingDeg: 0,
    scale: 1,
  },
]);
assert.equal(streetTreeSiteViolation(clearSite, streetEnvOf(withLampAtClear)), 'lamp head');
const withValidPoi = compileStreet(
  `  poi plaza_linden { asset = urban_street_tree; at = (${clearSite[0]}, ${clearSite[1]}); }`,
);
assert.equal(withValidPoi.pois.find((p) => p.name === 'plaza_linden')?.asset, 'urban_street_tree');
auditStreetCrowns(withValidPoi);
expectStreetPoiFail(
  'overlapping street POIs',
  `  poi a { asset = urban_street_tree; at = (${clearSite[0]}, ${clearSite[1]}); }\n  poi b { asset = urban_street_tree; at = (${clearSite[0] + 2}, ${clearSite[1]}); }`,
  /neighbouring tree crown/,
);
const URBAN_MIXED_BASE = URBAN_POI_BASE.replace(
  '  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;',
  '  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;\n  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;',
);
expectStreetPoiFail(
  'mixed-species orchard then street POI',
  `  poi a { asset = orchard_tree; at = (${clearSite[0]}, ${clearSite[1]}); }\n  poi b { asset = urban_street_tree; at = (${clearSite[0]}, ${clearSite[1]}); }`,
  /neighbouring tree crown/,
  URBAN_MIXED_BASE,
);
expectStreetPoiFail(
  'mixed-species street then orchard POI (reversed order)',
  `  poi a { asset = urban_street_tree; at = (${clearSite[0]}, ${clearSite[1]}); }\n  poi b { asset = orchard_tree; at = (${clearSite[0]}, ${clearSite[1]}); }`,
  /neighbouring tree crown/,
  URBAN_MIXED_BASE,
);
expectStreetPoiFail(
  'authored lamp then street POI',
  `  poi lamp { asset = modern_streetlight; at = (${clearSite[0] + 1}, ${clearSite[1] + 0.5}); }\n  poi b { asset = urban_street_tree; at = (${clearSite[0]}, ${clearSite[1]}); }`,
  /lamp head/,
);
expectStreetPoiFail(
  'street POI then authored lamp (reversed order)',
  `  poi a { asset = urban_street_tree; at = (${clearSite[0]}, ${clearSite[1]}); }\n  poi lamp { asset = modern_streetlight; at = (${clearSite[0] + 1}, ${clearSite[1] + 0.5}); }`,
  /lamp head/,
);
assertCrownCorners(URBAN_POI_BASE, civic);
assertGeneratedStreetPoiClearance((poi) => compileStreet(poi, URBAN_MIXED_BASE));
const clearGroundY = sampleVoxelColumnElevation(
  urbanBase.heightfield.heights,
  urbanBase.heightfield.gridSize,
  urbanBase.heightfield.size,
  urbanBase.heightfield.chunkSize,
  clearSite[0],
  clearSite[1],
);
const withExplicitGroundY = compileStreet(
  `  poi plaza_linden_y { asset = urban_street_tree; at = (${clearSite[0]}, ${clearGroundY}, ${clearSite[1]}); }`,
);
auditStreetCrowns(withExplicitGroundY);
const [clearOx, clearOz] = chunkOriginFor(withExplicitGroundY, clearSite[0], clearSite[1]);
const stampedGroundPoi = getChunkBlockProps(withExplicitGroundY, clearOx, clearOz).find(
  (e) => e.asset === 'urban_street_tree' && e.x === clearSite[0] && e.z === clearSite[1],
);
assert.equal(stampedGroundPoi?.groundY, clearGroundY, 'explicit ground-Y street POI stamps on pit');
expectStreetPoiFail(
  'floating explicit-Y street POI above root reach',
  `  poi sky_linden { asset = urban_street_tree; at = (${clearSite[0]}, ${clearGroundY + 10}, ${clearSite[1]}); }`,
  /planting elevation/,
);
expectStreetPoiFail(
  'mismatched explicit-Y street POI (+1m)',
  `  poi high_linden { asset = urban_street_tree; at = (${clearSite[0]}, ${clearGroundY + 1}, ${clearSite[1]}); }`,
  /planting elevation/,
);
expectStreetPoiFail(
  'sunken explicit-Y street POI (-2m)',
  `  poi low_linden { asset = urban_street_tree; at = (${clearSite[0]}, ${clearGroundY - 2}, ${clearSite[1]}); }`,
  /planting elevation/,
);
const mixedScatterFwd = compileTestWorld(
  parseWorldSource(
    URBAN_MIXED_BASE.replace(
      '  scatter stray_street { asset = urban_street_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }',
      `  poi roadside_linden { asset = urban_street_tree; at = (48.5, 48.5); }\n  scatter stray_orchard { asset = orchard_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }\n  scatter stray_lamps { asset = modern_streetlight; biome = any; density = 0.25; min_spacing = 3; avoid = []; }\n  scatter stray_street { asset = urban_street_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }`,
    ),
    'mixed_scatter_fwd.ashfox',
  ),
);
auditStreetCrowns(mixedScatterFwd);
assert.equal(
  evaluateWorldAudit(mixedScatterFwd).hardGates.find((g) => g.id === 'scatter_avoidance')?.passed,
  true,
);
const mixedScatterRev = compileTestWorld(
  parseWorldSource(
    URBAN_MIXED_BASE.replace(
      '  scatter stray_street { asset = urban_street_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }',
      `  poi roadside_linden { asset = urban_street_tree; at = (48.5, 48.5); }\n  scatter stray_street { asset = urban_street_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }\n  scatter stray_orchard { asset = orchard_tree; biome = any; density = 0.45; min_spacing = 2; avoid = []; }\n  scatter stray_lamps { asset = modern_streetlight; biome = any; density = 0.25; min_spacing = 3; avoid = []; }`,
    ),
    'mixed_scatter_rev.ashfox',
  ),
);
auditStreetCrowns(mixedScatterRev);
assert.equal(
  evaluateWorldAudit(mixedScatterRev).hardGates.find((g) => g.id === 'scatter_avoidance')?.passed,
  true,
);
const orchardScatterSample = mixedScatterFwd.scatters.find((s) => s.asset === 'orchard_tree')!;
assert.ok(orchardScatterSample, 'fixture places orchard_tree scatter');
const badOrchardOnStreetPoi = evaluateWorldAudit({
  ...mixedScatterFwd,
  scatters: [{ ...orchardScatterSample, position: [48.5, 16, 48.5] as const }],
}).hardGates.find((g) => g.id === 'scatter_avoidance');
assert.equal(badOrchardOnStreetPoi?.passed, false);
assert.match(badOrchardOnStreetPoi!.message, /street crown clearance/);
const lampScatterSample = mixedScatterFwd.scatters.find((s) => s.asset === 'modern_streetlight')!;
assert.ok(lampScatterSample, 'fixture places modern_streetlight scatter');
const badLampOnStreetPoi = evaluateWorldAudit({
  ...mixedScatterFwd,
  scatters: [{ ...lampScatterSample, position: [50.0, 16, 48.5] as const }],
}).hardGates.find((g) => g.id === 'scatter_avoidance');
assert.equal(badLampOnStreetPoi?.passed, false);
assert.match(badLampOnStreetPoi!.message, /street crown clearance/);
const badStreetScatterGate = evaluateWorldAudit({
  ...urbanBase,
  scatters: [{ ...urbanBase.scatters[0]!, position: [clearSite[0], 16, clearSite[1]] as const }],
}).hardGates.find((g) => g.id === 'scatter_avoidance');
assert.equal(badStreetScatterGate?.passed, false);
assert.match(badStreetScatterGate!.message, /street crown intersects settlement/);

// 4. Chunk GLB budget with the village and street trees stamped; villagetrees2 covers the
// medieval districts.
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  assertCustomFixtureClearance(URBAN_POI_BASE);
  assertVillageTrees(metro);
  // Modern urban yard=0 boundary: adding a yard tree to transit fails closed.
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
  assert.ok(metroBadGate.targets.includes('station:yard_count_high'));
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
