import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { compileDirectoryWorkspace } from '../support/camera';
import { actorFiles, streetConfig, streetModels } from '../support/streetModels';
import { loadStdLibsCached } from '../support/stdlibs';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';

import { Vector3 } from 'three';
import { binWorldLights, selectNearbyLights } from '../../../library/sdk/three/adapters/v185';
import { auditStreetCrowns, chunkOriginFor } from '../support/villagetrees';
import { registerTest } from '../support/pending';
import { validateChunk, parseGlbJson, validator } from '../support/worldgltf';
import { getChunkBlockProps } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { compileModelToPropBundle } from '../../src/export/targets/gltf/world/worldModelProp';
import { indexPoiObstacles } from '../../src/compiler/world/village/streetTreeObstacles';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadSurface';
import { modelFrame } from '../../src/compiler/world/modelFrame';
import { gridCellIndex } from '../../src/compiler/world/village/contract';

const name = 'cbd_boulevard';
const source = readFileSync(resolve(__dirname, '../support/cbd_boulevard.ashfox'), 'utf8');
const compile = (library = loadStdLibsCached()) => {
  const vehicles = streetModels([]);
  const people = ['npc_commuter_casual', 'npc_commuter_coat', 'npc_commuter_suit'].map((name) => ({
    name,
    path: name + '.ashfox',
  }));
  const files = [
    { path: 'assets/worlds/' + name + '.ashfox', source },
    ...vehicles.files,
    ...actorFiles(people),
  ];
  const cfg = JSON.stringify(streetConfig(name, vehicles.cfg, people, []));
  const result = compileDirectoryWorkspace(cfg, files, library);
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
  const product = result.products.find((p) => p.kind === 'world')!;
  assert.equal(product.kind, 'world');
  return product.world;
};
const world = compile();
for (const [asset, part] of Object.entries({
  bus_shelter: 'ad_panel',
  cbd_streetlamp: 'lens_right',
  median_guardrail: 'post_right',
  median_planter: 'hedge',
  modern_bench: 'slat_mid',
  modern_bollard: 'strip',
  modern_streetlight: 'lens',
  ped_signal: 'visor',
  subway_exit: 'handrail',
  traffic_signal: 'lens_go',
})) {
  const model = world.models!.get(asset)!;
  assert.ok(
    Object.values(model.scene.nodes).some((n) => n.name === 'body/root/' + part),
    asset,
  );
}

const audit = evaluateWorldAudit(world);
assert.ok(audit.passed, JSON.stringify(audit.hardGates.filter((g) => !g.passed)));
// Both bare boulevards share the theme budget. Only scheduled records may join.
const custom = new Map(loadStdLibsCached());
const themePath = 'std/world/theme/settlements';
const schedule = 'corridor = [dawn, noon, golden_hour, night];';
custom.set(
  themePath,
  custom
    .get(themePath)!
    .replace('resident_budget = 64;', 'resident_budget = 25;')
    .replace(schedule, '')
    .replaceAll(schedule, 'corridor = [night];'),
);
const limited = compile(custom);
assert.deepEqual(limited.boulevards, world.boulevards);
const residents = limited.worldState.life!.residents;
assert.equal(residents.length, 25);
assert.equal(residents.filter((r) => r.settlement === world.boulevards[0]!.name).length, 20);
assert.ok(
  residents.every((r) => r.model !== 'npc_commuter_suit' && r.loops[0]!.stages.join() === 'night'),
);
assert.equal(world.worldState.life!.residents.length, 40);
for (const section of world.boulevards) {
  const routes = world.worldState.life!.vehicles!.filter((v) => v.settlement === section.name);
  assert.equal(new Set(routes.map((v) => v.points[0]![2])).size, section.laneCount);
}
assert.equal(world.boulevards.length, 2);
auditStreetCrowns(world);
const obstacles = indexPoiObstacles(world.pois, world.fixtures, world.growth);
const fixtures = new Map([
  ['signal', ['traffic_signal']],
  ['ped_signal', ['ped_signal']],
  ['lamp', ['modern_streetlight', 'cbd_streetlamp']],
  ['bus_stop', ['bus_shelter']],
  ['subway_exit', ['subway_exit']],
  ['bollard', ['modern_bollard']],
  ['bench', ['modern_bench']],
  ['guardrail', ['median_guardrail']],
  ['planter', ['median_planter']],
]);
const seen = new Set<string>();
let skipped = 0;
for (const section of world.boulevards) {
  const runs = new Map<number, string>();
  for (const pit of section.treePits) {
    const [x, , z] = pit.position;
    const violation = obstacles([x, z], pit.tree ? world.pois.indexOf(pit.tree) : undefined);
    if (!pit.tree) {
      assert.ok(pit.skipped);
      assert.equal(pit.skipped, violation);
      skipped++;
      continue;
    }
    assert.equal(violation, null);
    assert.equal(pit.skipped, undefined);
    assert.equal(pit.tree.asset, 'urban_street_tree');
    assert.deepEqual(pit.position, pit.tree.position);
    assert.equal(
      world.heightfield.roadSurface[gridCellIndex(world.heightfield, x, z)],
      URBAN_ROAD_SURFACE_CODES.treeGrate,
    );
    const entry = getChunkBlockProps(world, ...chunkOriginFor(world, x, z)).find(
      (e) => e.x === x && e.z === z,
    );
    assert.ok(entry?.tree);
    const design = entry.tree.variant.design;
    assert.equal(design, pit.tree.treeDesign);
    const run = section.crossings.filter((c) => c.station < pit.station).length;
    assert.equal(runs.get(run) ?? design, design);
    runs.set(run, design);
  }
  assert.equal(runs.size, section.crossings.length + 1);
  for (const slot of section.furnitureSlots) {
    const { asset, position } = slot.prop;
    assert.ok(world.pois.includes(slot.prop));
    assert.ok(fixtures.get(slot.kind)?.includes(asset));
    const model = world.models?.get(asset);
    assert.ok(model);
    const { bounds } = modelFrame(model);
    assert.ok(Math.abs(bounds.center[0]) + bounds.footprint[0] / 2 <= slot.halfLength, asset);
    assert.ok(Math.abs(bounds.center[2]) + bounds.footprint[1] / 2 <= slot.halfWidth, asset);
    seen.add(asset);
    assert.deepEqual(position, slot.position);
    assert.deepEqual([slot.halfLength, slot.halfWidth], world.fixtures[asset]!.half);
    const offset = Math.abs(slot.offset);
    if (slot.side === 'median') {
      assert.equal(slot.kind, section.median.kind === 'planted' ? 'planter' : 'guardrail');
      assert.ok(offset + slot.halfWidth <= section.median.halfWidth);
    } else {
      assert.ok(offset - slot.halfWidth >= section.sidewalks[0].curbOffset);
      assert.ok(offset + slot.halfWidth <= section.sidewalks[0].outerOffset);
    }
    for (const crossing of section.crossings)
      assert.ok(
        Math.abs(slot.station - crossing.station) >= slot.halfLength + crossing.zebraWidth / 2,
      );
  }
  for (const side of ['left', 'right'])
    assert.equal(
      section.furnitureSlots.filter((s) => s.kind === 'ped_signal' && s.side === side).length,
      section.crossings.length,
    );
}
assert.ok(skipped > 0);
assert.deepEqual(seen, new Set([...fixtures.values()].flat()));

const { worldState } = world;
const cap = worldState.maxPointLights;
assert.equal(cap, 24);
assert.ok(worldState.nightLights.length > cap);
const lamps = world.pois.filter((p) => p.asset === 'cbd_streetlamp');
assert.ok(compileModelToPropBundle(world.models!.get('cbd_streetlamp')!).emissive);
const index = binWorldLights({ ...worldState, defaultStage: 'night' });
for (const lamp of lamps) {
  const light = worldState.nightLights.find((l) => l.id === 'light_poi_' + lamp.name);
  assert.equal(light?.fixture, 'street_lamp');
  const camera = new Vector3(...lamp.position).add(new Vector3(-25, 1.7, 0));
  const selected = selectNearbyLights(index, camera, new Vector3(1, 0, 0), cap, 1);
  assert.ok(selected.length <= cap);
  assert.ok(selected.some((c) => c.source.data.id === light.id));
}

const checkProduct = async () => {
  const bundle = buildWorldGltfBundle(world);
  const shared = ['world_scatter', 'world_scatter_emissive'];
  let dressed = 0;
  for (const chunk of bundle.chunks) {
    assert.ok(chunk.glbBytes.length <= 1536 * 1024, chunk.glbPath);
    const { issues } = await validateChunk(bundle, chunk);
    assert.equal(issues.numErrors + issues.numWarnings, 0, chunk.glbPath);
    const doc = parseGlbJson(chunk.glbBytes) as {
      materials: { name: string }[];
      meshes: { name: string; primitives: { material: number }[] }[];
    };
    const draws = doc.meshes.filter((m) => m.name.includes('_scatter'));
    if (!draws.length) continue;
    dressed++;
    const materials = doc.materials.map((m) => m.name);
    assert.deepEqual(
      materials.filter((m) => m.startsWith('world_scatter')),
      shared,
    );
    for (const mesh of draws) {
      assert.equal(mesh.primitives.length, 1);
      assert.equal(
        materials[mesh.primitives[0]!.material],
        shared[Number(mesh.name.endsWith('_glow'))],
      );
    }
  }
  assert.ok(dressed > 0);
  const { issues } = await validator.validateBytes(bundle.horizonGlbBytes);
  assert.equal(issues.numErrors + issues.numWarnings, 0);
};
registerTest(checkProduct());
