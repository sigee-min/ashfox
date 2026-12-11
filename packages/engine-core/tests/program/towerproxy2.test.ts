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

/** The horizon budget is terrain + water, plus one draw only when the world has tower proxies. */
const horizonGatePassed = (
  product: WorldProduct,
  horizonGlbBytes: Uint8Array,
  horizonDrawCalls: number,
): boolean => {
  const bundle: WorldGltfBundle = {
    chunkSize: product.heightfield.chunkSize,
    chunks: [],
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls,
    textures: [],
    manifestPath: '',
    manifestJson: '',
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
  assert.equal(horizonGatePassed(towers, towersGlb, 3), true, 'terrain + water + proxy fits');
  assert.equal(
    horizonGatePassed(towers, towersGlb, 4),
    false,
    'proxy plus one extra primitive fails',
  );
  assert.equal(horizonGatePassed(bare, bareGlb, 2), true, 'terrain + water fits without towers');
  assert.equal(horizonGatePassed(bare, bareGlb, 3), false, 'no proxy allowance without towers');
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
