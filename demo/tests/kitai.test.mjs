import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ABILITIES,
  META,
  KIT,
  M,
  SHOTS,
  STATUS,
  UNITS,
  boot,
  cleanup,
  fingerprint,
  near,
} from './kitai.fixtures.mjs';

const { HERO } = M;

/**
 * P5: kit `ai`, `hero` and `abilities` (contract §6.3) on a flat headless arena (no physics:
 * rail mover; no anim tables: roles are raw clip names). Every built-in brain, the attack
 * tokens, the boss phase driver, the executors, the edge latch, the LOD think rate and the
 * hero FSM (ported from the siege player tests in game.test.mjs).
 */

after(cleanup);

const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const events = (K, name) => {
  const out = [];
  K.on(name, (p) => out.push(p));
  return out;
};
const noErrors = (errors) =>
  assert.equal(errors.length, 0, errors.map((e) => e.err?.stack ?? e.err).join('\n'));

test('registry: built-in brains, plugin brains, extra cfg keys and unknown ids', () => {
  for (const id of ['melee', 'guard', 'caster', 'ranged', 'support', 'sapper', 'boss']) {
    assert.ok(M.brainIds().includes(id), id);
  }
  const { K, errors } = boot();
  assert.ok(M.brainIds().includes('dummy'), 'plugin brain registered');
  assert.equal(typeof KIT.registerBrain, 'function');
  assert.equal(typeof KIT.registerExecutor, 'function');
  const d = K.units.spawn('dummy', { x: 3, z: 3 });
  assert.equal(d.brain.id, 'dummy');
  assert.equal(d.machine.state, 'idle');
  assert.equal(d.K, K);
  const r = K.units.spawn('raider', { x: 30, z: 30 });
  const r2 = K.units.spawn('raider', { x: 31, z: 30 });
  assert.equal(r.brain.def, r2.brain.def, 'defs are cached per archetype');
  assert.throws(() => K.ai.build('nope', {}), /unknown brain nope/);
  // Extra cfg keys (jitter, phases, ...) pass the closed brain schema.
  assert.doesNotThrow(() =>
    KIT.defineGame({
      meta: { ...META, id: 'x' },
      strings: { en: { title: 'x' } },
      modules: ['ai'],
      tables: {
        units: {
          a: {
            model: ['goblin'],
            faction: 'f',
            brain: { id: 'melee', jitter: [1, 2], phases: [] },
          },
        },
      },
      layout: {},
    }),
  );
  noErrors(errors);
});

test('melee: raiders close on the hero, attack tokens cap the ring, runs are deterministic', () => {
  const run = (seed) => {
    const { K, step, errors } = boot({ seed });
    const p = K.units.player;
    for (let i = 0; i < 4; i += 1) K.units.spawn('raider', { x: -3 + i * 2, z: 10 });
    let peak = 0;
    step(360, () => {
      peak = Math.max(peak, K.ai.tokens.count(p));
    });
    noErrors(errors);
    return { K, p, peak, print: fingerprint(K) };
  };
  const a = run(11);
  assert.ok(a.p.hp < 160, `hero was hit (hp ${a.p.hp})`);
  assert.ok(a.peak >= 1 && a.peak <= 2, `tokens on the hero peak at ${a.peak}`);
  const near3 = a.K.store.with('brain').filter((e) => flat(e.position, a.p.position) < 4);
  assert.ok(near3.length >= 3, 'raiders ring the hero');
  assert.equal(run(11).print, a.print, 'same seed, same simulation');
});

test('hero: camera-relative walk, sprint drains stamina, regen after the delay', () => {
  const { K, step, input, ui, errors } = boot();
  const p = K.units.player;
  assert.equal(ui.follow.target, p, 'spawn targets the follow camera');
  assert.equal(p.machine.state, 'locomotion');
  assert.equal(p.hp, 160);
  assert.ok(K.store.has(p, 'player'));
  const start = { ...p.position };
  input.set({ move: { x: 0, y: 1 } });
  step(60);
  const dist = flat(p.position, start);
  assert.ok(dist > 2.5 && dist < HERO.walk + 0.1, `walked ${dist} m in 1 s`);
  assert.ok(start.z - p.position.z > dist * 0.97, 'moves along the camera forward (-Z)');
  near(Math.hypot(p.move.x, p.move.z), HERO.walk, 0.3, 'walk speed');
  assert.ok(Math.cos(p.yaw) > 0.97, 'faces the move direction');
  assert.equal(p.stamina, HERO.stamina, 'walking costs no stamina');
  input.set({ sprint: true });
  step(60);
  assert.ok(Math.hypot(p.move.x, p.move.z) > HERO.sprint - 0.5, 'sprint speed');
  near(p.stamina, HERO.stamina - HERO.sprintDrain, 1, 'sprint drains 12/s');
  input.set({ sprint: false, move: { x: 0, y: 0 } });
  const drained = p.stamina;
  step(30);
  near(p.stamina, drained, 1e-9, 'no regen inside the delay');
  step(60);
  assert.ok(p.stamina > drained + 5, 'regenerates after the delay');
  step(60);
  assert.ok(Math.hypot(p.move.x, p.move.z) < 0.05, 'decelerates to a stop');
  noErrors(errors);
});

test('hero: attack lands in the cue window, soft-locks and buffers a combo', () => {
  const { K, step, input, errors } = boot();
  const p = K.units.player;
  // 1.5 m to the hero's side: outside the 70 deg cone, inside the close lock.
  const side = { x: Math.cos(p.yaw), z: -Math.sin(p.yaw) };
  const dummy = K.units.spawn('dummy', {
    x: p.position.x + side.x * 1.5,
    z: p.position.z + side.z * 1.5,
  });
  step(1);
  const hp0 = dummy.hp;
  const t0 = K.game.time;
  input.press('attack');
  step(1);
  assert.equal(p.machine.state, 'attack');
  assert.equal(p.lock, dummy, 'soft-locks the side foe');
  assert.equal(p.atkCfg.id, 'captain_slash', 'attack numbers come from the bound ability');
  let hitAt = null;
  let queued = false;
  for (let i = 0; i < 150 && (p.machine.is('attack') || hitAt === null); i += 1) {
    if (hitAt === null && dummy.hp < hp0) hitAt = K.game.time - t0;
    if (!queued && hitAt !== null && p.clip.t > p.cue.to) {
      input.press('attack');
      queued = true;
    }
    step(1);
    if (queued && p.combo === 2) break;
  }
  assert.ok(hitAt !== null, 'the swing hits');
  const expect = p.cue.from / HERO.attack.rate;
  near(hitAt, expect, 0.05, 'damage lands at the cue');
  near(hp0 - dummy.hp, 30, 1e-6, 'ability damage');
  assert.equal(p.combo, 2, 'the buffered press chains a second swing');
  noErrors(errors);
});

test('hero: dodge spends stamina, i-frames block damage, then back to locomotion', () => {
  const { K, step, input, errors } = boot();
  const p = K.units.player;
  input.press('dodge');
  step(1);
  assert.equal(p.machine.state, 'dodge');
  near(p.stamina, HERO.stamina - HERO.dodge.cost, 1e-9, 'dodge cost');
  assert.ok(p.invulnerable(), 'i-frames');
  assert.equal(K.health.hurt(p, 50, {}), 0, 'no damage during i-frames');
  step(Math.ceil((HERO.dodge.iframes + 0.02) * 60));
  assert.ok(!p.invulnerable());
  assert.ok(K.health.hurt(p, 5, {}) > 0, 'damage after the i-frames');
  step(60);
  assert.equal(p.machine.state, 'locomotion');
  noErrors(errors);
});

test('hero: the edge latch fires a binding once per rendered frame', () => {
  const { K, game, input, errors } = boot();
  const used = events(K, 'ability:use');
  input.press('rally');
  game.advance(game.dt * 3); // three fixed steps in one frame
  assert.equal(used.length, 1, 'one use for one press');
  assert.equal(used[0].id, 'rally');
  assert.ok(used[0].ok);
  input.press('roster');
  assert.equal(K.hero.edge('roster'), true);
  assert.equal(K.hero.edge('roster'), false, 'latched until the frame ends');
  game.advance(game.dt);
  assert.equal(K.hero.edge('roster'), true, 'the latch clears at the frame end');
  input.release();
  K.hero.press('interact');
  assert.equal(K.hero.edge('interact'), true, 'scripted edges');
  assert.equal(K.hero.edge('interact'), false);
  noErrors(errors);
});

test('abilities: delegate (call the mage), cooldown toasts, channel then aoe burst', () => {
  const { K, step, input, ui, errors } = boot();
  const p = K.units.player;
  const used = events(K, 'ability:use');
  const released = events(K, 'ability:release');
  assert.equal(K.abilities.use(p, 'call_burst'), false);
  assert.equal(used.at(-1).reason, 'noAlly');
  assert.equal(ui.toasts.at(-1).text, 'No mage');
  const mage = K.units.spawn('mage', { x: 4, z: 2 });
  // Foes bunched on the hero's aim point (9 m ahead without a camera).
  const aim = K.hero.aim();
  near(flat(aim, p.position), 9, 1e-6, 'fallback aim distance');
  const foes = [0, 1, 2].map((i) => K.units.spawn('dummy', { x: aim.x + i - 1, z: aim.z }));
  input.press('ability');
  step(1);
  assert.equal(used.at(-1).ok, true);
  assert.equal(mage.machine.state, 'channel');
  assert.equal(mage.burstBy, p, 'the burst is credited to the caller');
  assert.equal(ui.toasts.at(-1).text, 'Rallied');
  near(K.abilities.cd(p, 'call_burst'), 18, 1 / 60 + 1e-9, 'cooldown started');
  assert.equal(K.ai.free(mage), false, 'a channelling mage is busy');
  input.press('ability');
  step(1);
  assert.equal(used.at(-1).reason, 'cooldown');
  assert.equal(ui.toasts.at(-1).text, 'Wait 18s');
  step(180);
  const burst = released.find((r) => r.id === 'mage_burst');
  assert.ok(burst, 'the burst released');
  near(flat(burst.at, aim), 0, 1e-6, 'at the aim point');
  for (const f of foes) assert.ok(f.hp < 500, 'foes in the blast are hurt');
  assert.equal(mage.machine.state === 'idle' || mage.machine.state === 'cast', true);
  noErrors(errors);
});

test('abilities: best() by priority, cost, cooldown; registerExecutor; tick', () => {
  const pinged = [];
  // A game-wide executor registered before defineGame passes its exec id check.
  KIT.registerExecutor('ping', (k, e, ab, ctx) => {
    pinged.push(ctx.id);
    return true;
  });
  const { K, errors } = boot({
    spec: {
      tables: {
        units: UNITS,
        abilities: { ...ABILITIES, ping: { exec: 'ping', cooldown: 2 } },
        status: STATUS,
        shots: SHOTS,
      },
    },
  });
  const d = K.units.spawn('dummy', { x: 5, z: 5 });
  assert.equal(K.abilities.best(d), null, 'no abilities, no choice');
  d.abilities = { ids: ['small', 'costly', 'big'], cd: {} };
  d.stamina = 10;
  assert.equal(K.abilities.best(d), 'big', 'highest priority');
  assert.ok(K.abilities.use(d, 'big'));
  assert.ok(K.status.has(d, 'rallied'));
  assert.equal(K.abilities.best(d), 'small', 'big is cooling down');
  assert.equal(K.abilities.use(d, 'costly'), false, 'cannot pay');
  K.abilities.tick(d, 5);
  assert.equal(K.abilities.ready(d, 'big'), true);
  assert.ok(K.abilities.use(d, 'ping'));
  assert.deepEqual(pinged, ['ping']);
  assert.equal(K.abilities.cd(d, 'ping'), 2);
  noErrors(errors);
});

test('guard: holds the post, engages inside the leash, returns home', () => {
  const { K, step, errors } = boot({ hero: false });
  const w = K.units.spawn('warden', { x: 20, z: 0 });
  step(30);
  near(flat(w.position, { x: 20, z: 0 }), 0, 0.7, 'holds the post');
  const d = K.units.spawn('dummy', { x: 20, z: -5 });
  step(240);
  assert.ok(d.hp < 500, 'engaged and cut the intruder');
  K.health.kill(d, {});
  step(240);
  assert.equal(w.machine.state, 'guard');
  assert.ok(flat(w.position, { x: 20, z: 0 }) < 0.7, 'back at the post');
  noErrors(errors);
});

test('caster: lobs shots every castEvery at foes in range', () => {
  const { K, step, shots, errors } = boot({ hero: false });
  K.units.spawn('mage', { x: 0, z: 0 });
  K.units.spawn('dummy', { x: 0, z: -15 });
  step(600);
  const bolts = shots.filter((s) => s.id === 'firebolt');
  assert.ok(bolts.length >= 3 && bolts.length <= 6, `${bolts.length} casts in 10 s`);
  for (const b of bolts)
    assert.ok(Array.isArray(b.aim) && b.aim[2] < 0, 'velocity towards the foe');
  noErrors(errors);
});

test('ranged: volleys at range, kites a foe that closes in', () => {
  const { K, step, shots, errors } = boot();
  const p = K.units.player;
  const a = K.units.spawn('archer', { x: 0, z: -12 });
  const states = new Set();
  step(240, () => states.add(a.machine.state));
  const arrows = shots.filter((s) => s.id === 'arrow');
  assert.ok(arrows.length >= 2 && arrows.length % 2 === 0, `${arrows.length} arrows in volleys`);
  assert.equal(arrows[0].aim.target, p, 'the first arrow aims at the target');
  assert.notEqual(arrows[1].aim.target, p, 'the second is spread');
  assert.ok(states.has('aim') && states.has('fire') && states.has('reload'));
  K.body.teleport(p, { x: a.position.x, z: a.position.z + 2 });
  step(60, () => states.add(a.machine.state));
  assert.ok(states.has('kite'), 'backs off');
  noErrors(errors);
});

test('support: heals the most hurt ally in radius', () => {
  const { K, step, errors } = boot({ hero: false });
  const healed = events(K, 'ai:support');
  const hurt = K.units.spawn('raider', { x: 40, z: 40 });
  K.units.spawn('healer', { x: 42, z: 40 });
  hurt.hp = 20;
  step(120);
  assert.ok(hurt.hp >= 40, `healed to ${hurt.hp}`);
  assert.equal(healed[0].kind, 'heal');
  assert.equal(healed[0].who, hurt);
  noErrors(errors);
});

test('sapper: runs at the target and tosses its bomb', () => {
  const { K, step, shots, errors } = boot();
  const s = K.units.spawn('sapper', { x: 0, z: -22 });
  step(600);
  const bombs = shots.filter((x) => x.id === 'pipe_bomb');
  assert.ok(bombs.length >= 1, 'tossed');
  assert.equal(bombs[0].owner, s);
  noErrors(errors);
});

test('boss: phases change on hpBelow, apply status and enter cues', () => {
  const { K, step, ui, errors } = boot({ hero: false });
  const phases = events(K, 'boss:phase');
  const w = K.units.spawn('warlord', { x: 30, z: 30 });
  assert.deepEqual(
    phases.map((x) => x.phase),
    ['calm'],
  );
  const calm = w.machine;
  step(10);
  w.hp = 150;
  step(2);
  assert.deepEqual(
    phases.map((x) => x.phase),
    ['calm', 'rage'],
  );
  assert.notEqual(w.machine, calm, 'the sub-brain machine took over');
  assert.ok(K.status.has(w, 'enraged'));
  assert.equal(ui.toasts.at(-1).text, 'Rage!');
  assert.equal(w.brain.def.id, 'melee');
  step(30);
  noErrors(errors);
});

test('ai: order, focus and free', () => {
  const { K, step, errors } = boot({ hero: false });
  const r = K.units.spawn('raider', { x: 60, z: 60 });
  K.ai.order(r, { x: 60, z: 52 });
  step(240);
  assert.ok(flat(r.position, { x: 60, z: 52 }) < 1.5, 'walks to the order');
  const w = K.units.spawn('warden', { x: 80, z: 80 });
  const d = K.units.spawn('dummy', { x: 80, z: 84 });
  assert.equal(K.ai.free(w), true);
  K.ai.focus(w, d);
  assert.equal(w.machine.state, 'engage');
  assert.equal(w.target, d);
  noErrors(errors);
});

test('lod: far brains think every 12 steps with the accumulated dt', () => {
  const log = new Map();
  const { K, step, errors } = boot({
    extra: {
      brains: {
        probe: () => ({
          id: 'probe',
          initial: 'idle',
          states: {
            idle: {
              update: (e, dt) => {
                const l = log.get(e) ?? [];
                l.push(dt);
                log.set(e, l);
              },
            },
          },
        }),
      },
    },
    spec: {},
  });
  const mk = (x) => {
    const e = K.units.spawn('dummy', { x, z: 0 });
    K.ai.attach(e, { id: 'probe' });
    return e;
  };
  const near0 = mk(4);
  const far = mk(150);
  log.clear();
  step(240);
  const dt = K.game.dt;
  const nl = log.get(near0);
  const fl = log.get(far);
  assert.equal(nl.length, 240);
  assert.ok(fl.length >= 19 && fl.length <= 21, `far thinks ${fl.length}`);
  for (const x of fl.slice(1)) near(x, 12 * dt, 1e-9, 'accumulated dt');
  near(
    fl.reduce((a, b) => a + b, 0),
    240 * dt,
    12 * dt,
    'no time lost',
  );
  noErrors(errors);
});

test('legacy order: one ai system at 20 steps the hero and every brain in id order', () => {
  const { K, step, input, errors } = boot({
    spec: { sim: { rng: 'legacy', move: 'inline', flowOrder: 'legacy' } },
  });
  const sys = K.systems.list();
  assert.equal(sys.find((s) => s.id === 'ai').order, 20);
  assert.equal(
    sys.find((s) => s.id === 'hero'),
    undefined,
    'no separate hero system',
  );
  const p = K.units.player;
  const z0 = p.position.z;
  input.set({ move: { x: 0, y: 1 } });
  step(60);
  assert.ok(z0 - p.position.z > 2.5, 'the hero still walks');
  K.units.spawn('raider', { x: 0, z: 8 });
  step(120);
  noErrors(errors);
});

// ---------------------------------------------------------------- review fixes

const tiny = (over = {}) => ({
  meta: { ...META, id: 'x' },
  strings: { en: { title: 'x' } },
  modules: ['ai', 'abilities'],
  tables: { units: { a: { model: ['goblin'], faction: 'f', brain: { id: 'melee' } } } },
  layout: {},
  ...over,
});

test('defineGame: closed plugins, checked systems, brain and exec ids', () => {
  assert.doesNotThrow(() => KIT.defineGame(tiny()));
  assert.throws(() => KIT.defineGame(tiny({ plugins: { sytems: [] } })), /unknown key/);
  assert.throws(
    () => KIT.defineGame(tiny({ plugins: { systems: [{ id: 's', phase: 'nope' }] } })),
    /plugins\.systems/,
  );
  const typo = tiny();
  typo.tables.units.a.brain = { id: 'meele' };
  assert.throws(() => KIT.defineGame(typo), /units\.a\.brain\.id.*unknown brain meele/);
  const phased = tiny();
  phased.tables.units.a.brain = { id: 'boss', phases: [{ brain: 'gaurd' }] };
  assert.throws(() => KIT.defineGame(phased), /unknown brain gaurd/);
  const plugin = tiny({ plugins: { brains: { mine: () => ({ initial: 'idle', states: {} }) } } });
  plugin.tables.units.a.brain = { id: 'mine' };
  assert.doesNotThrow(() => KIT.defineGame(plugin), 'a plugin brain id is known');
  const ab = tiny();
  ab.tables.abilities = { z: { exec: 'nope', cooldown: 1 } };
  assert.throws(() => KIT.defineGame(ab), /abilities\.z\.exec.*unknown exec nope/);
});

test('plugins: brains registered by a game are scoped to its session', () => {
  const scoped = () => ({ initial: 'idle', states: { idle: {} } });
  const { game } = boot({ extra: { brains: { scoped_only: scoped } } });
  assert.ok(M.brainIds().includes('scoped_only'));
  game.dispose();
  assert.ok(!M.brainIds().includes('scoped_only'), 'teardown unregisters the plugin brain');
});

test('status: a dead unit stops its looping status fx; a swapped brain drops its aura', () => {
  const { K, errors } = boot();
  const d = K.units.spawn('dummy', { x: 4, z: 4 });
  const hit = K.status.apply(d, 'rallied', { dur: 8 });
  let stopped = 0;
  hit.fx = { stop: () => (stopped += 1) };
  K.health.hurt(d, 1e9, {});
  assert.equal(stopped, 1, 'the loop stops on death');
  assert.equal(d.status.list.length, 0);
  const s = K.units.spawn('dummy', { x: 8, z: 8 });
  const before = K.status.auras().length;
  K.ai.attach(s, { id: 'support', aura: { status: 'rallied', radius: 5 } });
  assert.equal(K.status.auras().length, before + 1);
  K.ai.attach(s, { id: 'melee' });
  assert.equal(K.status.auras().length, before, 'the support aura goes with its brain');
  noErrors(errors);
});
