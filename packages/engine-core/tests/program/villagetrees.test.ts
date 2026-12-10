import assert from 'node:assert/strict';
import { MAX_CHUNK_GLB_BYTES } from '../../src/audit/world/chunkPerf';
import { collectCivilAuditGates } from '../../src/audit/world/civilAudit';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import { TREE_SPECIES_IDS, TREE_SPECIES_META } from '../../src/compiler/world/treeCatalog';
import { WORLD_PROP_CATALOG, isWorldPropAsset } from '../../src/compiler/world/village/propCatalog';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import {
  VILLAGE_TREE_DENSITY,
  villageTreeSpaceOf,
} from '../../src/compiler/world/village/villageTrees';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { planTreeStamp } from '../../src/export/targets/gltf/world/worldTreePlan';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileShowcaseWorld } from '../support/showworld';
import { TOWN_SRC } from '../support/towns';
import { VILLAGE_TREE_IMPORTS, compileTestWorld } from '../support/world';

/*
 * #345: village dressing plants catalog species through the one world tree resolver. A tree a
 * settlement plants without its species import is a `world.import` error at that settlement,
 * never a silent drop; planted trees stamp in chunks that stay inside the GLB byte budget.
 */

const villageTrees = (product: WorldProduct) =>
  product.settlements.flatMap((s) =>
    (s.village?.props ?? []).filter((p) => p.kind === 'tree').map((p) => ({ s, p })),
  );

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
const orchardOnly = BARE_TOWN.replace(
  'world medieval_town {\n',
  'world medieval_town {\n  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;\n',
);
expectVillageImportFailure('orchard species only', orchardOnly);

// 2. With the imports, every planted tree is an imported catalog species that really stamps.
const town = compileTestWorld(parseWorldSource(TOWN_SRC, 'medieval_town.ashfox'));
const townTrees = villageTrees(town);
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
assert.ok(['english_oak', 'blossom_maple', 'silver_birch'].includes(plaza.p.asset));
for (const { p } of townTrees.filter(({ p }) => p.id.startsWith('orchard_'))) {
  assert.equal(p.asset, 'orchard_tree', `${p.id} is a fruit tree`);
}
for (const { p } of townTrees.filter(({ p }) => p.id.startsWith('tree_yard_'))) {
  assert.ok(['orchard_tree', 'silver_birch'].includes(p.asset), `${p.id} is a yard species`);
}
for (const { p } of townTrees.filter(({ p }) => p.id.startsWith('tree_alley_'))) {
  assert.ok(['silver_birch', 'orchard_tree'].includes(p.asset), `${p.id} is an alley species`);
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

const densityGateOf = (product: WorldProduct) =>
  collectCivilAuditGates(product).find((g) => g.id === 'village_tree_density')!;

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
  const minCrown =
    p.id === 'tree_plaza' ? Math.min(4.5, meta.minSpreadM * 0.5) : meta.minSpreadM * 0.5;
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
    asset: 'silver_birch',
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
const props = metro.settlements.flatMap((s) => s.village?.props ?? []);
const lamps = props.filter((p) => p.asset === 'modern_streetlight');
const streetTrees = villageTrees(metro).filter(({ p }) => p.id.startsWith('arterial_'));
assert.ok(streetTrees.length > 0, 'metro_crossing boulevards plant street trees');
const urban = TREE_SPECIES_META.urban_street_tree;
const hf = metro.heightfield;
for (const { p } of streetTrees) {
  assert.equal(p.asset, 'urban_street_tree', `${p.id} is an urban street tree`);
  const [x, , z] = p.position;
  for (const lamp of lamps) {
    const d = Math.hypot(lamp.position[0] - x, lamp.position[2] - z);
    assert.ok(d >= 2.5, `${p.id} crown stays ${d.toFixed(2)} m clear of ${lamp.id}`);
  }
  const plan = planTreeStamp(metro, p.asset, Math.floor(x), Math.floor(z))!;
  const { cells, palette } = plan.variant;
  let lowestLeaf = Infinity;
  for (let i = 0; i < cells.length; i += 4) {
    if (palette[cells[i + 3]!]!.includes('leaves'))
      lowestLeaf = Math.min(lowestLeaf, cells[i + 1]!);
  }
  assert.ok(
    lowestLeaf + plan.yEmbed >= Math.floor(urban.minClearanceM),
    `${p.id} crown clears the sidewalk (${lowestLeaf} m)`,
  );
  const [gx, gz] = [x, z].map((v) => Math.round((v + hf.size / 2) / hf.cellSize));
  const surface = hf.roadSurface[gz! * hf.gridSize + gx!];
  assert.equal(surface, URBAN_ROAD_SURFACE_CODES.treeGrate, `${p.id} stands in a grate pit`);
}

// 4. Chunk GLB budget with the village and street trees stamped, in every showcase world.
const glbJson = (bytes: Uint8Array): { materials?: { name?: string }[] } => {
  const buf = Buffer.from(bytes);
  return JSON.parse(buf.toString('utf8', 20, 20 + buf.readUInt32LE(12)));
};
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  const worlds = ['aethelgard_openworld', 'frostspire_basin', 'thornhold_basin'] as const;
  for (const product of [metro, ...worlds.map((id) => compileShowcaseWorld(id))]) {
    const gate = densityGateOf(product);
    assert.equal(gate.passed, true, `${product.id} passes village_tree_density: ${gate.message}`);
    const trees = villageTrees(product);
    assert.ok(
      trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'plaza'),
      `${product.id} plants plaza trees`,
    );
    assert.ok(
      trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'alley'),
      `${product.id} plants alley trees`,
    );
    if (product.id !== 'metro_crossing') {
      assert.ok(
        trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'yard'),
        `${product.id} plants yard trees`,
      );
    }
    const { size, chunkSize } = product.heightfield;
    const chunks = new Set(
      trees.map(({ p }) =>
        [p.position[0], p.position[2]].map((v) => Math.floor((v + size / 2) / chunkSize)).join(':'),
      ),
    );
    assert.ok(chunks.size > 0, `${product.id} plants village trees`);
    for (const key of chunks) {
      const [cx, cz] = key.split(':').map(Number) as [number, number];
      const chunk = buildWorldChunkArtifact(product, cx, cz);
      const label = `${product.id} ${chunk.glbPath}`;
      assert.ok(chunk.glbBytes.length <= MAX_CHUNK_GLB_BYTES, `${label}: ${chunk.glbBytes.length}`);
      const materials = glbJson(chunk.glbBytes).materials ?? [];
      assert.ok(
        materials.some((m) => m.name === 'world_leaf_block'),
        `${label} stamps leaves`,
      );
    }
  }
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
