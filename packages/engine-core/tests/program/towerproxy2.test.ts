import { assertTowerDraw } from '../support/towerdraw';

import { horizonDrawBudget } from '../../src/audit/world/horizonBudget';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import type { WorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildTowerProxyMesh } from '../../src/export/targets/gltf/world/worldTowerProxy';
import { waitForMeshoptEncoder } from '../../src/index';
import { compileBareTowerProxyWorld, compileTowerProxyWorld, glbJson } from '../support/towerproxy';

// #503: zero-tower baseline and horizon draw-budget gate for far-field tower proxies.

const testZeroTowers = (): { product: WorldProduct; horizonGlbBytes: Uint8Array } => {
  const product = compileBareTowerProxyWorld();
  assert.equal(buildTowerProxyMesh(product), null, 'no towers, no proxy');
  const horizonGlbBytes = buildWorldHorizonGlb(product);
  const json = glbJson(horizonGlbBytes);
  assert.ok(!json.meshes.some((m) => m.name.endsWith('_tower_proxy')), 'no proxy mesh');
  assert.ok(!json.materials.some((m) => m.name === 'world_tower_proxy'), 'no proxy material');
  return { product, horizonGlbBytes };
};

/** The horizon budget is terrain plus water looks, with one extra draw when the world has tower proxies. */
const horizonGatePassed = (
  product: WorldProduct,
  horizonGlbBytes: Uint8Array,
  horizonDrawCalls: number,
): boolean => {
  const bundle: WorldGltfBundle = {
    chunkSize: product.heightfield.chunkSize,
    surfaceIds: [],
    chunks: [],
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls,
    textures: [],
    manifestPath: '',
    manifestJson: buildWorldManifestJson(product, [], false, []),
  };
  const gate = evaluateWorldAudit(product, bundle).hardGates.find(
    (g) => g.id === 'chunk_draw_budget',
  );
  return gate!.passed;
};

const testHorizonDrawBudget = (
  towers: WorldProduct,
  bare: WorldProduct,
  bareGlb: Uint8Array,
): void => {
  const towersGlb = buildWorldHorizonGlb(towers);
  assertTowerDraw(towers, towersGlb);
  const towerBudget = horizonDrawBudget(
    towers,
    readWorldManifest(JSON.parse(buildWorldManifestJson(towers, [], false, []))),
  );
  const bareBudget = horizonDrawBudget(
    bare,
    readWorldManifest(JSON.parse(buildWorldManifestJson(bare, [], false, []))),
  );
  assert.equal(towerBudget, bareBudget + 1, 'only tower proxies add an extra draw');
  assert.equal(
    horizonGatePassed(towers, towersGlb, towerBudget),
    true,
    'terrain, water and proxy fit',
  );
  assert.equal(
    horizonGatePassed(towers, towersGlb, towerBudget + 1),
    false,
    'one extra draw fails',
  );
  assert.equal(horizonGatePassed(bare, bareGlb, bareBudget), true, 'terrain and water fit');
  assert.equal(horizonGatePassed(bare, bareGlb, bareBudget + 1), false, 'one extra draw fails');
};

const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  const { product: bare, horizonGlbBytes: bareGlb } = testZeroTowers();
  const product = compileTowerProxyWorld();
  testHorizonDrawBudget(product, bare, bareGlb);
  console.log('tower proxy budget tests ok');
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
