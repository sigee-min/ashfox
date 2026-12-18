import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { worldWindowNight } from '../../src/export/targets/gltf/world/worldWindowLod';
import { parseWorldSource } from '../../src/project/world';
import { parseGlbJson } from './glb';
import { compileTestWorld } from './world';

// Shared by the tower proxy units (towerproxy, towerbudget).

import { blockDimensions } from './highrise';

const MODULES = Object.keys(blockDimensions);

export const WALL =
  'streetwall { podiums = [concourse, foyer]; variants = [storey]; crown = attic; floors = (20, 40); }';

export const towerProxyWorld = (streetwall: string, extent = 320): string =>
  `ashfox 1
world proxy_probe {
  ${streetwall ? MODULES.map((m) => `import "../structures/blocks/${m}.ashfox" as ${m};`).join('\n  ') : ''}
  terrain { size = ${extent * 2 + 64}u; chunk_size = 32u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = ${extent + 20}; elevation = 24; climate = temperate; blend = 20; }
  boulevard avenue {
    from = (0, -${extent}); to = (0, ${extent}); lanes = 8; crossings = [${extent}]; frontage_setback = 1.5;
    ${streetwall}
  }
}`;

export const compileBareTowerProxyWorld = (extent = 320): WorldProduct =>
  compileTestWorld(parseWorldSource(towerProxyWorld('', extent), 'w.ashfox'));

export const compileTowerProxyWorld = (extent = 320): WorldProduct =>
  compileTestWorld(parseWorldSource(towerProxyWorld(WALL, extent), 'w.ashfox'));

export const assertTowerDraw = (product: WorldProduct, glb: Uint8Array): void => {
  const json = parseGlbJson(glb);
  const proxies = json.meshes.filter((m) => m.name?.endsWith('_tower_proxy'));
  assert.equal(proxies.length, 1, 'one proxy mesh');
  assert.equal(proxies[0]!.primitives.length, 1, 'exactly 1 draw call');
  const used = proxies[0]!.primitives.map((p) => json.materials![p.material!]!);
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
