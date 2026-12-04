import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlatform, viewerModule } from './platform.fixtures.mjs';

/**
 * Node tests for the P1 platform-core deltas of the gameplay kit: rng.derive, game error
 * reporting, physics query counters, input bindings and scripted intents, the rig pool,
 * crowd proxies, graphics null objects, the time-of-day sky and the audio voice cap.
 */

const m = (file) => viewerModule('platform', file);
const { P, RAPIER, cleanup } = await loadPlatform(
  'platcore',
  `
    export { createInput, createScriptedInput, resolveBindings, ACTIONS } from ${m('input.js')};
    export { createGraphics } from ${m('graphics.js')};
    export { createRigPool, NULL_RIG_POOL } from ${m('rigpool.js')};
    export { createCrowd, NULL_CROWD_PROXY } from ${m('crowd.js')};
    export { createSky, createNullSky, resolveSkyStage, stagesOf, SKY_PRESETS } from ${m('sky.js')};
    export { createAudio, createVoiceCap, VOICE_CAP } from ${m('audio.js')};
  `,
);
after(cleanup);
const { THREE, LAYER } = P;

const silenced = (fn) => {
  const { warn } = console;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
};

// ---------------------------------------------------------------- rng.derive

test('rng.derive never draws from the parent and is order independent', () => {
  const a = P.createRng(99);
  const b = P.createRng(99);
  a.derive('ai');
  a.derive('spawn');
  assert.equal(a.next(), b.next(), 'derive does not advance the parent');

  const first = P.createRng(5);
  const second = P.createRng(5);
  const ai1 = first.derive('ai');
  first.derive('loot');
  first.next();
  const loot2 = second.derive('loot');
  const ai2 = second.derive('ai');
  const seq = (r) => Array.from({ length: 8 }, () => r.next());
  assert.deepEqual(seq(ai1), seq(ai2), "derive('ai') is stable across install orders");
  assert.deepEqual(seq(first.derive('loot')), seq(loot2));
  assert.notDeepEqual(seq(P.createRng(5).derive('ai')), seq(P.createRng(5).derive('loot')));
  assert.notDeepEqual(seq(P.createRng(5).derive('ai')), seq(P.createRng(6).derive('ai')));
  assert.equal(typeof ai1.derive, 'function', 'derived streams can derive again');
});

// ---------------------------------------------------------------- game errors

test('game counts listener, timer and system failures and emits error once', () => {
  const game = P.createGame({ seed: 1 });
  const seen = [];
  game.on('error', (info) => seen.push([info.where, info.name, info.err.message]));
  game.on('error', () => {
    throw new Error('error listener fails');
  });
  game.on('boom', () => {
    throw new Error('listener');
  });
  game.after(0.01, () => {
    throw new Error('timer');
  });
  game.start();
  silenced(() => {
    game.emit('boom');
    game.emit('boom');
    game.advance(1 / 30);
  });
  // 2 listener + 1 timer failures, each plus its failing 'error' listener (counted, not re-emitted).
  assert.equal(game.errors, 6);
  assert.deepEqual(seen, [
    ['listener', 'boom', 'listener'],
    ['listener', 'boom', 'listener'],
    ['timer', 'timer', 'timer'],
  ]);

  const g2 = P.createGame({ seed: 1 });
  const where = [];
  g2.on('error', (info) => where.push(`${info.where}:${info.name}`));
  g2.addSystem({
    name: 'bad',
    fixedUpdate: () => {
      throw new Error('sys');
    },
  });
  g2.start();
  assert.throws(() => g2.stepOnce(), /sys/, 'system throws keep propagating');
  assert.equal(g2.errors, 1);
  assert.deepEqual(where, ['system:bad']);
  const g3 = P.createGame({ seed: 1 });
  g3.addSystem({
    order: 4,
    frameUpdate: () => {
      throw new Error('frame');
    },
  });
  g3.start();
  assert.throws(() => g3.advance(1 / 60), /frame/);
  assert.equal(g3.errors, 1);
});

test('null graphics of createGame exposes null rigs and crowd', () => {
  const game = P.createGame();
  assert.equal(game.graphics.rigs.acquire('x'), null);
  assert.equal(game.graphics.rigs.prewarm('x', 4), 0);
  assert.equal(game.graphics.crowd('x').alloc(), -1);
  assert.doesNotThrow(() => game.graphics.setShadow({}, true));
  const ng = P.createNullGraphics();
  assert.equal(ng.rigs.acquire('x'), null);
  assert.equal(ng.crowd('x', 4).alloc(), -1);
  assert.doesNotThrow(() => ng.setShadow(new THREE.Group(), false));
});

// ---------------------------------------------------------------- physics stats

test('physics.stats counts KCC moves, rays and overlaps per step with a peak', () => {
  const physics = P.createPhysics(RAPIER);
  physics.addStaticBox({ center: [0, -0.5, 0], half: [20, 0.5, 20], layer: LAYER.TERRAIN });
  const ch = physics.addKinematicCapsule({ position: [0, 0.1, 0], radius: 0.4, height: 1.8 });
  physics.updateQueries();
  const s = physics.stats;
  assert.deepEqual({ ...s }, { kccMoves: 0, rays: 0, overlaps: 0, last: s.last, peak: s.peak });
  physics.moveCharacter(ch, [0.1, 0, 0]);
  physics.moveCharacter(ch, [0.1, 0, 0]);
  physics.raycast([0, 5, 0], [0, -1, 0], 10);
  assert.ok(Number.isFinite(physics.groundHeight(1, 1)));
  physics.overlapSphere([0, 1, 0], 1);
  assert.equal(s.kccMoves, 2);
  assert.equal(s.rays, 2, 'groundHeight counts as one ray');
  assert.equal(s.overlaps, 1);
  physics.step(1 / 60);
  assert.deepEqual([s.kccMoves, s.rays, s.overlaps], [0, 0, 0], 'reset at the start of step');
  assert.deepEqual(s.last, { kccMoves: 2, rays: 2, overlaps: 1 });
  physics.moveCharacter(ch, [0.1, 0, 0]);
  physics.step(1 / 60);
  assert.deepEqual(s.last, { kccMoves: 1, rays: 0, overlaps: 0 });
  assert.deepEqual(s.peak, { kccMoves: 2, rays: 2, overlaps: 1 });
  physics.resetPeak();
  physics.step(1 / 60);
  assert.deepEqual(s.peak, { kccMoves: 0, rays: 0, overlaps: 0 });
  physics.dispose();
});

// ---------------------------------------------------------------- input

const SELLSWORD_BINDINGS = {
  keys: {
    KeyE: 'interact',
    KeyQ: 'command',
    KeyR: 'rally',
    Tab: 'roster',
    Digit1: 'order1',
    Digit2: 'order2',
  },
  pad: { 2: 'interact', 4: 'command', 3: 'rally' },
  held: ['command'],
};

test('resolveBindings merges game bindings over the defaults', () => {
  const map = P.resolveBindings(SELLSWORD_BINDINGS);
  assert.equal(map.keys.KeyE, 'interact');
  assert.equal(map.keys.KeyJ, 'attack', 'defaults survive');
  for (const a of P.ACTIONS) assert.ok(map.actions.includes(a));
  for (const a of ['interact', 'command', 'rally', 'roster', 'order1']) {
    assert.ok(map.actions.includes(a), a);
  }
  assert.ok(map.held.includes('command') && map.held.includes('sprint'));
  const pad = Object.fromEntries(map.pad.map(([i, a]) => [`${i}:${a}`, true]));
  assert.ok(pad['2:interact'] && pad['4:command'] && pad['3:rally'] && pad['7:attack']);
  assert.ok(!pad['2:attack'] && !pad['4:sprint'], 'bound pad indices replace defaults');
  assert.deepEqual(P.resolveBindings().actions, [...P.ACTIONS]);
});

test('createInput honours bindings for edges and held state', () => {
  const prevWin = globalThis.window;
  const win = new EventTarget();
  globalThis.window = win;
  const key = (type, code, repeat = false) => {
    const e = new Event(type, { cancelable: true });
    Object.assign(e, { code, repeat, metaKey: false, ctrlKey: false, altKey: false });
    win.dispatchEvent(e);
  };
  try {
    const input = P.createInput({ bindings: SELLSWORD_BINDINGS });
    assert.ok(input.actions.includes('interact'));
    assert.equal(input.state.command, false);
    assert.deepEqual(input.takeIntents(), []);
    key('keydown', 'KeyE');
    key('keydown', 'KeyQ');
    assert.ok(input.pressed('interact'));
    assert.ok(input.pressed('command'));
    assert.equal(input.state.command, true, 'held binding is readable');
    assert.equal(input.state.interact, undefined, 'non-held bindings are edges only');
    key('keyup', 'KeyQ');
    assert.equal(input.state.command, false);
    input.consume();
    key('keydown', 'KeyJ');
    assert.ok(input.pressed('attack'), 'default keys still work');
    input.dispose();
    const plain = P.createInput({});
    key('keydown', 'KeyE');
    assert.equal(plain.pressed('interact'), false, 'unbound by default');
    plain.dispose();
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('scripted input accepts any action and carries one-shot intents', () => {
  const input = P.createScriptedInput([
    { press: ['interact'], intents: [{ kind: 'hire', payload: { id: 'archers' } }] },
    { command: true, intents: [{ kind: 'order', payload: 2 }] },
  ]);
  input.poll();
  assert.ok(input.pressed('interact'));
  assert.ok(input.actions.includes('interact'));
  assert.deepEqual(input.takeIntents(), [{ kind: 'hire', payload: { id: 'archers' } }]);
  assert.deepEqual(input.takeIntents(), [], 'takeIntents clears');
  input.consume();
  input.poll();
  assert.equal(input.state.command, true);
  assert.ok(input.pressed('command'), 'held flip raises an edge');
  input.poll();
  assert.equal(input.state.command, true, 'held state repeats past the end');
  assert.deepEqual(input.takeIntents(), [{ kind: 'order', payload: 2 }], 'intents never repeat');
  input.set({ intents: [{ kind: 'bell' }, { nope: 1 }] });
  assert.deepEqual(input.takeIntents(), [{ kind: 'bell' }]);
  input.reset();
  assert.equal(input.state.command, false, 'reset clears bound held actions');
});

// ---------------------------------------------------------------- rig pool and crowd

const fakeAssets = (ids) => {
  const make = () => {
    const scene = new THREE.Group();
    const lod = new THREE.Group();
    lod.name = 'unit_LOD0';
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshStandardMaterial());
    mesh.position.y = 1;
    lod.add(mesh);
    scene.add(lod);
    return { scene, animations: [] };
  };
  const templates = Object.fromEntries(ids.map((id) => [id, make()]));
  return {
    has: (kind, id) => kind === 'models' && Boolean(templates[id]),
    template: (kind, id) => (kind === 'models' ? templates[id] || null : null),
  };
};

test('rig pool prewarms, reuses, resets and releases rigs', () => {
  const root = new THREE.Group();
  const pool = P.createRigPool({ assets: fakeAssets(['raider']), root });
  assert.equal(pool.prewarm('raider', 3), 3);
  assert.equal(pool.prewarm('raider', 2), 3, 'prewarm never shrinks');
  assert.equal(root.children.length, 3);
  assert.ok(root.children.every((o) => o.visible === false));
  const rig = pool.acquire('raider', { castShadow: false });
  assert.ok(rig && rig.object.visible);
  let shadows = 0;
  rig.object.traverse((o) => (shadows += o.isMesh && o.castShadow ? 1 : 0));
  assert.equal(shadows, 0, 'castShadow applied on acquire');
  rig.object.position.set(4, 5, 6);
  assert.deepEqual(pool.stats(), { raider: { live: 1, free: 2 } });
  pool.release(rig);
  pool.release(rig);
  assert.deepEqual(pool.stats(), { raider: { live: 0, free: 3 } }, 'double release is safe');
  assert.equal(rig.object.visible, false);
  const again = pool.acquire('raider');
  assert.equal(again.object.position.x, 0, 'transform reset');
  assert.equal(pool.acquire('missing'), null);
  pool.dispose();
  assert.equal(root.children.length, 0, 'dispose removes every rig');
  assert.equal(pool.acquire('raider'), null);
});

test('crowd proxies allocate instances, flush counts and fall back to a null proxy', () => {
  const root = new THREE.Group();
  const crowd = P.createCrowd({ assets: fakeAssets(['raider']), root });
  const proxy = crowd.proxy('raider', 3);
  assert.equal(crowd.proxy('raider', 99), proxy, 'one proxy per model');
  assert.equal(root.children.length, 1, 'one InstancedMesh per LOD0 mesh');
  const mesh = root.children[0];
  assert.ok(mesh.isInstancedMesh && !mesh.castShadow);
  const ids = [proxy.alloc(), proxy.alloc(), proxy.alloc()];
  assert.deepEqual(ids, [0, 1, 2]);
  assert.equal(proxy.alloc(), -1, 'cap reached');
  proxy.set(1, 10, 0, -5, Math.PI / 2, 1);
  crowd.frameUpdate(1 / 60);
  assert.equal(mesh.count, 3);
  const m4 = new THREE.Matrix4();
  mesh.getMatrixAt(1, m4);
  const p = new THREE.Vector3().setFromMatrixPosition(m4);
  assert.deepEqual(
    p.toArray().map((v) => Math.round(v * 1000) / 1000),
    [10, 1, -5],
  );
  proxy.hide(1);
  mesh.getMatrixAt(1, m4);
  assert.equal(m4.elements[0], 0, 'hidden instances are zero-scaled');
  proxy.free(2);
  crowd.frameUpdate(1 / 60);
  assert.equal(mesh.count, 2);
  assert.equal(proxy.alloc(), 2, 'freed slot is reused');
  assert.equal(crowd.proxy('missing'), P.NULL_CROWD_PROXY);
  assert.deepEqual(crowd.stats(), { raider: { live: 3, cap: 3 }, missing: { live: 0, cap: 0 } });
  crowd.dispose();
  assert.equal(root.children.length, 0);
});

test('graphics exposes rigs, crowd and setShadow', () => {
  const scene = new THREE.Scene();
  const g = P.createGraphics({ scene, assets: fakeAssets(['raider']) });
  const rig = g.rigs.acquire('raider');
  assert.equal(rig.object.parent, g.root);
  g.setShadow(rig.object, false);
  rig.object.traverse((o) => o.isMesh && assert.equal(o.castShadow, false));
  const proxy = g.crowd('raider', 8);
  assert.equal(proxy.alloc(), 0);
  g.frameUpdate(1 / 60);
  assert.deepEqual(g.getStats().rigs, { raider: { live: 1, free: 0 } });
  g.dispose();
  assert.equal(scene.children.length, 0);
});

// ---------------------------------------------------------------- sky

test('sky resolves stages over the day and drives atmosphere.setStage', () => {
  const stages = P.stagesOf(null);
  assert.equal(P.resolveSkyStage(stages, 0.5).skyColor, stages.noon.skyColor);
  assert.equal(P.resolveSkyStage(stages, 0).sunElevationDeg, stages.night.sunElevationDeg);
  assert.equal(P.resolveSkyStage(stages, 1.27).skyColor, stages.dawn.skyColor, 'wraps');
  const mid = P.resolveSkyStage(stages, 0.6);
  assert.ok(mid.sunElevationDeg < 58 && mid.sunElevationDeg > 14);
  const manifest = { worldState: { timeStages: [{ stage: 'noon', skyColor: '#010203' }] } };
  assert.equal(P.stagesOf(manifest).noon.skyColor, '#010203');
  assert.equal(P.stagesOf(manifest).noon.fogDensity, stages.noon.fogDensity, 'field defaults');

  const calls = [];
  const atmosphere = { setStage: (stage, opts) => (calls.push([stage, opts]), true) };
  const sky = P.createSky({ atmosphere, manifest });
  assert.equal(sky.setTime(0.5), true);
  assert.equal(calls[0][0].skyColor, '#010203');
  assert.equal(calls[0][1].bake, true, 'first apply bakes');
  sky.setTime(0.51);
  assert.equal(calls[1][1].bake, false, 'small steps do not re-bake');
  sky.setTime(0.56);
  assert.equal(calls[2][1].bake, true);
  sky.setTime(0.1, { ease: 0.5 });
  const eased = sky.getState().stage;
  assert.ok(eased.sunElevationDeg > 0, 'ease keeps the previous stage until ticked');
  assert.equal(sky.preset('dusk'), true);
  assert.equal(sky.getState().preset, 'dusk');
  assert.equal(sky.preset('bogus'), false);
  assert.equal(sky.setTime(Number.NaN), false);
  assert.equal(P.createSky({}).setTime(0.3), false, 'no atmosphere is fine');

  const nul = P.createNullSky();
  nul.setTime(0.75, { ease: 0.5 });
  nul.preset('night');
  assert.deepEqual(nul.calls, [
    { op: 'setTime', t: 0.75, ease: 0.5 },
    { op: 'preset', name: 'night' },
  ]);
  assert.equal(nul.getState().preset, 'night');
  assert.equal(nul.getState().t, P.SKY_PRESETS.night);
});

// ---------------------------------------------------------------- audio voice cap

test('voice cap keeps the nearest positional voices', () => {
  const cap = P.createVoiceCap(3);
  const stopped = [];
  const src = (name) => ({ name, stop: () => stopped.push(name), onended: null });
  const voices = {};
  for (const [name, dist] of [
    ['a', 5],
    ['b', 30],
    ['c', 10],
  ]) {
    assert.equal(cap.admit(dist), true);
    voices[name] = src(name);
    cap.track(voices[name], dist);
  }
  assert.equal(cap.admit(40), false, 'farther than every live voice is dropped');
  assert.equal(cap.admit(8), true, 'nearer one replaces the farthest');
  assert.deepEqual(stopped, ['b']);
  cap.track(src('d'), 8);
  assert.equal(cap.size, 3);
  voices.a.onended();
  assert.equal(cap.size, 2, 'ended voices free their slot');
  cap.clear();
  assert.equal(cap.size, 0);
  assert.equal(P.VOICE_CAP, 12);
});

test('pausing keeps loop channels so resume restarts them', async () => {
  const started = [];
  const node = () => ({ connect: (n) => n ?? node(), gain: { value: 1 } });
  class FakeCtx {
    destination = {};
    currentTime = 0;
    createGain = () => node();
    createBufferSource = () => {
      const src = { ...node(), start: () => started.push(src.buffer), stop: () => {} };
      return src;
    };
    decodeAudioData = async () => 'music_buf';
    resume = async () => {};
    close = async () => {};
  }
  const saved = { ctx: globalThis.AudioContext, fetch: globalThis.fetch };
  globalThis.AudioContext = FakeCtx;
  globalThis.fetch = async () => ({ arrayBuffer: async () => new ArrayBuffer(1) });
  try {
    const audio = P.createAudio({ music: 'music.ogg' });
    audio.setMuted(false);
    await new Promise((r) => setTimeout(r, 0));
    audio.loop('music', 'music', 0.5);
    assert.deepEqual(started, ['music_buf']);
    audio.pauseLoops();
    audio.loop('music', 'music', 0.5);
    assert.equal(started.length, 1, 'the cached track is not requested again while paused');
    audio.loop('drums', 'music', 0.4);
    assert.equal(started.length, 1, 'a channel requested while paused stays silent');
    audio.resumeLoops();
    assert.equal(started.length, 3, 'resume restarts the paused loop and the new channel');
    audio.dispose();
  } finally {
    globalThis.AudioContext = saved.ctx;
    globalThis.fetch = saved.fetch;
  }
});
