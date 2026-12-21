import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { createLodController } from '../../../../packages/render-core/src/lodController';
import { registerTest } from '../support/pending';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

registerTest(
  (async () => {
    const loads: string[] = [];
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((r) => (releaseLate = r));
    const p = (structure: string, alias: string, x: number) => ({
      structure,
      alias,
      position: [x, 0, 0] as const,
      facingDeg: 0,
    });
    const manifest = {
      ...WORLD_WIRE_FIXTURE,
      id: 'rw',
      size: 1024,
      chunkSize: 64,
      chunksPerAxis: 16,
      chunks: [{ cx: 0, cz: 0 }],
      settlements: [{ placements: [p('hall', 'a', 0), p('hall', 'b', 10), p('late', 'c', 300)] }],
    };
    const mk = () => {
      const g = new THREE.Group(),
        w = new THREE.Group();
      w.position.set(1, 2, 3);
      w.add(
        Object.assign(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()), {
          userData: { ashfoxRole: 'interior_props' },
        }),
      );
      g.add(w);
      return { scene: g, animations: [] } as never;
    };
    const rt = createAshfoxRuntime({
      scene: new THREE.Scene(),
      fetchFn: async () => new Response(JSON.stringify(manifest), { status: 200 }),
      loader: {
        loadAsync: async (u: string) => (
          loads.push(u),
          u.includes('late.glb') && (await lateGate),
          mk()
        ),
      },
    });
    try {
      const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
      cam.position.set(0, 2, 20);
      cam.lookAt(0, 2, 0);
      cam.updateMatrixWorld(true);
      const w = await rt.loadWorld('https://cdn.example/w/r.world.json', {
        camera: cam,
        streamSidecars: false,
        enableAtmosphere: false,
        structures: { hall: '/s/hall.glb', late: '/s/late.glb' },
      });
      assert.equal(loads.length, 0);
      await w.streamAround(cam, 80);
      assert.deepEqual(
        [
          loads.filter((u) => u.includes('hall.glb')).length,
          loads.some((u) => u.includes('late.glb')),
        ],
        [1, false],
      );
      assert.deepEqual(
        w.root.getObjectByName('structure_a')?.children[0]?.position.toArray(),
        [1, 2, 3],
      );
      cam.position.set(300, 2, 20);
      cam.lookAt(300, 2, 0);
      cam.updateMatrixWorld(true);
      const pending = w.streamAround(cam, 80);
      cam.position.set(0, 2, 20);
      cam.lookAt(0, 2, 0);
      cam.updateMatrixWorld(true);
      w.update(0.016, cam);
      releaseLate();
      await pending;
      assert.equal(w.root.getObjectByName('structure_c'), undefined);
      await w.streamAround([500, 2, 0], 10);
      assert.deepEqual(
        [w.root.getObjectByName('structure_a'), w.root.getObjectByName('structure_b')],
        [undefined, undefined],
      );
      const lod = createLodController(),
        root = new THREE.Group(),
        par = new THREE.Group();
      root.userData.worldMeta = { quality: 'high' };
      [0, 1].forEach((t) =>
        par.add(
          Object.assign(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()), {
            userData: { ashfoxTier: t },
          }),
        ),
      );
      root.add(par);
      let scans = 0;
      const orig = par.worldToLocal.bind(par);
      par.worldToLocal = (v) => ((scans += 1), orig(v));
      lod.attachModel(
        root,
        new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1)),
        cam,
      );
      assert.equal(lod.update(cam, { viewportHeightPx: 720 }), false);
      const s1 = scans;
      assert.equal(lod.update(cam, { viewportHeightPx: 720 }), false);
      assert.equal(scans, s1);
      cam.position.x += 5;
      cam.updateMatrixWorld(true);
      lod.update(cam, { viewportHeightPx: 720 });
      assert.ok(scans > s1);
    } finally {
      rt.dispose();
    }
  })(),
);
