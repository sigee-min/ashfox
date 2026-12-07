import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { measureLotOccupancy } from '../../src/audit/world/villageLife';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  WORLD_PROP_CATALOG,
  type WorldPropAsset,
} from '../../src/compiler/world/village/propCatalog';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { collectStandingProps } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_TIERS, WORLD_VILLAGE_PLANS } from '../../src/project/world/contract';
import { compileTestWorld } from '../support/world';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const loadSources = (): ReadonlyMap<string, { path: string; source: string }> => {
  const files = new Map<string, { path: string; source: string }>();
  const walk = (dir: string, toPath: (rel: string) => string): void => {
    for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) {
      if (!name.endsWith('.ashfox')) continue;
      const logical = toPath(name.replace(/\\/g, '/'));
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      files.set(logical, { path: logical, source });
    }
  };
  walk(path.join(REPO_ROOT, 'showcase/assets'), (rel) => `assets/${rel}`);
  walk(path.join(REPO_ROOT, 'library/std'), (rel) =>
    virtualLibraryLogicalPath(`std/${rel.replace(/\.ashfox$/, '')}`),
  );
  return files;
};

const propCount = (prod: WorldProduct, settlement: string, kind: string): number =>
  prod.settlements.find((s) => s.name === settlement)!.village!.props.filter((p) => p.kind === kind)
    .length;

const YARD_KINDS = ['crates', 'bench', 'fence', 'gate', 'garden', 'yard_lamp', 'woodpile'] as const;

/** A showcase village is densely housed, dressed by kind, and inside the bounds its author drew. */
const assertLivedIn = (prod: WorldProduct, name: string, minBuildings: number): void => {
  const s = prod.settlements.find((x) => x.name === name)!;
  const { lots, filled } = measureLotOccupancy(s);
  assert.ok(filled >= lots * 0.7, `${name} houses ${filled}/${lots} lots`);
  assert.ok(s.placements.length >= minBuildings, `${name} has ${s.placements.length} buildings`);
  for (const kind of YARD_KINDS) {
    assert.ok(propCount(prod, name, kind) > 0, `${name} places ${kind}`);
  }
  const lamps = propCount(prod, name, 'lantern');
  assert.ok(lamps >= 3 && lamps <= 20, `${name} lights corners, not a lamp grid (${lamps})`);
  const centers = ['well', 'fountain', 'hearth'].map((k) => propCount(prod, name, k));
  assert.equal(
    centers.reduce((a, b) => a + b, 0),
    1,
    `${name} has one centerpiece`,
  );
  for (const role of ['inn', 'chapel', 'forge', 'keep'] as const) {
    const twins = s.placements.filter((p) => p.role === role).length;
    assert.ok(twins <= 1, `${name} never clones its ${role}`);
  }
};

const testShowcaseVillages = (): void => {
  const files = loadSources();
  const worlds = {
    thornhold_basin: { thornhold: 15 },
    aethelgard_openworld: { crown_market: 10, harbor_keep: 12 },
  } as const;
  for (const [id, villages] of Object.entries(worlds)) {
    const prod = prepareDirectoryWorld(files, `assets/worlds/${id}.ashfox`).world;
    const { hardGates } = evaluateWorldAudit(prod, buildWorldGltfBundle(prod));
    const failed = hardGates.filter((g) => !g.passed);
    assert.deepEqual(failed, [], `${id} passes every hard gate`);
    for (const [name, min] of Object.entries(villages)) assertLivedIn(prod, name, min);
    const crops = prod.settlements.flatMap((s) =>
      (s.village?.props ?? []).filter((p) => p.asset.startsWith('crop_')),
    );
    assert.ok(crops.length > 0, `${id} grows crops on its farm plots`);
  }
};

const testEveryCatalogPropIsDrawnInsideItsFootprint = (): void => {
  for (const asset of Object.keys(WORLD_PROP_CATALOG) as WorldPropAsset[]) {
    const { positions, indices } = buildProceduralPropBundle(asset).trunk;
    assert.ok(indices.length > 0, `${asset} has geometry`);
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
  const src = `ashfox 1\nworld plan_probe { ${FLAT}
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
testShowcaseVillages();
console.log('worldlife tests ok');
