import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { createLodController } from '../../../../packages/render-core/src/lodController';
import { registerTest } from '../support/pending';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const p = (s: string, a: string, x: number) => ({
  structure: s,
  alias: a,
  position: [x, 0, 0] as const,
  facingDeg: 0,
});
const box = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
const mv = (c: THREE.PerspectiveCamera, x: number) => (
  c.position.set(x, 2, 20),
  c.lookAt(x, 2, 0),
  c.updateMatrixWorld(true)
);
registerTest(
  (async () => {
    const loads: string[] = [];
    let [closed, open] = [0, () => {}];
    const gate = new Promise<void>((r) => (open = r));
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
      const [g, w, m] = [
        new THREE.Group(),
        new THREE.Group(),
        new THREE.Mesh(
          new THREE.BoxGeometry(),
          new THREE.MeshBasicMaterial({
            map: new THREE.Texture({ close: () => (closed += 1) } as never),
          }),
        ),
      ];
      return (
        w.position.set(1, 2, 3),
        Object.assign(m.userData, { ashfoxRole: 'interior_props' }),
        w.add(m),
        g.add(w),
        { scene: g, animations: [] } as never
      );
    };
    const rt = createAshfoxRuntime({
      scene: new THREE.Scene(),
      fetchFn: async () => new Response(JSON.stringify(manifest)),
      loader: {
        loadAsync: async (u: string) => (
          loads.push(u),
          u.includes('late.glb') && (await gate),
          mk()
        ),
      },
    });
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    try {
      mv(cam, 0);
      const w = await rt.loadWorld('https://cdn.example/w/r.world.json', {
        camera: cam,
        streamSidecars: false,
        enableAtmosphere: false,
        structures: { hall: '/s/hall.glb', late: '/s/late.glb' },
      });
      const halls = () => loads.filter((u) => u.includes('hall.glb')).length;
      assert.equal(loads.length, 0);
      await w.streamAround(cam, 80);
      assert.deepEqual(
        [
          halls(),
          loads.some((u) => u.includes('late.glb')),
          w.root.getObjectByName('structure_a')?.children[0]?.position.toArray(),
        ],
        [1, false, [1, 2, 3]],
      );
      mv(cam, 300);
      const pending = w.streamAround(cam, 80);
      (mv(cam, 0), w.update(0.016, cam), open());
      await pending;
      assert.equal(w.root.getObjectByName('structure_c'), undefined);
      await w.streamAround([500, 2, 0], 10);
      assert.deepEqual(
        [w.root.getObjectByName('structure_a'), w.root.getObjectByName('structure_b')],
        [undefined, undefined],
      );
      await w.streamAround(cam, 80);
      assert.equal(halls(), 1);
      const [lod, root, par] = [createLodController(), new THREE.Group(), new THREE.Group()];
      root.userData.worldMeta = { quality: 'high' };
      [0, 1].forEach((t) => par.add(Object.assign(box(), { userData: { ashfoxTier: t } })));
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
      ((cam.position.x += 5),
        cam.updateMatrixWorld(true),
        lod.update(cam, { viewportHeightPx: 720 }));
      assert.ok(scans > s1);
    } finally {
      rt.dispose();
    }
    assert.ok(closed >= 1);
  })(),
);
