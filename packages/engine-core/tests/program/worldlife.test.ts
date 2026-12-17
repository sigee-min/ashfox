import { testStructureCatalog, testThemes } from '../support/look';
import { testFixtures } from '../support/fixtures';
import { modelFrame } from '../../src/compiler/world/modelFrame';
import assert from 'node:assert/strict';
import { planAnimals } from '../../src/compiler/world/village/fauna';
import type { VillageWalk } from '../../src/compiler/world/village/walkGrid';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';

import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { collectStandingProps } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { testPropModels } from '../support/propbundle';
import { assertDistrict } from '../support/villagelife';
import { FLAT_TEST_TERRAIN, assertTierPlanShapes } from '../support/villageplans';
import { shelter, compileTestWorld } from '../support/world';

const testEveryCatalogPropIsDrawnInsideItsFootprint = (): void => {
  const propModels = testPropModels();
  for (const asset of Object.keys(testFixtures) as string[]) {
    const { solid, emissive } = resolvePropBundle(
      asset,
      propModels,
      testFixtures[asset]?.mountHeightM?.[1],
    );
    assert.ok(solid.indices.length > 0, `${asset} has geometry`);
    const positions = [...solid.positions, ...(emissive?.positions ?? [])];
    const [halfX, halfZ] = testFixtures[asset]!.half;
    for (let i = 0; i < positions.length; i += 3) {
      const [x, z] = [Math.abs(positions[i]!), Math.abs(positions[i + 2]!)];
      assert.ok(x <= halfX + 0.15, `${asset} is ${x.toFixed(2)}m wide, declared ${halfX}`);
      assert.ok(z <= halfZ + 0.15, `${asset} is ${z.toFixed(2)}m deep, declared ${halfZ}`);
    }
  }
};

const testUnknownPropIsReportedNotDrawn = (): void => {
  const build = (asset: string) => {
    const model = testPropModels().get(asset);
    const size = model ? modelFrame(model).geometry.footprint : [1, 1];
    return compileTestWorld(
      parseWorldSource(
        `ashfox 1\nworld poi_probe { ${FLAT_TEST_TERRAIN} poi relic { asset = ${asset}; at = (${size.map((width) => (Math.ceil(width) % 2 ? 4.5 : 4)).join(',')}); } }`,
        'poi_probe.ashfox',
      ),
    );
  };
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

const testOverfullVillageIsDiagnosed = (): void => {
  const src = `ashfox 1\nworld full_probe { import "../structures/tavern.ashfox" as tavern; ${FLAT_TEST_TERRAIN}
  settlement v { at = (0, 0); radius = 16; tier = village; buildings { tavern as inn; } } }`;
  assert.throws(
    () =>
      compileTestWorld(parseWorldSource(src, 'full_probe.ashfox'), {
        'structures/tavern.ashfox': shelter('tavern', 19, 22, 17),
      }),
    (err: unknown) =>
      err instanceof WorldInputError && /room for inn \(19x17\) inside the 16m/.test(err.message),
  );
};

testEveryCatalogPropIsDrawnInsideItsFootprint();
testUnknownPropIsReportedNotDrawn();
assertTierPlanShapes('settlements');
testOverfullVillageIsDiagnosed();
console.log('worldlife tests ok');

// The shared strip at x = 0.5 is equidistant from both walls. The farm keeps ties.
const testHenYard = (count: number): void => {
  const sample = { settlement: 'farm', padElevation: 0, maxClearanceDelta: 0 };
  const farm = {
    ...sample,
    alias: 'home',
    structure: 'home',
    building: testStructureCatalog.building(['farmhouse']),
    position: [-4, 0, 0],
    footprint: [4, 12],
    facingDeg: 0,
  } as const;
  const shop = {
    ...sample,
    alias: 'store',
    structure: 'store',
    building: testStructureCatalog.building(['shop']),
    position: [5, 0, 0],
    footprint: [12, 4],
    facingDeg: 90,
  } as const;
  let reads = 0;
  const remote = Array.from({ length: count }, (_, i) => ({
    ...shop,
    position: [1000 + i * 16, 0, 0] as const,
    get footprint() {
      reads++;
      return shop.footprint;
    },
  }));
  const walk: VillageWalk = {
    cellAt: (x, z) => (Math.abs(x - 0.5) <= 1 && Math.abs(z) < 5 ? (x + 0.5) * 10 + z + 4.5 : -1),
    isOpen: (c) => c >= 0,
    isPaved: () => false,
    pointOf: (c) => [Math.floor(c / 10) - 0.5, 0, (c % 10) - 4.5],
    patchFrom: (_, cells) => {
      assert.deepEqual(
        [...cells!].sort((a, b) => a - b),
        Array.from({ length: 20 }, (_, i) => i),
      );
      return new Set(cells);
    },
    pathTo: (a, b) => [a, b],
  };
  const settlement = {
    theme: testThemes.rural,
    name: 'farm',
    at: [0, 0],
    radius: 40,
    safeZone: 40,
    padElevation: 0,
  } as const;
  const expected = planAnimals({ ...settlement, placements: [farm, shop] }, () => walk);
  assert.equal(expected.length, 4);
  const actual = planAnimals({ ...settlement, placements: [shop, ...remote, farm] }, () => walk);
  assert.deepEqual(actual, expected);
  assert.equal(reads, count, 'distant footprints are read once to build the index');
};
testHenYard(256);
testHenYard(512);
assertDistrict('crossroads', { millbank: 15 });
assertDistrict('plaza_ring', { millbank: 15 });
