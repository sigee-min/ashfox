import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { isFinitePos, loadPlatform, roundDeep, viewerModule } from './platform.fixtures.mjs';
import { bootKitGame } from './kit.harness.mjs';

/**
 * Node tests for the player layer of the landing viewer game platform (scripted input,
 * follow camera, null HUD) and headless runs of the playable siege game "Thornhold
 * Defence" on the gameplay kit: the hero FSM (move, sprint, cue-window melee, dodge
 * i-frames, stamina), the mage rally ability, the wave flow with an idle player, and seed
 * determinism. The golden runs live in games.test.mjs.
 */

const p = (file) => viewerModule('platform', file);
const k = (file) => viewerModule('kit', file);
const { P, RAPIER, cleanup } = await loadPlatform(
  'game',
  `
    export { createInput, createScriptedInput, ACTIONS } from ${p('input.js')};
    export { createFollowCamera } from ${p('follow.js')};
    export { createHud, createNullHud } from ${p('hud.js')};
    export { createNullWidgets } from ${p('widgets.js')};
    export { createNullSky } from ${p('sky.js')};
    export { getGameDef, listGames, GAMES } from ${viewerModule('games', 'index.js')};
    export * as KIT from ${k('index.js')};
    export { HERO } from ${k('hero/hero.js')};
  `,
);
after(cleanup);
const { THREE, LAYER, KIT, HERO } = P;
const SIEGE = P.getGameDef('thornhold_siege');
const T = SIEGE.spec.tables;
const HP = T.units.player.health.hp;

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);

// ---------------------------------------------------------------- input

test('input: scripted frames drive held state, edges and consume', () => {
  const input = P.createScriptedInput([
    { move: { x: 2, y: 2 }, look: { dx: 5, dy: -3 } },
    { attack: true },
    { attack: true, press: ['dodge'] },
    { attack: false, sprint: true },
  ]);
  assert.equal(input.pressed('attack'), false);
  input.poll();
  near(Math.hypot(input.state.move.x, input.state.move.y), 1, 1e-9, 'move is clamped');
  assert.equal(input.state.look.dx, 5);
  input.consume();
  assert.equal(input.state.look.dx, 0, 'consume clears look deltas');
  assert.equal(input.state.look.dy, 0);

  input.poll();
  assert.equal(input.state.attack, true);
  assert.equal(input.pressed('attack'), true, 'false -> true raises an edge');
  assert.equal(input.pressed('attack'), true, 'edges stay until consume');
  input.consume();
  assert.equal(input.pressed('attack'), false);

  input.poll();
  assert.equal(input.pressed('attack'), false, 'held attack is not a new edge');
  assert.equal(input.pressed('dodge'), true, 'explicit press raises an edge');
  input.consume();

  input.poll();
  assert.equal(input.state.attack, false);
  assert.equal(input.state.sprint, true);
  input.consume();
  input.poll();
  input.poll();
  assert.equal(input.state.sprint, true, 'the last frame held state repeats');
  assert.equal(input.pressed('dodge'), false, 'one-shot presses do not repeat');

  assert.equal(input.lock(), true);
  assert.equal(input.isLocked(), true);
  input.setEnabled(false);
  assert.equal(input.state.sprint, false, 'disabling clears the state');
  input.unlock();
  assert.equal(input.isLocked(), false);

  const fn = P.createScriptedInput((i) => (i === 2 ? { press: ['ability'] } : null));
  for (let i = 0; i < 3; i++) fn.poll();
  assert.equal(fn.pressed('ability'), true, 'function frames get the frame index');
  fn.dispose();
});

test('input: live input and HUD are inert without a DOM', () => {
  const input = P.createInput({ host: null });
  input.poll(1 / 60);
  assert.equal(input.pressed('attack'), false);
  assert.equal(input.isLocked(), false);
  input.setEnabled(false);
  input.dispose();
  const hud = P.createHud({ host: null, strings: {}, lang: 'en' });
  for (const name of ['update', 'toast', 'hitMarker', 'damageFlash', 'showMenu']) {
    assert.equal(typeof hud[name], 'function', `null hud has ${name}`);
  }
  hud.update({ hp: 1, hpMax: 2 });
  hud.showMenu('start', {});
  hud.dispose?.();
});

// ---------------------------------------------------------------- follow camera

const flatPhysics = () => {
  const physics = P.createPhysics(RAPIER);
  physics.addStaticBox({ center: [0, -0.5, 0], half: [60, 0.5, 60], layer: LAYER.TERRAIN });
  physics.updateQueries();
  return physics;
};

test('follow: look, pitch clamp, basis and shoulder framing', () => {
  const physics = flatPhysics();
  try {
    const follow = P.createFollowCamera({ physics, sampleHeight: () => 0 });
    const target = { id: 1, position: new THREE.Vector3(0, 0, 0), yaw: 0 };
    follow.setTarget(target);
    near(follow.yaw, 0, 1e-9, 'yaw snaps to the target yaw');
    const look = (dx, dy) => ({ state: { look: { dx, dy }, move: { x: 0, y: 0 }, zoom: 0 } });
    follow.update(1 / 60, look(0, 0));
    const cam = follow.camera;
    // Yaw 0 looks down -Z: the camera sits behind (+Z), above and right of the target.
    assert.ok(cam.position.z > 2.5, `camera behind target, z=${cam.position.z}`);
    assert.ok(cam.position.y > 1, `camera above ground, y=${cam.position.y}`);
    assert.ok(cam.position.x > 0.2, `right shoulder offset, x=${cam.position.x}`);
    const dir = cam.getWorldDirection(new THREE.Vector3());
    assert.ok(dir.z < -0.8, `camera looks forward (-Z), dir.z=${dir.z}`);

    const fwd = follow.basis(0, 1);
    near(fwd.x, 0, 1e-9, 'forward x');
    near(fwd.z, -1, 1e-9, 'forward z');
    const right = follow.basis(1, 0);
    near(right.x, 1, 1e-9, 'right x');

    follow.update(1 / 60, look(-200, 0));
    assert.ok(follow.yaw > 0.2, `mouse left turns yaw positive, yaw=${follow.yaw}`);
    const f2 = follow.forward();
    near(f2.x, -Math.sin(follow.yaw), 1e-9, 'forward follows yaw');

    follow.update(1 / 60, look(0, -100000));
    near(follow.pitch, (35 * Math.PI) / 180, 1e-6, 'pitch clamps at +35');
    follow.update(1 / 60, look(0, 100000));
    near(follow.pitch, (-55 * Math.PI) / 180, 1e-6, 'pitch clamps at -55');

    follow.shake(0.5);
    assert.ok(follow.getState().trauma > 0);
    follow.resize(800, 400);
    near(cam.aspect, 2, 1e-9, 'resize sets aspect');
  } finally {
    physics.dispose();
  }
});

test('follow: the pivot springs to the target and the arm stops at walls and ground', () => {
  const physics = flatPhysics();
  try {
    const follow = P.createFollowCamera({ physics, sampleHeight: () => 0 });
    const target = { id: 2, position: new THREE.Vector3(0, 0, 0), yaw: 0 };
    follow.setTarget(target);
    const idle = { state: { look: { dx: 0, dy: 0 }, move: { x: 0, y: 0 }, zoom: 0 } };
    follow.update(1 / 60, idle);
    const free = follow.camera.position.clone();

    // Critically damped: a teleport is followed smoothly, without overshoot.
    target.position.set(0, 0, -3);
    let minZ = Infinity;
    const zs = [];
    for (let i = 0; i < 120; i++) {
      follow.update(1 / 60, idle);
      zs.push(follow.camera.position.z);
      minZ = Math.min(minZ, follow.camera.position.z);
    }
    assert.ok(zs[0] > free.z - 1.5, 'no snap on a target move');
    near(zs[zs.length - 1], free.z - 3, 0.05, 'settles at the new offset');
    assert.ok(minZ > free.z - 3 - 0.05, `no overshoot, min z ${minZ}`);

    // A wall 2 m behind the shoulder pulls the camera in front of it.
    physics.addStaticBox({ center: [0, 2, -1], half: [5, 3, 0.2], layer: LAYER.STATIC });
    physics.updateQueries();
    for (let i = 0; i < 10; i++) follow.update(1 / 60, idle);
    assert.ok(follow.camera.position.z < -1.2, `camera stays in front of the wall`);
    assert.ok(follow.getState().arm < 4.2, `arm shortened to ${follow.getState().arm}`);

    // Looking steeply up (camera dips low) keeps the camera above the ground plus clearance.
    const lookUp = { state: { look: { dx: 0, dy: -100000 }, move: { x: 0, y: 0 }, zoom: 0 } };
    target.position.set(20, 0, 20);
    follow.setTarget(target);
    for (let i = 0; i < 30; i++) follow.update(1 / 60, i ? idle : lookUp);
    assert.ok(follow.camera.position.y >= 0.5 - 1e-6, `y=${follow.camera.position.y}`);
  } finally {
    physics.dispose();
  }
});

// ---------------------------------------------------------------- hero (headless siege)

// A clear patch of the test level, far from the line, the allies and the warren.
const ARENA = { x: 80, z: -20 };

// A horde punching bag: a goblin whose brain only holds still.
KIT.registerBrain('test_dummy', (cfg, K) => ({
  id: 'test_dummy',
  initial: 'idle',
  states: { idle: { update: (e, dt) => K.body.move(e, 0, 0, dt) } },
}));

const spawnDummy = (H, x, z, hp = 500) => {
  const e = H.K.units.spawn('goblin', { x, z });
  H.K.ai.attach(e, { id: 'test_dummy' });
  e.hp = hp;
  e.maxHp = hp;
  return e;
};

const place = (H, e, x, z) => H.K.body.teleport(e, { x, z });

const bootArena = async () => {
  const H = await bootKitGame(P, RAPIER, { id: 'thornhold_siege' });
  const K = H.K;
  const pl = K.units.player;
  assert.ok(pl, 'setup spawns the hero');
  assert.equal(H.follow.target, pl, 'the follow camera targets the hero');
  place(H, pl, ARENA.x, ARENA.z);
  H.frame();
  return { H, K, pl };
};

const frames = (H, n, each) => {
  for (let i = 0; i < n; i++) {
    each?.(i);
    H.frame();
  }
};

test('siege spec: kit game in siege compat mode with the archetype tables', () => {
  assert.equal(SIEGE.id, 'thornhold_siege');
  assert.equal(SIEGE.world, 'thornhold_basin');
  assert.deepEqual(SIEGE.spec.sim, {
    rng: 'legacy',
    move: 'inline',
    flowOrder: 'legacy',
  });
  for (const id of ['goblin', 'sapper', 'ranger', 'mage', 'player']) {
    assert.ok(T.units[id] && !T.units[id].abstract, `unit ${id}`);
  }
  assert.equal(T.units._biped.abstract, true);
  assert.equal(T.units.goblin.anim.walk, 'biped_walk', 'anim roles extend the biped base');
  assert.equal(T.abilities.call_burst.exec, 'delegate');
  assert.equal(T.flow.total, T.waves.sets.siege.length);
  assert.equal(SIEGE.strings.en.toastBreach, SIEGE.spec.strings.en.toastBreach);
});

test('hero: camera-relative walk, sprint drains stamina, regen after the delay', async () => {
  const { H, pl } = await bootArena();
  try {
    assert.equal(pl.machine.state, 'locomotion');
    assert.equal(pl.hp, HP);
    const fwd = H.follow.forward();
    const start = { x: pl.position.x, z: pl.position.z };
    H.input.set({ move: { x: 0, y: 1 } });
    frames(H, 60);
    const moved = { x: pl.position.x - start.x, z: pl.position.z - start.z };
    const dist = Math.hypot(moved.x, moved.z);
    assert.ok(dist > 2.5 && dist < HERO.walk + 0.1, `walked ${dist} m in 1 s`);
    assert.ok((moved.x * fwd.x + moved.z * fwd.z) / dist > 0.97, 'moves along the camera forward');
    near(Math.hypot(pl.move.x, pl.move.z), HERO.walk, 0.3, 'walk speed');
    const facing = { x: -Math.sin(pl.yaw), z: -Math.cos(pl.yaw) };
    assert.ok(facing.x * fwd.x + facing.z * fwd.z > 0.97, 'turns to face the move direction');
    assert.equal(pl.stamina, HERO.stamina, 'walking costs no stamina');

    H.input.set({ sprint: true });
    frames(H, 60);
    assert.ok(Math.hypot(pl.move.x, pl.move.z) > HERO.sprint - 0.5, 'sprint speed');
    near(pl.stamina, HERO.stamina - HERO.sprintDrain, 1, 'sprint drains 12/s');
    assert.ok(isFinitePos(pl.position));

    H.input.set({ sprint: false, move: { x: 0, y: 0 } });
    const drained = pl.stamina;
    frames(H, 30);
    near(pl.stamina, drained, 1e-9, 'no regen inside the delay');
    frames(H, 60);
    assert.ok(pl.stamina > drained + 5, `regenerates after ${HERO.staminaDelay} s`);
    frames(H, 60);
    assert.ok(Math.hypot(pl.move.x, pl.move.z) < 0.05, 'decelerates to a stop');
  } finally {
    H.dispose();
  }
});

test('hero: attack lands in the cue window, soft-locks, buffers a combo', async () => {
  const { H, K, pl } = await bootArena();
  try {
    // A foe 1.5 m to the hero's side: outside the 70 deg cone, inside the close lock.
    const side = { x: Math.cos(pl.yaw), z: -Math.sin(pl.yaw) };
    const dummy = spawnDummy(H, pl.position.x + side.x * 1.5, pl.position.z + side.z * 1.5);
    H.frame();
    const hp0 = dummy.hp;
    H.input.set({ press: ['attack'] });
    const t0 = H.game.time;
    H.frame();
    assert.equal(pl.machine.state, 'attack');
    let hitAt = null;
    let queued = false;
    for (let i = 0; i < 150 && (pl.machine.is('attack') || hitAt === null); i++) {
      if (hitAt === null && dummy.hp < hp0) hitAt = H.game.time - t0;
      if (!queued && hitAt !== null && pl.clip.t > pl.cue.to) {
        H.input.set({ press: ['attack'] });
        queued = true;
      }
      if (pl.combo >= 2) break;
      H.frame();
    }
    const cueAt = pl.cue.from / HERO.attack.rate;
    assert.ok(hitAt !== null, 'the swing hits the dummy');
    assert.ok(hitAt >= cueAt - 0.05 && hitAt <= cueAt + 0.15, `hit at ${hitAt}, cue at ${cueAt}`);
    near(hp0 - dummy.hp, HERO.attack.damage, 1e-6, 'one hit of cue damage');
    near(K.book.stats.dealt, HERO.attack.damage, 1e-6, 'damage dealt stat');
    const facing = { x: -Math.sin(pl.yaw), z: -Math.cos(pl.yaw) };
    assert.ok(facing.x * side.x + facing.z * side.z > 0.9, 'soft lock turned to the foe');
    assert.ok(H.hud.calls.hitMarker?.length >= 1, 'hit marker shown');
    assert.equal(pl.combo, 2, 'an attack pressed in recovery is buffered into a combo');
    assert.equal(pl.machine.state, 'attack');
    frames(H, 90);
    assert.equal(pl.machine.state, 'locomotion');
    near(hp0 - dummy.hp, HERO.attack.damage * 2, 1e-6, 'the buffered swing hits once more');

    // A foe 3 m behind is neither in the cone nor in close-lock range: the swing whiffs.
    const back = { x: Math.sin(pl.yaw), z: Math.cos(pl.yaw) };
    place(H, dummy, pl.position.x + back.x * 3, pl.position.z + back.z * 3);
    const hp1 = dummy.hp;
    H.input.set({ press: ['attack'] });
    frames(H, 70);
    assert.equal(dummy.hp, hp1, 'no damage outside reach and arc');
  } finally {
    H.dispose();
  }
});

test('hero: dodge costs stamina, its i-frames block damage, hits land after', async () => {
  const { H, K, pl } = await bootArena();
  try {
    const dummy = spawnDummy(H, pl.position.x + 4, pl.position.z + 4);
    const start = { x: pl.position.x, z: pl.position.z };
    H.input.set({ press: ['dodge'] });
    H.frame();
    assert.equal(pl.machine.state, 'dodge');
    near(pl.stamina, HERO.stamina - HERO.dodge.cost, 0.01, 'dodge stamina cost');
    assert.equal(K.health.hurt(pl, 30, { from: dummy, kind: 'melee' }), 0, 'i-frames');
    assert.equal(pl.hp, HP);
    frames(H, 60);
    assert.equal(pl.machine.state, 'locomotion', 'the roll ends');
    const rolled = Math.hypot(pl.position.x - start.x, pl.position.z - start.z);
    assert.ok(rolled > 1.5, `rolled ${rolled} m`);

    assert.equal(K.health.hurt(pl, 30, { from: dummy, kind: 'melee' }), 30);
    assert.equal(pl.hp, HP - 30);
    assert.equal(pl.machine.state, 'hit', 'a heavy blow staggers');
    near(K.book.stats.taken, 30, 1e-9, 'damage taken stat');
    assert.ok(H.hud.calls.damageFlash?.length >= 1, 'damage flash shown');
    frames(H, 60);
    assert.equal(pl.machine.state, 'locomotion');

    pl.stamina = HERO.dodge.cost - 1;
    pl.staminaAt = H.game.time;
    H.input.set({ press: ['dodge'] });
    H.frame();
    assert.notEqual(pl.machine.state, 'dodge', 'no dodge without stamina');
  } finally {
    H.dispose();
  }
});

test('hero: rally orders the nearest free mage to channel, then waits out the cooldown', async () => {
  const H = await bootKitGame(P, RAPIER, { id: 'thornhold_siege' });
  try {
    const K = H.K;
    const pl = K.units.player;
    const mages = K.units.byArch('mage');
    assert.equal(mages.length, 2);
    H.frame();
    H.input.set({ press: ['ability'] });
    H.frame();
    const channeling = mages.filter((m) => m.machine.is('channel'));
    assert.equal(channeling.length, 1, 'one mage answers');
    const dist = (m) => Math.hypot(m.position.x - pl.position.x, m.position.z - pl.position.z);
    assert.ok(dist(channeling[0]) <= Math.min(...mages.map(dist)) + 1e-9, 'the nearest one');
    assert.equal(channeling[0].burstBy, pl, 'the burst is credited to the hero');
    const cd = K.abilities.cd(pl, 'call_burst');
    assert.ok(cd > T.abilities.call_burst.cooldown - 0.1, `cooldown ${cd}`);
    const toasts = () => (H.hud.calls.toast || []).map((c) => c[0]);
    assert.ok(toasts().includes(SIEGE.strings.en.rallied), 'rally toast');
    H.input.set({ press: ['ability'] });
    H.frame();
    assert.ok(
      toasts().some((t) => t.startsWith('The mages need')),
      'a second call waits for the cooldown',
    );
    assert.equal(mages.filter((m) => m.machine.is('channel')).length, 1);
    frames(H, 600);
    assert.ok(
      mages.every((m) => !m.machine.is('channel', 'burst')),
      'the burst resolves',
    );
  } finally {
    H.dispose();
  }
});

// ---------------------------------------------------------------- siege flow

const playSiege = async ({ seed, bot = null, maxTime = 400 } = {}) => {
  const H = await bootKitGame(P, RAPIER, { id: 'thornhold_siege', seed, bot });
  const K = H.K;
  let maxWave = 0;
  let nonFinite = 0;
  for (let f = 0; H.game.lifecycle.state === 'running' && H.game.time < maxTime; f++) {
    H.frame();
    maxWave = Math.max(maxWave, K.flow.n);
    if (f % 60 === 0) {
      for (const e of H.game.entities) if (e.position && !isFinitePos(e.position)) nonFinite++;
    }
  }
  const out = {
    state: H.game.lifecycle.state,
    result: roundDeep(H.game.result),
    stats: roundDeep(K.book.stats),
    view: roundDeep(H.def.view(H.game)),
    time: roundDeep(H.game.time),
    maxWave,
    nonFinite,
  };
  H.dispose();
  return out;
};

const FIRST = T.waves.sets.siege[0].fixed[0].count;

test('siege: an idle player still sees waves progress, then a deterministic outcome', async () => {
  const first = await playSiege({ seed: 7 });
  assert.equal(first.nonFinite, 0, 'no NaN positions');
  assert.ok(first.stats.spawned >= FIRST, `spawned ${first.stats.spawned}`);
  assert.ok(first.stats.slain >= FIRST, 'the allies clear wave 1 unaided');
  assert.ok(first.maxWave >= 2, `reached wave ${first.maxWave}`);
  assert.equal(first.stats.kills, 0, 'an idle player scores no kills');
  assert.equal(first.state, 'ended', `ended by ${first.time} s`);
  assert.ok(['victory', 'defeat'].includes(first.result?.result));
  if (first.result.result === 'defeat') assert.ok(['fallen', 'raid'].includes(first.result.reason));
  for (const key of ['hp', 'hpMax', 'stamina', 'staminaMax', 'wave', 'waves', 'enemies']) {
    assert.equal(typeof first.view[key], 'number', `view.${key}`);
  }
  assert.equal(first.view.waves, T.flow.total);

  const second = await playSiege({ seed: 7 });
  assert.deepEqual(second, first, 'same seed, same run');
});

test('siege: a scripted bot fights and the run is reproducible per seed', async () => {
  const a = await playSiege({ seed: 11, bot: 'bot', maxTime: 70 });
  assert.equal(a.nonFinite, 0);
  assert.ok(a.stats.kills >= 1, `bot kills: ${a.stats.kills}`);
  assert.ok(a.stats.dealt >= HERO.attack.damage, `bot dealt ${a.stats.dealt}`);
  const b = await playSiege({ seed: 11, bot: 'bot', maxTime: 70 });
  assert.deepEqual(b, a, 'same seed and same input, same stats');
});
