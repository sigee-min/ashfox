import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlatform, viewerModule } from './platform.fixtures.mjs';
import { META, STRINGS, LAYOUT, UNITS } from './kitcore.fixtures.mjs';

/**
 * Demo runtime authorities: the sky owns time-of-day easing (dt based, converges after a
 * jump), the shared GLB fetch aborts per caller, a recycled pooled VFX ignores its previous
 * owner, the kit measures LOD from the active render camera and `game.timeScale` is the one
 * slow-motion clock for fixed systems, shots, physics and VFX.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const k = (f) => viewerModule('kit', f);
const { P, cleanup } = await loadPlatform(
  'runtime',
  `
  export * as KIT from ${k('index.js')};
  export { createClock } from ${k('flow/clock.js')};
  export { createSky, resolveSkyStage, stagesOf } from ${viewerModule('platform', 'sky.js')};
  export { createGraphics } from ${viewerModule('platform', 'graphics.js')};
  export { fetchGlbBuffer } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/cache.js'))};
`,
);
after(cleanup);
const { KIT, THREE } = P;
const DT = 1 / 60;

// ---------------------------------------------------------------- #R5-15 sky easing

const easedSky = (hz, secs) => {
  const sky = P.createSky({ atmosphere: { setStage: () => true } });
  sky.setTime(0.5);
  sky.setTime(0.7, { ease: 0.5 });
  for (let i = 0; i < Math.round(secs * hz); i += 1) sky.tick(1 / hz);
  return sky.getState();
};

test('sky: a time-of-day jump eases on tick until it fully resolves', () => {
  const dusk = P.resolveSkyStage(P.stagesOf(null), 0.7);
  const done = easedSky(60, 6);
  assert.equal(done.easing, false, 'easing converged without another setTime');
  assert.deepEqual(done.stage, dusk, 'the applied stage is the target stage');
  const part = easedSky(60, 0.25);
  assert.equal(part.easing, true);
  assert.notDeepEqual(part.stage, dusk);
});

test('sky: easing speed is frame-rate independent', () => {
  const a = easedSky(60, 0.5).stage.sunElevationDeg;
  const b = easedSky(144, 0.5).stage.sunElevationDeg;
  assert.ok(Math.abs(a - b) < 0.01, `${a} vs ${b}`);
});

test('clock: ticks the sky every frame and passes the override ease through', () => {
  const calls = [];
  const sky = {
    setTime: (t, o) => calls.push(['set', t, o.ease]),
    tick: (dt) => calls.push(['tick', dt]),
  };
  const K = { flow: { def: () => ({ tod: 0.8 }), time: 0 }, svc: { sky }, on: () => () => {} };
  K.emit = () => {};
  const clock = P.createClock(K, { ease: 0.4 });
  clock.frame(DT);
  clock.frame(DT);
  clock.to(0.9, { ease: 2 });
  clock.frame(DT);
  clock.frame(DT);
  assert.deepEqual(calls, [
    ['set', 0.8, 0],
    ['tick', DT],
    ['tick', DT],
    ['set', 0.9, 2],
    ['tick', DT],
    ['tick', DT],
  ]);
});

// ---------------------------------------------------------------- #R5-16 shared GLB fetch

const stubFetch = () => {
  const seen = [];
  globalThis.fetch = (src, { signal }) =>
    new Promise((resolve, reject) => {
      const entry = { src, signal, resolve };
      seen.push(entry);
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      entry.finish = () =>
        resolve({
          ok: true,
          body: null,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(4),
        });
    });
  return seen;
};

test('cache: one caller aborting does not cancel the shared fetch for the others', async () => {
  const seen = stubFetch();
  const a = new AbortController();
  const b = new AbortController();
  const pa = P.fetchGlbBuffer('/x.glb', { signal: a.signal });
  const pb = P.fetchGlbBuffer('/x.glb', { signal: b.signal });
  assert.equal(seen.length, 1, 'deduped');
  a.abort();
  await assert.rejects(pa, { name: 'AbortError' });
  assert.equal(seen[0].signal.aborted, false, 'shared fetch keeps running');
  seen[0].finish();
  assert.equal((await pb).byteLength, 4);
});

test('cache: the shared fetch aborts once every caller aborted', async () => {
  const seen = stubFetch();
  const a = new AbortController();
  const b = new AbortController();
  const pa = P.fetchGlbBuffer('/y.glb', { signal: a.signal });
  const pb = P.fetchGlbBuffer('/y.glb', { signal: b.signal });
  a.abort();
  b.abort();
  await assert.rejects(pa, { name: 'AbortError' });
  await assert.rejects(pb, { name: 'AbortError' });
  assert.equal(seen[0].signal.aborted, true);
  const pc = P.fetchGlbBuffer('/y.glb', {});
  assert.equal(seen.length, 2, 'a later call starts a fresh fetch');
  seen[1].finish();
  assert.equal((await pc).byteLength, 4);
});

test('viewer: only an own aborted signal silences a load or game start failure', () => {
  const viewer = readFileSync(path.join(repoRoot, 'scripts/landing/viewer.js'), 'utf8');
  assert.ok(!/err\?\.name === 'AbortError'/.test(viewer));
});

// ---------------------------------------------------------------- #R5-17 pooled VFX

test('vfx: a recycled pooled instance ignores its previous owner', () => {
  const template = { scene: new THREE.Group(), animations: [] };
  const assets = { template: () => template };
  const g = P.createGraphics({ scene: new THREE.Scene(), assets });
  const handles = [];
  for (let i = 0; i < 33; i += 1) handles.push(g.spawnVfx('trail', { loop: true }));
  const [stale] = handles;
  const fresh = handles[32];
  assert.equal(stale.alive, false, 'the oldest handle was recycled');
  assert.equal('object' in fresh, false, 'the pooled Object3D is not exposed');
  assert.equal(fresh.setRotation([0, 0.5, 0]), true);
  assert.equal(stale.setRotation([1.234, 0, 0]), false);
  const rotated = g.root.children.filter((o) => o.rotation.x === 1.234);
  assert.equal(rotated.length, 0, 'the stale owner did not steer the new effect');
  stale.stop();
  assert.equal(fresh.alive, true, 'a stale stop does not release the new owner');
});

// ---------------------------------------------------------------- kit boot

const kitSpec = (over = {}) => ({
  meta: META,
  strings: STRINGS,
  sim: { rng: 'legacy', move: 'inline' },
  modules: ['body', 'anim', 'health', 'factions', 'combat'],
  tables: { units: { _biped: UNITS._biped, captain: UNITS.captain } },
  layout: LAYOUT,
  hero: { arch: 'captain', at: 'layout.playerSpawn' },
  ...over,
});
const bootKit = (spec, ctx = {}, game = P.createGame({ seed: 4 })) => {
  KIT.defineGame(spec).setup(game, { lang: 'en', ...ctx });
  game.start();
  return { game, K: game.kit };
};

// ---------------------------------------------------------------- #R5-18 render camera

test('kit: LOD reads the active render camera, not the follow camera', () => {
  const follow = new THREE.PerspectiveCamera();
  const director = new THREE.PerspectiveCamera();
  let useDirector = true;
  const { K } = bootKit(kitSpec(), {
    camera: follow,
    renderCamera: () => (useDirector ? director : follow),
  });
  assert.equal(K.svc.renderCamera(), director);
  useDirector = false;
  assert.equal(K.svc.renderCamera(), follow);
  assert.equal(K.svc.camera, follow, 'aim keeps the follow camera');
  const render = readFileSync(path.join(repoRoot, 'showcase/demo/kit/body/render.js'), 'utf8');
  assert.match(render, /K\.svc\.renderCamera\(\)/);
  const session = readFileSync(path.join(repoRoot, 'showcase/demo/platform/session.js'), 'utf8');
  assert.match(session, /renderCamera: \(\) => svc\.cams\.active\(\)/);
});

// ---------------------------------------------------------------- #R5-19 one time scale

test('timeScale: fixed systems, physics and shots all step on the one sim clock', () => {
  const stepped = [];
  const physics = { step: (dt) => stepped.push(dt) };
  const seen = { sim: [], real: [] };
  const spec = kitSpec({
    modules: ['body', 'anim', 'health', 'factions', 'combat', 'shots'],
    tables: {
      units: { _biped: UNITS._biped, captain: UNITS.captain },
      shots: { arrow: { mode: 'ray', speed: 30, gravity: false, damage: 1, radius: 0.1 } },
    },
    plugins: {
      systems: [
        { id: 'probe_sim', phase: 'act', run: (K, l, dt) => seen.sim.push(dt) },
        { id: 'probe_real', phase: 'act', realtime: true, run: (K, l, dt) => seen.real.push(dt) },
      ],
    },
  });
  const travel = (scale) => {
    stepped.length = 0;
    seen.sim.length = 0;
    seen.real.length = 0;
    const { K, game } = bootKit(spec, {}, P.createGame({ seed: 4, physics }));
    K.timeScale = scale;
    const p = K.units.player;
    const shot = K.shots.fire('arrow', p, [p.position.x, 5, p.position.z], [0, 0, -30]);
    const z0 = shot.position.z;
    for (let i = 0; i < 30; i += 1) game.stepOnce();
    return { dz: z0 - shot.position.z, dt: K.dt, game };
  };
  const full = travel(1);
  const slow = travel(0.3);
  assert.ok(Math.abs(slow.dz / full.dz - 0.3) < 1e-9, `shot travel ${slow.dz} vs ${full.dz}`);
  const game = slow.game;
  assert.ok(Math.abs(slow.dt - game.dt * 0.3) < 1e-12, 'K.dt reads game.timeScale');
  assert.ok(
    stepped.every((dt) => Math.abs(dt - game.dt * 0.3) < 1e-12),
    'physics is scaled',
  );
  assert.ok(
    seen.sim.every((dt) => Math.abs(dt - game.dt * 0.3) < 1e-12),
    'run dt is scaled',
  );
  assert.ok(
    seen.real.every((dt) => dt === game.dt),
    'realtime systems keep the raw tick',
  );
  assert.equal(game.timeScale, 0.3, 'K.timeScale is stored on the game');
  const session = readFileSync(path.join(repoRoot, 'showcase/demo/platform/session.js'), 'utf8');
  assert.match(session, /frameUpdate\?\.\(dt \* run\.game\.speed \* run\.game\.timeScale\)/);
});
