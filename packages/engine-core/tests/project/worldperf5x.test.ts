import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  buildChunkLodGroup,
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { registerTest } from '../support/pending';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

// 1. Quality tier shadow/cascade contracts.
for (const [tier, cascades, mapSize, maxFar, filter] of [
  ['mobile', 1, 1024, 96, 'pcf'],
  ['balanced', 2, 1024, 145, 'pcss'],
  ['high', 3, 2048, 180, 'pcss'],
  ['ultra', 4, 2048, 220, 'pcss'],
] as const) {
  assert.deepEqual(
    [
      LOOK_QUALITY_TIERS[tier].csmCascades,
      LOOK_QUALITY_TIERS[tier].csmMapSize,
      LOOK_QUALITY_TIERS[tier].csmMaxFar,
      LOOK_QUALITY_TIERS[tier].shadowFilter,
    ],
    [cascades, mapSize, maxFar, filter],
  );
}

// 2. Declarative role shadow casting.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const mkMesh = (name: string, extras: Record<string, unknown>) =>
    Object.assign(
      new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial()),
      {
        name,
        userData: extras,
      },
    );
  const shell = mkMesh('wall', { ashfoxRole: 'structure_shell' });
  const interior = mkMesh('mug', { ashfoxRole: 'interior_props' });
  const off = mkMesh('off', { ashfoxCastShadow: false, ashfoxRole: 'structure_shell' });
  root.add(shell, interior, off);
  scene.add(root);
  const atmo = createAshfoxWorldAtmosphere(scene, undefined);
  atmo.attach(root, new THREE.PerspectiveCamera(46, 1, 0.25, 500));
  atmo.setEnabled(true);
  assert.equal(shell.castShadow, true);
  assert.equal(interior.castShadow, false);
  assert.equal(off.castShadow, false);
  atmo.dispose();
  [shell, interior, off].forEach((m) => {
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
  });
}

// 3. Radius streaming & chunk LOD grouping.
registerTest(
  (async () => {
    const loadedUrls: string[] = [];
    const manifest = {
      ...WORLD_WIRE_FIXTURE,
      id: 'perf5x_world',
      size: 512,
      chunkSize: 64,
      chunksPerAxis: 8,
      chunks: [
        { cx: 3, cz: 3 },
        { cx: 0, cz: 0 },
      ],
    };
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      fetchFn: async (url) =>
        String(url).endsWith('perf5x.world.json')
          ? new Response(JSON.stringify(manifest), { status: 200 })
          : new Response(null, { status: 404 }),
      loader: {
        loadAsync: async (url: string) => {
          loadedUrls.push(url);
          const g = new THREE.Group();
          for (const t of [0, 1, 2]) {
            const tier = new THREE.Mesh(
              new THREE.BoxGeometry(4, 1, 4),
              new THREE.MeshBasicMaterial(),
            );
            tier.userData.ashfoxTier = t;
            g.add(tier);
          }
          return { scene: g, animations: [] } as never;
        },
      },
    });
    try {
      const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
      cam.position.set(-20, 10, -20);
      cam.updateMatrixWorld(true);
      const world = await runtime.loadWorld('https://cdn.example/worlds/p/perf5x.world.json', {
        camera: cam,
        streamSidecars: false,
        enableAtmosphere: false,
      });
      await world.streamAround(cam, 152);
      assert.equal(
        loadedUrls.some((u) => u.includes('c_3_3.glb')),
        true,
      );
      assert.equal(
        loadedUrls.some((u) => u.includes('c_0_0.glb')),
        false,
      );
      cam.position.set(-224, 10, -224);
      await world.streamAround(cam, 152);
      assert.equal(
        loadedUrls.some((u) => u.includes('c_0_0.glb')),
        true,
      );
      assert.equal(world.root.getObjectByName('c_3_3'), undefined);

      const direct = new THREE.Group();
      for (const t of [0, 1, 2]) {
        const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        m.userData.ashfoxTier = t;
        direct.add(m);
      }
      assert.equal(buildChunkLodGroup(direct)?.levels.length, 3);
    } finally {
      runtime.dispose();
    }
  })(),
);
