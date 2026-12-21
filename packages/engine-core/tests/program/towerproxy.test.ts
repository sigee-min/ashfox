import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { projectLodReferenceDistance } from '../../../../packages/library/sdk/spec/look';
import {
  worldLodDistances,
  worldLodErrors,
} from '../../src/export/targets/gltf/world/worldLodRing';
import { buildTowerProxyMesh } from '../../src/export/targets/gltf/world/worldTowerProxy';
import { waitForMeshoptEncoder } from '../../src/index';
import { registerTest } from '../support/pending';
import { assertTowerDraw, compileTowerProxyWorld } from '../support/towerproxy';

type TowerProxyMesh = NonNullable<ReturnType<typeof buildTowerProxyMesh>>;
const TOWER_PROXY_TRIANGLES = 20;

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
    assert.ok(
      pts.every(
        ([x, z]) =>
          x >= origin + cx * cs - eps &&
          x <= origin + (cx + 1) * cs + eps &&
          z >= origin + cz * cs - eps &&
          z <= origin + (cz + 1) * cs + eps,
      ),
    );
    keys.push(`${cx}_${cz}`);
  }
  return keys;
};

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

registerTest(
  (async () => {
    await waitForMeshoptEncoder();
    const product = compileTowerProxyWorld();
    const hf = product.heightfield;
    const errs = worldLodErrors(hf);
    assert.deepEqual(
      worldLodDistances(hf),
      errs.map((e, i) => projectLodReferenceDistance(e, i)),
    );
    const mesh = buildTowerProxyMesh(product)!;
    const towers = product.settlements.reduce(
      (n, s) => n + s.placements.filter((p) => p.stack).length,
      0,
    );
    assert.ok(towers > 20 && mesh.towers === towers);
    assert.equal(mesh.indices.length / 3, towers * TOWER_PROXY_TRIANGLES);
    const glb = buildWorldHorizonGlb(product);
    assertTowerDraw(product, glb);
    assert.deepEqual(buildWorldHorizonGlb(product), glb);

    const keys = triangleChunks(product, mesh);
    const loaded = loadedChunks(product, [0, -320]);
    let [near, far] = [0, 0];
    for (let i = 0; i < mesh.towers; i += 1) {
      const tris = keys.slice(i * TOWER_PROXY_TRIANGLES, (i + 1) * TOWER_PROXY_TRIANGLES);
      assert.equal(new Set(tris).size, 1);
      const hidden = tris.filter((k) => loaded.has(k)).length;
      if (hidden > 0) near += 1;
      else far += 1;
      assert.ok(hidden === 0 || hidden === tris.length);
    }
    assert.ok(near > 0 && far > 0);
    console.log('tower proxy tests ok');
  })(),
);
