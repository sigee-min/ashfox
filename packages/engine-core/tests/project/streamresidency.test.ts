import assert from 'node:assert/strict';
import * as T from 'three';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { registerTest } from '../support/pending';
import { WORLD_WIRE_FIXTURE as F } from './worldwirefix';

const run = async () => {
  const loads: string[] = [];
  let [closed, open] = [0, () => {}];
  const gate = new Promise<void>((r) => (open = r));
  const mf = { ...F, id: 'r', size: 1024, chunkSize: 64, chunksPerAxis: 16 };
  const sJson = `[{"placements":[{"structure":"h","alias":"a","position":[0,0,0],"facingDeg":0},{"structure":"h","alias":"b","position":[10,0,0],"facingDeg":0},{"structure":"l","alias":"c","position":[300,0,0],"facingDeg":0}]}]`;
  Object.assign(mf, { chunks: [{ cx: 8, cz: 8 }], settlements: JSON.parse(sJson) });
  const mk = (empty: boolean) => {
    if (empty) return { scene: new T.Group(), animations: [] } as never;
    const [g, w] = [new T.Group(), new T.Group()];
    const map = new T.Texture({ close: () => closed++ } as never);
    const m = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ map }));
    (g.position.set(5, 0, 0), w.position.set(1, 2, 3), w.add(m), g.add(w));
    m.userData.ashfoxRole = 'interior_props';
    return { scene: g, animations: [] } as never;
  };
  const fetchFn = async () => new Response(JSON.stringify(mf));
  const wait = (u: string) => (loads.push(u), u.includes('l.glb') ? gate : undefined);
  const loader = { loadAsync: async (u: string) => (await wait(u), mk(u.includes('c_8_8'))) };
  const rt = createAshfoxRuntime({ scene: new T.Scene(), fetchFn, loader });
  const cam = new T.PerspectiveCamera(50, 1, 0.1, 1000);
  const mv = (x: number) => (cam.position.set(x, 2, 20), cam.lookAt(x, 2, 0));
  const hc = (s = 'h.glb') => loads.filter((u) => u.includes(s)).length;
  const structures = { h: '/s/h.glb', l: '/s/l.glb' };
  const opts = { camera: cam, streamSidecars: false, enableAtmosphere: true, structures };
  try {
    (mv(0), cam.updateMatrixWorld(true));
    const w = await rt.loadWorld('https://cdn.example/w/r.world.json', opts);
    const obj = (n: string) => w.root.getObjectByName(`structure_${n}`);
    const has = (n: string) => Boolean(obj(n));
    const mat = () => (obj('a')?.children[0]?.children[0] as T.Mesh)?.material as T.Material;
    const obc0 = T.MeshStandardMaterial.prototype.onBeforeCompile;
    const got: unknown[] = [loads.length];
    await w.streamAround(cam, 80);
    got.push(hc(), hc('l.glb'), obj('a')?.children[0]?.position.toArray());
    got.push(mat()?.onBeforeCompile !== obc0);
    (mv(300), cam.updateMatrixWorld(true));
    const p = w.streamAround(cam, 80);
    (mv(0), cam.updateMatrixWorld(true), w.update(0.016, cam), open(), await p, got.push(has('c')));
    (await w.streamAround([114, 2, 3], 10), got.push(has('a'), has('b')));
    (await w.streamAround([500, 2, 0], 10), got.push(has('a') || has('b')));
    (await w.streamAround(cam, 80), got.push(hc()));
    (await w.loadChunk(8, 8), await w.streamAround([500, 2, 0], 10), got.push(has('a')));
    (w.unloadChunk(8, 8), await w.streamAround([500, 2, 0], 10), got.push(has('a')));
    assert.deepEqual(got, [0, 1, 0, [1, 2, 3], true, false, false, true, false, 1, true, false]);
  } finally {
    rt.dispose();
  }
  assert.ok(closed >= 1);
};
registerTest(run());
