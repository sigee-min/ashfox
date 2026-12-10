import type { WorldProduct } from '../../src/compiler/world/contract';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from './world';

// Shared by the tower proxy units (towerproxy, towerproxy2).

export const STUB_SIZES = {
  cbd_podium_lobby: [16, 9, 16],
  cbd_slab_podium: [32, 9, 16],
  cbd_curtain_shaft: [16, 5, 16],
  cbd_crown: [16, 9, 16],
} as const;

const MODULES = Object.keys(STUB_SIZES);

export const WALL =
  'streetwall { podiums = [cbd_slab_podium, cbd_podium_lobby]; variants = [cbd_curtain_shaft]; crown = cbd_crown; floors = (20, 40); }';

export const towerProxyWorld = (streetwall: string): string =>
  `ashfox 1
world proxy_probe {
  ${streetwall ? MODULES.map((m) => `import "../structures/cbd/${m}.ashfox" as ${m};`).join('\n  ') : ''}
  terrain { size = 704u; chunk_size = 32u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 340; elevation = 24; climate = temperate; blend = 20; }
  boulevard avenue {
    from = (0, -320); to = (0, 320); lanes = 8; crossings = [320]; frontage_setback = 1.5;
    ${streetwall}
  }
}`;

export const compileBareTowerProxyWorld = (): WorldProduct =>
  compileTestWorld(parseWorldSource(towerProxyWorld(''), 'w.ashfox'));

export const compileTowerProxyWorld = (): WorldProduct =>
  compileTestWorld(parseWorldSource(towerProxyWorld(WALL), 'w.ashfox'), STUB_SIZES);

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
