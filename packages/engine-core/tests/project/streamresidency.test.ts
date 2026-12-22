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
  const mk = (empty: boolean, onClose = () => closed++) => {
    if (empty) return { scene: new T.Group(), animations: [] } as never;
    const [g, w] = [new T.Group(), new T.Group()];
    const map = new T.Texture({ close: onClose } as never);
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
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  const cases = [
    ['join', [10, 0, 0], 0, [false, 1, 0, 1, 1], 1],
    ['cancel', [10, 0, 0], 0, [0, 1, 1, 2], 2],
    ['reload', [10, 0, 0], 0, [1, 1, 0], 1],
    ['overlap', [10, 0, 64], 1, [1, 1], 1],
    ['cam', [10, 0, 0], 0, [1, 1], 1],
    ['dispose', [10, 0, 0], 0, [0, 1], 1],
    ['fail', [-20, 0, 0], 0, [4, 1, 0, 2, 2], 6],
    ['rej', [-20, 0, 0], 0, [4, 0, 0, 2, 2], 5],
  ] as const;
  for (const [m, pos, z9, want, endCl] of cases) {
    const err = m === 'fail' || m === 'rej';
    let [cl, go, s2, openA, arm, inf, maxInf] = [0, () => {}, false, () => {}, err, 0, 0];
    let failTex: T.Texture | undefined;
    const [ls, gt] = [[] as string[], new Promise<void>((r) => (go = r))];
    const gtA = new Promise<void>((r) => (openA = r));
    const chunks = z9
      ? [
          { cx: 8, cz: 8 },
          { cx: 8, cz: 9 },
        ]
      : [{ cx: 8, cz: 8 }];
    const placements = err
      ? [
          ...['a', 'a2'].map((alias) => ({
            structure: 'a',
            alias,
            position: [...pos],
            facingDeg: 0,
          })),
          { structure: 'b', alias: 'b', position: [20, 0, 0], facingDeg: 0 },
          ...[0, 1, 2, 3].map((i) => ({
            structure: `n${i}`,
            alias: `n${i}`,
            position: [150, 0, 0],
            facingDeg: 0,
          })),
        ]
      : [{ structure: 'd', alias: 'd', position: [...pos], facingDeg: 0 }];
    const fetch = async () =>
      new Response(JSON.stringify({ ...mf, chunks, settlements: [{ placements }] }));
    const ld = {
      loadAsync: async (u: string) => {
        const isGlb = !u.includes('c_8_');
        (ls.push(u), isGlb && (maxInf = Math.max(maxInf, ++inf)));
        try {
          if (err ? /\/(b|n\d)\.glb/.test(u) : u.includes('d.glb')) await gt;
          else if (err && u.includes('/a.glb') && arm && (await gtA, m === 'rej'))
            throw new Error('net');
          const tpl = mk(!isGlb, () => cl++);
          if (m === 'fail' && arm && u.includes('/a.glb'))
            failTex = (
              ((tpl as { scene: T.Group }).scene.children[0]!.children[0] as T.Mesh)
                .material as T.MeshStandardMaterial
            ).map!;
          return tpl;
        } finally {
          if (isGlb) inf -= 1;
        }
      },
    };
    const c = new T.PerspectiveCamera(50, 1, 0.1, 1000);
    const look = (x: number) => (
      c.position.set(x, 2, 20),
      c.lookAt(x, 2, 0),
      c.updateMatrixWorld(true)
    );
    const renderer =
      m === 'fail'
        ? ({
            initTexture: (t: T.Texture) => {
              if (arm && t === failTex) throw new Error('gl');
            },
          } as never)
        : undefined;
    const cr = createAshfoxRuntime({ scene: new T.Scene(), fetchFn: fetch, loader: ld, renderer });
    const cw = await cr.loadWorld('https://cdn.example/w/r.world.json', {
      camera: (look(500), c),
      streamSidecars: false,
      enableAtmosphere: false,
      structures: err
        ? {
            a: '/s/a.glb',
            b: '/s/b.glb',
            n0: '/s/n0.glb',
            n1: '/s/n1.glb',
            n2: '/s/n2.glb',
            n3: '/s/n3.glb',
          }
        : { d: '/s/d.glb' },
    });
    const cnt = (n = 'structure_d') =>
      cw.root.children.flatMap((g) => g.children).filter((o) => o.name.startsWith(n)).length;
    const [dc, out] = [() => ls.filter((u) => u.includes('d.glb')).length, [] as unknown[]];
    try {
      if (err) {
        (look(0), cw.update(0.016, c), await tick(), openA(), await tick());
        const [cl0, a0] = [cl, cnt('structure_a')];
        (look(100), cw.update(0.016, c), await tick(), out.push(maxInf, cl0, a0));
        (go(), await tick(), (arm = false), look(0), await cw.streamAround(c, 80));
        (out.push(ls.filter((u) => u.includes('/a.glb')).length, cnt('structure_a')),
          assert.deepEqual(out, want, m));
        continue;
      }
      const p1 = m === 'cam' ? (look(10), cw.streamAround(c, 80)) : cw.loadChunk(8, 8);
      if (m === 'cam' || m === 'overlap') {
        const p2 = cw.loadChunk(8, m === 'cam' ? 8 : 9);
        (await tick(),
          cw.unloadChunk(8, 8),
          cw.unloadChunk(8, 8),
          go(),
          await Promise.all([p1, p2]),
          out.push(dc(), cnt()));
      } else if (m === 'join') {
        await tick();
        const p2 = cw.loadChunk(8, 8).then(() => (s2 = true));
        (await tick(),
          out.push(s2, dc(), cnt()),
          go(),
          await Promise.all([p1, p2]),
          out.push(dc(), cnt()));
      } else if (m === 'reload') {
        (await tick(), cw.unloadChunk(8, 8));
        const p2 = cw.loadChunk(8, 8);
        (await tick(), go(), await Promise.all([p1, p2]), out.push(dc(), cnt(), cl));
      } else {
        (await tick(),
          m === 'cancel' ? (cw.unloadChunk(8, 8), cw.unloadChunk(8, 8)) : cw.dispose(),
          go(),
          await p1,
          await tick(),
          out.push(cnt(), cl));
        if (m === 'cancel') (await cw.loadChunk(8, 8), out.push(cnt(), dc()));
      }
      assert.deepEqual(out, want, m);
    } finally {
      cr.dispose();
    }
    assert.equal(cl, endCl, m);
  }
};
registerTest(run());
