import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import type { WorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { worldLodDistances } from '../../src/export/targets/gltf/world/worldLodRing';
import {
  buildTowerProxyMesh,
  type TowerProxyMesh,
} from '../../src/export/targets/gltf/world/worldTowerProxy';
import { waitForMeshoptEncoder } from '../../src/index';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

// #503: far-field tower proxies merge into one draw on one material inside the horizon export and
// stay chunk-confined, so the runtime hides them exactly where streamed chunks show real towers.

/** Two capped setback boxes without bottoms: 2 x (4 sides + top) x 2 triangles. */
const TOWER_PROXY_TRIANGLES = 20;

const STUB_SIZES = {
  cbd_podium_lobby: [16, 9, 16],
  cbd_slab_podium: [32, 9, 16],
  cbd_curtain_shaft: [16, 5, 16],
  cbd_crown: [16, 9, 16],
} as const;

const MODULES = Object.keys(STUB_SIZES);

const world = (streetwall: string): string =>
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

const WALL =
  'streetwall { podiums = [cbd_slab_podium, cbd_podium_lobby]; variants = [cbd_curtain_shaft]; crown = cbd_crown; floors = (20, 40); }';

const glbJson = (glb: Uint8Array) => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const length = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length))) as {
    meshes: { name: string; primitives: { material: number }[] }[];
    materials: {
      name: string;
      emissiveTexture?: unknown;
      extensions?: { KHR_materials_unlit?: unknown };
    }[];
  };
};

const towerCount = (product: WorldProduct): number =>
  product.settlements.reduce((n, s) => n + s.placements.filter((p) => p.stack).length, 0);

/** Mirrors the runtime horizon tiling: a triangle belongs to the chunk holding its centroid. */
const triangleChunks = (product: WorldProduct, mesh: TowerProxyMesh): string[] => {
  const hf = product.heightfield;
  const origin = -hf.size / 2;
  const cs = hf.chunkSize;
  const keys: string[] = [];
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const pts = [0, 1, 2].map((k) => {
      const v = mesh.indices[t + k]!;
      return [mesh.positions[v * 3]!, mesh.positions[v * 3 + 2]!] as const;
    });
    const cx = Math.floor((pts.reduce((s, p) => s + p[0], 0) / 3 - origin) / cs);
    const cz = Math.floor((pts.reduce((s, p) => s + p[1], 0) / 3 - origin) / cs);
    const eps = 1e-3 * cs;
    const inside = pts.every(
      ([x, z]) =>
        x >= origin + cx * cs - eps &&
        x <= origin + (cx + 1) * cs + eps &&
        z >= origin + cz * cs - eps &&
        z <= origin + (cz + 1) * cs + eps,
    );
    assert.ok(inside, `proxy triangle ${t / 3} stays inside chunk ${cx},${cz}`);
    keys.push(`${cx}_${cz}`);
  }
  return keys;
};

/** Chunks a camera streams: nearest-point distance within the outermost chunk LOD ring. */
const loadedChunks = (product: WorldProduct, camera: readonly [number, number]): Set<string> => {
  const hf = product.heightfield;
  const origin = -hf.size / 2;
  const range = worldLodDistances(hf)[2];
  const loaded = new Set<string>();
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const [x0, z0] = [origin + cx * hf.chunkSize, origin + cz * hf.chunkSize];
      const dx = Math.max(x0 - camera[0], 0, camera[0] - (x0 + hf.chunkSize));
      const dz = Math.max(z0 - camera[1], 0, camera[1] - (z0 + hf.chunkSize));
      if (Math.hypot(dx, dz) <= range) loaded.add(`${cx}_${cz}`);
    }
  }
  return loaded;
};

const testZeroTowers = (): WorldProduct => {
  const product = compileTestWorld(parseWorldSource(world(''), 'w.ashfox'));
  assert.equal(buildTowerProxyMesh(product), null, 'no towers, no proxy');
  const json = glbJson(buildWorldHorizonGlb(product));
  assert.ok(!json.meshes.some((m) => m.name.endsWith('_tower_proxy')), 'no proxy mesh');
  assert.ok(!json.materials.some((m) => m.name === 'world_tower_proxy'), 'no proxy material');
  return product;
};

const testSingleDraw = (product: WorldProduct, mesh: TowerProxyMesh): void => {
  const towers = towerCount(product);
  assert.ok(towers > 20, `streetwall towers ${towers}`);
  assert.equal(mesh.towers, towers, 'one proxy per tower');
  const triangles = mesh.indices.length / 3;
  assert.equal(triangles, towers * TOWER_PROXY_TRIANGLES);
  assert.ok(triangles <= towers * 24, '<= 24 triangles per tower');
  const glb = buildWorldHorizonGlb(product);
  const json = glbJson(glb);
  const proxies = json.meshes.filter((m) => m.name.endsWith('_tower_proxy'));
  assert.equal(proxies.length, 1, 'one proxy mesh');
  assert.equal(proxies[0]!.primitives.length, 1, 'exactly 1 draw call');
  const used = proxies[0]!.primitives.map((p) => json.materials[p.material]!);
  assert.equal(used.length, 1, 'exactly 1 material');
  assert.equal(used[0]!.name, 'world_tower_proxy');
  assert.ok(used[0]!.emissiveTexture, 'emissive window-band tint');
  assert.ok(
    !used[0]!.extensions?.KHR_materials_unlit,
    'lit by the shared aerial chain, no custom fog',
  );
  assert.deepEqual(buildWorldHorizonGlb(product), glb, 'deterministic horizon bytes');
};

const testFarFieldVisibility = (product: WorldProduct, mesh: TowerProxyMesh): void => {
  const keys = triangleChunks(product, mesh);
  const loaded = loadedChunks(product, [0, -320]);
  const perTower = (i: number) =>
    keys.slice(i * TOWER_PROXY_TRIANGLES, (i + 1) * TOWER_PROXY_TRIANGLES);
  let near = 0;
  let far = 0;
  for (let i = 0; i < mesh.towers; i += 1) {
    const tris = perTower(i);
    assert.equal(new Set(tris).size, 1, `tower ${i} proxy lives in one chunk`);
    const hidden = tris.filter((k) => loaded.has(k)).length;
    if (hidden > 0) near += 1;
    else far += 1;
    assert.ok(hidden === 0 || hidden === tris.length, `tower ${i} proxy all-or-nothing`);
  }
  assert.ok(near > 0, 'proxies inside the LOD ring range are absent');
  assert.ok(far > 0, 'proxies beyond the LOD ring range are present');
};

/** The horizon budget is terrain + water, plus one draw only when the world has tower proxies. */
const horizonGatePassed = (product: WorldProduct, horizonDrawCalls: number): boolean => {
  const bundle: WorldGltfBundle = {
    chunks: [],
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes: buildWorldHorizonGlb(product),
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

const testHorizonDrawBudget = (towers: WorldProduct, bare: WorldProduct): void => {
  assert.equal(horizonGatePassed(towers, 3), true, 'terrain + water + proxy fits');
  assert.equal(horizonGatePassed(towers, 4), false, 'proxy plus one extra primitive fails');
  assert.equal(horizonGatePassed(bare, 2), true, 'terrain + water fits without towers');
  assert.equal(horizonGatePassed(bare, 3), false, 'no proxy allowance without towers');
};

const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  const bare = testZeroTowers();
  const product = compileTestWorld(parseWorldSource(world(WALL), 'w.ashfox'), STUB_SIZES);
  testHorizonDrawBudget(product, bare);
  const mesh = buildTowerProxyMesh(product)!;
  testSingleDraw(product, mesh);
  testFarFieldVisibility(product, mesh);
  console.log('tower proxy tests ok');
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
