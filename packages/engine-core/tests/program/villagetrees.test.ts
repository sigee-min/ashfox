import assert from 'node:assert/strict';
import { MAX_CHUNK_GLB_BYTES } from '../../src/audit/world/chunkPerf';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { TREE_SPECIES_IDS, TREE_SPECIES_META } from '../../src/compiler/world/treeCatalog';
import { WORLD_PROP_CATALOG, isWorldPropAsset } from '../../src/compiler/world/village/propCatalog';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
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
for (const { p } of townTrees.filter(({ p }) => /^tree_(?!plaza)/.test(p.id))) {
  assert.ok(['orchard_tree', 'silver_birch'].includes(p.asset), `${p.id} is a yard species`);
}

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
    const { size, chunkSize } = product.heightfield;
    const chunks = new Set(
      villageTrees(product).map(({ p }) =>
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
