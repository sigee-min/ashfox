import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  WORLD_PROP_CATALOG,
  type WorldPropAsset,
} from '../../src/compiler/world/village/propCatalog';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { collectStandingProps } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_TIERS, WORLD_VILLAGE_PLANS } from '../../src/project/world/contract';
import { VILLAGE_TREE_IMPORTS, compileTestWorld } from '../support/world';

const testEveryCatalogPropIsDrawnInsideItsFootprint = (): void => {
  for (const asset of Object.keys(WORLD_PROP_CATALOG) as WorldPropAsset[]) {
    const { trunk, glow } = buildProceduralPropBundle(asset);
    assert.ok(trunk.indices.length > 0, `${asset} has geometry`);
    const positions = [...trunk.positions, ...glow.positions];
    const [halfX, halfZ] = WORLD_PROP_CATALOG[asset].half;
    for (let i = 0; i < positions.length; i += 3) {
      const [x, z] = [Math.abs(positions[i]!), Math.abs(positions[i + 2]!)];
      assert.ok(x <= halfX + 0.06, `${asset} is ${x.toFixed(2)}m wide, declared ${halfX}`);
      assert.ok(z <= halfZ + 0.06, `${asset} is ${z.toFixed(2)}m deep, declared ${halfZ}`);
    }
  }
};

const FLAT = `terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 10; }`;

const testUnknownPropIsReportedNotDrawn = (): void => {
  const build = (asset: string) =>
    compileTestWorld(
      parseWorldSource(
        `ashfox 1\nworld poi_probe { ${FLAT} poi relic { asset = ${asset}; at = (4, 4); } }`,
        'poi_probe.ashfox',
      ),
    );
  const unknown = build('mystery_obelisk');
  const drawnGate = (prod: WorldProduct) =>
    evaluateWorldAudit(prod).hardGates.find((g) => g.id === 'drawn_prop_assets')!;
  assert.equal(drawnGate(unknown).passed, false);
  assert.deepEqual(drawnGate(unknown).targets, ['relic:mystery_obelisk']);
  const scatterMeshes = (prod: WorldProduct): number =>
    buildWorldGltfBundle(prod).chunks.filter((c) =>
      Buffer.from(c.glbBytes).includes('_lod0_scatter'),
    ).length;
  assert.equal(scatterMeshes(unknown), 0, 'an unknown asset no longer becomes a wooden post');
  for (const asset of ['alarm_bell', 'war_banner', 'goblin_war_totem', 'wall_lantern']) {
    const known = build(asset);
    assert.equal(drawnGate(known).passed, true, `${asset} is a known world prop`);
    assert.equal(scatterMeshes(known), 1, `${asset} is drawn`);
    assert.equal(collectStandingProps(known, () => true).pois[0]!.asset, asset);
  }
};

const layoutOf = (tier: string, plan: string): string => {
  const src = `ashfox 1\nworld plan_probe { ${VILLAGE_TREE_IMPORTS} ${FLAT}
  settlement v { at = (0, 0); radius = 44; tier = ${tier}; plan = ${plan}; flatten { blend = 8; elevation = 14; } } }`;
  const village = compileTestWorld(parseWorldSource(src, 'plan_probe.ashfox')).settlements[0]!
    .village!;
  assert.equal(village.plan, plan, `${tier} keeps its authored plan`);
  return JSON.stringify(village.lanes.map((l) => l.points));
};

const testPlanShapesEveryTier = (): void => {
  for (const tier of WORLD_SETTLEMENT_TIERS) {
    const layouts = new Set(WORLD_VILLAGE_PLANS.map((plan) => layoutOf(tier, plan)));
    assert.equal(layouts.size, WORLD_VILLAGE_PLANS.length, `${tier} draws each plan differently`);
  }
};

const testOverfullVillageIsDiagnosed = (): void => {
  const src = `ashfox 1\nworld full_probe { import "../structures/tavern.ashfox" as tavern; ${FLAT}
  settlement v { at = (0, 0); radius = 16; tier = village; buildings { tavern as inn; } } }`;
  assert.throws(
    () => compileTestWorld(parseWorldSource(src, 'full_probe.ashfox'), { tavern: [19, 22, 17] }),
    (err: unknown) =>
      err instanceof WorldInputError && /room for inn \(19x17\) inside the 16m/.test(err.message),
  );
};

testEveryCatalogPropIsDrawnInsideItsFootprint();
testUnknownPropIsReportedNotDrawn();
testPlanShapesEveryTier();
testOverfullVillageIsDiagnosed();
console.log('worldlife tests ok');
