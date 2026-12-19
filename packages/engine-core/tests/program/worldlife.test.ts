import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { modelFrame } from '../../src/compiler/world/modelFrame';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { collectStandingProps } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { testFixtures } from '../support/fixtures';
import { testPropModels } from '../support/propbundle';
import { assertDistrict } from '../support/villagelife';
import { FLAT_TEST_TERRAIN, assertTierPlanShapes } from '../support/villageplans';
import { compileTestWorld, shelter } from '../support/world';

// 1. Every catalog prop stays inside its declared footprint.
const propModels = testPropModels();
for (const asset of Object.keys(testFixtures)) {
  const { solid, emissive } = resolvePropBundle(
    asset,
    propModels,
    testFixtures[asset]?.mountHeightM?.[1],
  );
  assert.ok(solid.indices.length > 0, `${asset} has geometry`);
  const positions = [...solid.positions, ...(emissive?.positions ?? [])];
  const [halfX, halfZ] = testFixtures[asset]!.half;
  for (let i = 0; i < positions.length; i += 3) {
    assert.ok(Math.abs(positions[i]!) <= halfX + 0.15, asset);
    assert.ok(Math.abs(positions[i + 2]!) <= halfZ + 0.15, asset);
  }
}

// 2. Unknown prop fails audit gate instead of silently drawing; known props draw cleanly.
const buildPoi = (asset: string) => {
  const model = propModels.get(asset);
  const size = model ? modelFrame(model).geometry.footprint : [1, 1];
  return compileTestWorld(
    parseWorldSource(
      `ashfox 1\nworld poi_probe { ${FLAT_TEST_TERRAIN} poi relic { asset = ${asset}; at = (${size.map((w) => (Math.ceil(w) % 2 ? 4.5 : 4)).join(',')}); } }`,
      'poi_probe.ashfox',
    ),
  );
};
const drawnGate = (prod: WorldProduct) =>
  evaluateWorldAudit(prod).hardGates.find((g) => g.id === 'drawn_prop_assets')!;
const unknown = buildPoi('mystery_obelisk');
assert.equal(drawnGate(unknown).passed, false);
assert.equal(
  buildWorldGltfBundle(unknown).chunks.filter((c) =>
    Buffer.from(c.glbBytes).includes('_lod0_scatter'),
  ).length,
  0,
);
for (const asset of ['alarm_bell', 'war_banner', 'wall_lantern']) {
  const known = buildPoi(asset);
  assert.equal(drawnGate(known).passed, true);
  assert.equal(collectStandingProps(known, () => true).pois[0]!.asset, asset);
}

// 3. Overfull village fails closed + district/tier plan contracts.
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(
        `ashfox 1\nworld full_probe { import "../structures/tavern.ashfox" as tavern; ${FLAT_TEST_TERRAIN}\n  settlement v { at = (0, 0); radius = 16; tier = village; buildings { tavern as inn; } } }`,
        'full_probe.ashfox',
      ),
      { 'structures/tavern.ashfox': shelter('tavern', 19, 22, 17) },
    ),
  (err: unknown) =>
    err instanceof WorldInputError && /room for inn \(19x17\) inside the 16m/.test(err.message),
);
assertTierPlanShapes('settlements');
assertDistrict('crossroads', { millbank: 15 });
assertDistrict('plaza_ring', { millbank: 15 });
console.log('worldlife tests ok');
