import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { worldWindowNight } from '../../src/export/targets/gltf/world/worldWindowLod';
import { glbJson } from './towerproxy';
export const assertTowerDraw = (product: WorldProduct, glb: Uint8Array): void => {
  const json = glbJson(glb);
  const proxies = json.meshes.filter((m) => m.name.endsWith('_tower_proxy'));
  assert.equal(proxies.length, 1, 'one proxy mesh');
  assert.equal(proxies[0]!.primitives.length, 1, 'exactly 1 draw call');
  const used = proxies[0]!.primitives.map((p) => json.materials[p.material]!);
  assert.equal(used.length, 1, 'exactly 1 material');
  assert.equal(used[0]!.name, 'world_tower_proxy');
  assert.ok(used[0]!.emissiveTexture, 'emissive window-band tint');
  const glow = used[0]!.extras?.ashfoxWindowGlow;
  assert.ok(glow && glow.length === 3 && glow.some((c) => c > 0), 'stage-scheduled window glow');
  const night = worldWindowNight(product);
  assert.deepEqual(
    used[0]!.emissiveFactor,
    glow.map((c) => c * night),
    'baked tint follows the default stage night weight',
  );
  assert.ok(
    !used[0]!.extensions?.KHR_materials_unlit,
    'lit by the shared aerial chain, no custom fog',
  );
};
