import type { WorldProduct } from '../../src/compiler/world/contract';
import { parseWorldSource } from '../../src/project/world';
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

export const glbJson = (glb: Uint8Array) => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const length = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length))) as {
    meshes: { name: string; primitives: { material: number }[] }[];
    materials: {
      name: string;
      emissiveTexture?: unknown;
      emissiveFactor?: number[];
      extras?: { ashfoxWindowGlow?: number[] };
      extensions?: { KHR_materials_unlit?: unknown };
    }[];
  };
};
