import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  KIT,
  M,
  LAYOUT,
  LINT_SPEC,
  STRINGS,
  UNITS,
  baseSpec,
  boot,
  cleanup,
  finite,
  runIntents,
} from './kitcore.fixtures.mjs';

/**
 * Kit core (P3) tests: store order and compaction, grid vs brute force, intents applied on
 * the next step (equal state at 144 Hz and 30 Hz), archetype extends/ranges/draw order,
 * schema errors, module toposort, layout totality, runtime boot, book/fx/view/probe and
 * reference collection. Headless: bare `createGame` with no physics.
 */

after(cleanup);
// ---------------------------------------------------------------- store

test('store: views are id-ordered, live-only and compact stably', () => {
  const game = M.createGame();
  const store = M.createStore(game);
  const es = [1, 2, 3, 4, 5].map(() => game.spawn({}));
  for (const e of [es[3], es[0], es[4]]) store.add(e, 'unit', {});
  // Added out of order: the index still yields ascending ids.
  assert.deepEqual(
    store.with('unit').map((e) => e.id),
    [es[0].id, es[3].id, es[4].id],
  );
  store.add(es[1], 'unit', {});
  store.add(es[1], 'brain', { k: 1 });
  store.add(es[3], 'brain', { k: 2 });
  assert.deepEqual(
    store.with('unit', 'brain').map((e) => e.id),
    [es[1].id, es[3].id],
  );
  assert.equal(store.get(es[3], 'brain').k, 2);
  // Dead units drop out of views (after touch), corpses keep them.
  es[0].dead = true;
  store.touch();
  assert.equal(store.with('unit').includes(es[0]), false);
  store.add(es[0], 'corpse', {});
  assert.deepEqual(
    store.with('corpse').map((e) => e.id),
    [es[0].id],
  );
  // Remove marks the slot dead; compaction keeps order.
  store.remove(es[3], 'unit');
  assert.equal(es[3].unit, undefined);
  assert.equal(store.slots('unit'), 4);
  store.compact();
  assert.equal(store.slots('unit'), 3);
  assert.deepEqual(
    store.with('unit').map((e) => e.id),
    [es[1].id, es[4].id],
  );
  // Detach removes from every index; attach re-indexes present components.
  store.detach(es[1]);
  assert.equal(store.has(es[1], 'brain'), false);
  store.attach(es[1]);
  assert.equal(store.has(es[1], 'brain'), true);
  assert.equal(store.count('brain'), 2);
});

// ---------------------------------------------------------------- grid

test('grid: candidates in ascending id, results equal brute force', () => {
  const rng = M.createRng(99);
  const list = [];
  for (let i = 1; i <= 400; i += 1) {
    list.push({ id: i, position: { x: rng.range(-40, 40), y: 0, z: rng.range(-40, 40) } });
  }
  const grid = M.createGrid({ cell: 2 });
  grid.rebuild(list);
  assert.equal(grid.size, 400);
  const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  for (let q = 0; q < 60; q += 1) {
    const pos = { x: rng.range(-45, 45), z: rng.range(-45, 45) };
    const r = [0.5, 1.27, 3, 8, 16, 200][q % 6];
    const ids = [];
    grid.each(pos, r, (e) => ids.push(e.id));
    for (let i = 1; i < ids.length; i += 1) assert.ok(ids[i] > ids[i - 1], 'ascending id');
    const brute = list.filter((e) => dist(e.position, pos) <= r).map((e) => e.id);
    const within = ids.filter((id) => dist(list[id - 1].position, pos) <= r);
    assert.deepEqual(within, brute, 'each is a superset with the same exact hits');
    assert.equal(grid.count(pos, r), brute.length);
    assert.deepEqual(
      grid.near(pos, r, []).map((e) => e.id),
      brute,
    );
    let best = null;
    for (const e of list) {
      const d = dist(e.position, pos);
      if (d <= r && (!best || d < best.d)) best = { e, d };
    }
    const hit = grid.nearest(pos, r);
    assert.equal(hit?.e.id ?? null, best?.e.id ?? null);
  }
  // Filter and nested queries (each inside each) stay ordered and independent.
  const outer = [];
  grid.each({ x: 0, z: 0 }, 4, (a) => {
    const inner = [];
    grid.each(a.position, 2, (b) => inner.push(b.id));
    outer.push([a.id, inner.length]);
  });
  assert.ok(outer.every(([, n]) => n >= 1));
  const even = grid.count({ x: 0, z: 0 }, 30, (e) => e.id % 2 === 0);
  assert.equal(
    even,
    list.filter((e) => e.id % 2 === 0 && dist(e.position, { x: 0, z: 0 }) <= 30).length,
  );
});

test('grid: ties go to the lower id', () => {
  const grid = M.createGrid();
  const a = { id: 3, position: { x: 1, z: 0 } };
  const b = { id: 7, position: { x: -1, z: 0 } };
  grid.rebuild([a, b]);
  assert.equal(grid.nearest({ x: 0, z: 0 }, 5).e, a);
});

// ---------------------------------------------------------------- intents

test('intents: applied at the start of the next step, same state at 144 Hz and 30 Hz', () => {
  const fast = runIntents(1 / 144);
  const slow = runIntents(1 / 30);
  assert.equal(fast.K.bag.total, 113);
  // Pushed during step 12 → applied at the start of step 13.
  assert.equal(fast.K.bag.at[0], 13);
  // Scripted input intents are pulled at drain time and applied in that same step.
  assert.equal(fast.K.bag.at[1], 30);
  const strip = (log) =>
    log.map(({ frame, at, kind, ok, reason }) => ({ frame, at, kind, ok, reason }));
  assert.deepEqual(fast.K.bag.at, slow.K.bag.at);
  assert.deepEqual(strip(fast.K.intents.log), strip(slow.K.intents.log));
  const log = fast.K.intents.log;
  assert.equal(log.find((x) => x.kind === 'refuse').reason, 'nope');
  assert.equal(log.find((x) => x.kind === 'missing').reason, 'unhandled');
  assert.ok(log.every((x) => x.at >= x.frame));
  fast.game.dispose();
  slow.game.dispose();
});

test('intents: at most 32 per step; the rest roll over in order', () => {
  const game = M.createGame();
  const q = M.createIntents(game);
  const seen = [];
  q.on('n', (K, p) => (seen.push(p), true));
  for (let i = 0; i < 40; i += 1) q.push('n', i);
  assert.equal(q.drain({}), 32);
  assert.equal(q.pending, 8);
  q.drain({});
  assert.deepEqual(
    seen,
    Array.from({ length: 40 }, (_, i) => i),
  );
});

// ---------------------------------------------------------------- archetypes

test('archetype: extends deep-merges, arrays replace, abstract ids cannot spawn', () => {
  const T = M.resolveArchetypes({
    _a: { health: { hp: 10, armor: 2 }, tags: ['a'], anim: { idle: ['x'], walk: ['w'] } },
    _b: { health: { hp: 20 }, tags: ['b'] },
    c: { extends: ['_a', '_b'], anim: { idle: ['y', 'x'] }, model: 'm', faction: 'f' },
  });
  assert.equal(T.c.health.hp, 20);
  assert.equal(T.c.health.armor, 2);
  assert.deepEqual(T.c.tags, ['b']);
  assert.deepEqual(T.c.anim, { idle: ['y', 'x'], walk: ['w'] });
  assert.equal(T._a.abstract, true);
  assert.equal(T.c.extends, undefined);
  assert.throws(() => M.resolveArchetypes({ a: { extends: 'b' }, b: { extends: 'a' } }), /cycle/);
  const { K, game } = boot();
  assert.throws(() => K.units.spawn('_biped', 'layout.gate'), /abstract/);
  game.dispose();
});

test('archetype: canonical draw order matches the siege goblin (hp, speed, lane, traits, retarget)', () => {
  const spec = M.resolveArchetypes(UNITS).raider;
  const a = M.createRng(11);
  const rolled = M.spawnRolls(a, spec);
  const b = M.createRng(11);
  const hp = Math.round(b.range(42, 58));
  const speed = b.range(3.3, 3.9);
  const lane = b.spread(1);
  const hacker = b.chance(0.3);
  const retarget = b.range(0, 0.5);
  assert.deepEqual(
    { hp: rolled.hp, speed: rolled.speed, lane: rolled.lane, hacker: rolled.traits.hacker },
    { hp, speed, lane, hacker },
  );
  assert.equal(rolled.retarget, retarget);
  assert.equal(a.next(), b.next(), 'both streams consumed the same number of draws');
  // spawnDraws replaces the order; fixed values never draw.
  const ranger = { health: { hp: 120 }, brain: { retarget: [0, 0.4] }, spawnDraws: ['retarget'] };
  const c = M.createRng(4);
  const r2 = M.spawnRolls(c, ranger);
  const d = M.createRng(4);
  assert.equal(r2.retarget, d.range(0, 0.4));
  assert.equal(r2.hp, 120);
  assert.equal(c.next(), d.next());
});

test('units: spawn resolves the model candidate, rolls on the spawn stream, emits events', () => {
  const has = (kind, id) => kind === 'models' && id === 'goblin';
  const { K, game } = boot(baseSpec(), { ctx: { assets: { has, template: () => null } } });
  const seen = [];
  K.on('unit:spawn', ({ e, arch }) => seen.push([arch, e.id]));
  const e = K.units.spawn('raider', 'layout.warrenExit', { crew: 4 });
  assert.equal(e.model, 'goblin', 'first present candidate wins');
  assert.equal(e.unit.model, 'goblin');
  assert.equal(K.units.player.unit.arch, 'captain');
  assert.equal(K.units.player.model, 'adventurer_ranger', 'none present → first candidate');
  assert.ok(e.hp >= 42 && e.hp <= 58 && Number.isInteger(e.hp));
  assert.ok(e.speed >= 3.3 && e.speed <= 3.9);
  assert.equal(typeof e.hacker, 'boolean');
  assert.equal(e.over.crew, 4);
  assert.deepEqual([...e.tags].sort(), ['goblin', 'horde'], 'arrays replace on extends');
  assert.deepEqual(seen, [['raider', e.id]]);
  assert.ok(finite(e.position.x) && finite(e.position.y) && finite(e.position.z));
  assert.equal(K.units.alive('horde'), 1);
  assert.deepEqual(K.units.byArch('raider'), [e]);
  const deaths = [];
  K.on('unit:death', ({ e: d }) => deaths.push(d.id));
  assert.equal(K.units.kill(e, { from: K.units.player }), true);
  assert.equal(K.units.kill(e), false);
  assert.deepEqual(deaths, [e.id]);
  assert.equal(K.units.alive('horde'), 0);
  const gone = [];
  K.on('unit:despawn', ({ e: d }) => gone.push(d.id));
  game.despawn(e);
  assert.deepEqual(gone, [e.id]);
  assert.equal(K.store.isAttached(e), false);
  game.dispose();
});

// ---------------------------------------------------------------- schema

test('schema: unknown keys and bad values name the full path', () => {
  const bad = (units, rx) =>
    assert.throws(() => KIT.defineGame(baseSpec({ tables: { units } })), rx);
  bad(
    {
      ...UNITS,
      raider: { ...UNITS.raider, attacks: { slash: { role: 'attack.slash', cue: { reech: 2 } } } },
    },
    /units\.raider\.attacks\.slash\.cue\.reech: unknown key/,
  );
  bad(
    { ...UNITS, raider: { ...UNITS.raider, health: { hp: 'lots' } } },
    /units\.raider\.health\.hp/,
  );
  bad(
    { ...UNITS, raider: { ...UNITS.raider, brain: { id: 'melee', agro: 3 } } },
    /brain\.agro: unknown key/,
  );
  bad(
    { ...UNITS, raider: { ...UNITS.raider, nameKey: 'unitNobody' } },
    /unknown string key unitNobody/,
  );
  bad(
    { ...UNITS, raider: { ...UNITS.raider, model: undefined, extends: '_biped' } },
    /units\.raider\.model: required/,
  );
  assert.throws(
    () => KIT.defineGame({ ...baseSpec(), bogus: 1 }),
    /^SchemaError: bogus: unknown key/,
  );
  assert.throws(
    () => KIT.defineGame(baseSpec({ tables: { units: UNITS, nope: {} } })),
    /tables\.nope: unknown key/,
  );
  assert.throws(() => KIT.defineGame(baseSpec({ modules: ['flying'] })), /modules\[0\]/);
  assert.throws(
    () =>
      KIT.defineGame(
        baseSpec({ tables: { units: UNITS, cues: { x: [{ vfx: 'layout.nowhere' }] } } }),
      ),
    /unknown layout reference layout\.nowhere/,
  );
  assert.throws(
    () => KIT.defineGame(baseSpec({ hero: { arch: '_biped', at: 'layout.gate' } })),
    /hero\.arch/,
  );
  const { num, obj, range, cand, opt } = KIT;
  const { value } = M.validate(obj({ a: num(3), b: opt(range()), c: cand() }), {
    c: ['x', 'y'],
    b: [1, 2],
  });
  assert.deepEqual(value, { a: 3, b: [1, 2], c: ['x', 'y'] });
  assert.throws(() => M.validate(num(undefined, { min: 0 }), -1, 'p'), /p: -1 outside/);
});

// ---------------------------------------------------------------- modules

test('modules: toposort adds needs, honours after, keeps KIT order, rejects cycles', () => {
  const reg = new Map(
    [
      { id: 'intents' },
      { id: 'book' },
      { id: 'fx' },
      { id: 'view' },
      { id: 'units' },
      { id: 'flow', needs: ['waves'] },
      { id: 'waves', needs: ['units'] },
      { id: 'econ', after: ['flow'] },
      { id: 'zeta', needs: ['econ'] },
    ].map((m) => [m.id, m]),
  );
  const ids = M.resolveModules(['zeta', 'flow'], reg).map((m) => m.id);
  assert.deepEqual(ids, [
    'intents',
    'book',
    'fx',
    'view',
    'units',
    'waves',
    'flow',
    'econ',
    'zeta',
  ]);
  assert.throws(() => M.resolveModules(['ghost'], reg), /unknown kit module ghost/);
  reg.set('waves', { id: 'waves', needs: ['flow'] });
  assert.throws(() => M.resolveModules(['flow'], reg), /cycle/);
  // The real registry covers every KIT_MODULES id.
  const all = M.resolveModules(KIT.KIT_MODULES).map((m) => m.id);
  assert.deepEqual([...all].sort(), [...KIT.KIT_MODULES].sort());
});

// ---------------------------------------------------------------- systems

test('systems: phases map to fixed orders; every and budget are id-stable', () => {
  assert.equal(M.orderOf('clock'), 2);
  assert.equal(M.orderOf('flow'), 10);
  assert.equal(M.orderOf('flow', 'legacy'), 30);
  assert.equal(M.orderOf('cleanup'), 190);
  assert.throws(() => M.orderOf('nowhere'));
  const { K, game } = boot();
  for (let i = 0; i < 9; i += 1) K.units.spawn('raider', { x: i, z: 0 });
  const thin = [];
  const budget = [];
  K.systems.add({
    id: 'thin',
    phase: 'brain',
    needs: ['unit'],
    every: 3,
    run: (k, l) => thin.push(l.map((e) => e.id)),
  });
  K.systems.add({
    id: 'cap',
    phase: 'act',
    needs: ['unit'],
    budget: 4,
    run: (k, l) => budget.push(l.map((e) => e.id)),
  });
  for (let i = 0; i < 3; i += 1) game.stepOnce();
  const ids = K.store.with('unit').map((e) => e.id);
  assert.deepEqual(
    thin.flat().sort((a, b) => a - b),
    ids,
    'every 3 covers each unit once in 3 steps',
  );
  assert.equal(budget[0].length, 4);
  assert.deepEqual(budget[0], ids.slice(0, 4));
  assert.deepEqual(budget[1], ids.slice(4, 8));
  assert.equal(ids.length, 10, 'nine raiders and the captain');
  assert.deepEqual(budget[2], [ids[0], ids[1], ids[8], ids[9]], 'cursor wraps, output id-sorted');
  assert.equal(K.systems.counters.cap.ran, 4);
  assert.equal(K.systems.counters.cap.skipped, 6);
  game.dispose();
});

// ---------------------------------------------------------------- layout

test('layout: total with no anchors, anchors override fallbacks', () => {
  const L = M.resolveLayout(LAYOUT, {});
  assert.deepEqual(M.nonFinite(L), []);
  assert.equal(L.point('hold').z, -28);
  const exit = L.point('layout.warrenExit');
  assert.ok(Math.abs(exit.x - 6) < 1e-9 && Math.abs(exit.z - 89) < 1e-9, 'ahead along facing 180°');
  assert.equal(L.group('postGate').length, 4);
  assert.deepEqual(
    L.group('postGate').map((p) => p.x),
    [-3, -1, 1, 3],
  );
  assert.equal(L.group('pair')[1].name, 'playerSpawn');
  const bar = L.barrier('palisade');
  assert.equal(bar.at, -14);
  assert.equal(bar.sections.length, 6);
  assert.deepEqual(
    bar.sections.map((s) => s.x),
    [-9.7, -6.7, -3.7, 3.7, 6.7, 9.7].map((x) => Number(x.toFixed(10))),
  );
  assert.equal(L.zone('holdCentre').radius, 6);
  assert.equal(L.baseY, 6);
  const anchors = new Map([['thornhold', { x: 10, y: 2, z: -40 }]]);
  const L2 = M.resolveLayout(LAYOUT, { anchors });
  assert.equal(L2.point('gate').z, -26);
  assert.equal(L2.barrier('palisade').at, -26);
  assert.equal(L2.point('warren').z, 100, 'missing anchors fall back');
  assert.throws(() => L.point('nowhere'), /unknown point/);
  assert.throws(() => M.resolveLayout({ points: { a: { from: 'b' }, b: { from: 'a' } } }), /cycle/);
  // groundAt: sampler, then physics, then the base.
  assert.equal(M.groundAt({ svc: { sampleHeight: () => 3 } }, 0, 0), 3);
  assert.equal(M.groundAt({ svc: { physics: { groundHeight: () => 4 } } }, 0, 0), 4);
  assert.equal(M.groundAt({ L: { baseY: 5 } }, 0, 0), 5);
  assert.equal(M.groundAt({ ctx: {}, physics: null, layout: { baseY: 7 } }, 0, 0), 7);
});

// ---------------------------------------------------------------- runtime

test('runtime: defineGame returns the platform def shape and boots headless', () => {
  const { def, game, handle, K } = boot();
  for (const key of [
    'id',
    'world',
    'title',
    'summary',
    'seed',
    'strings',
    'assets',
    'setup',
    'view',
    'stats',
    'spec',
  ]) {
    assert.ok(key in def, key);
  }
  assert.equal(def.id, 'kit_test');
  assert.equal(def.input, null);
  assert.equal(game.kit, K);
  assert.equal(handle.player, K.units.player);
  assert.equal(K.S.t('feedKill', { foe: 'X' }), 'You slew a X');
  assert.ok(K.T.units.raider && Object.isFrozen(K.T));
  assert.equal(K.dt, game.dt);
  K.timeScale = 0.5;
  assert.equal(K.dt, game.dt * 0.5);
  K.timeScale = 1;
  for (let i = 0; i < 30; i += 1) game.advance(1 / 60);
  assert.equal(K.focus.z, K.units.player.position.z);
  const v = def.view(game);
  for (const key of [
    'hp',
    'hpMax',
    'stamina',
    'staminaMax',
    'abilityCd',
    'abilityCdMax',
    'wave',
    'waves',
    'enemies',
    'allies',
    'combo',
    'time',
  ]) {
    assert.ok(finite(v[key]), key);
  }
  assert.equal(v.hp, 170);
  assert.equal(v.phase, 'start_menu');
  assert.deepEqual(v.widgets, {});
  assert.equal(typeof handle.status('ko'), 'string');
  assert.ok(def.stats(game).time > 0);
  game.dispose();
  assert.equal(game.entities.size, 0);
});

test('runtime: rng streams are derived per name and independent of creation order', () => {
  const a = boot().K;
  const b = boot().K;
  const xa = a.rng('loot').next();
  const ya = a.rng('spawn').next();
  const yb = b.rng('spawn').next();
  const xb = b.rng('loot').next();
  assert.equal(xa, xb);
  assert.equal(ya, yb);
  assert.notEqual(xa, ya);
  assert.equal(a.rng('loot'), a.rng('loot'));
  const legacy = boot(baseSpec({ sim: { rng: 'legacy', move: 'inline' } })).K;
  assert.equal(legacy.rng('spawn'), legacy.game.rng);
  assert.equal(legacy.rng('fx'), legacy.game.rng);
});

test('present: book feed and stats, cue table on the fx stream, probe counters', () => {
  const played = [];
  const audio = { play: (id, o) => played.push(id) };
  const kills = [];
  const hud = { kill: (t) => kills.push(t) };
  const spec = baseSpec({
    tables: {
      units: UNITS,
      book: { feed: { kill: 'feedKill' }, counters: ['goldEarned'] },
      cues: {
        'unit:death': [
          { when: { arch: 'rai*' }, sound: 'goblin_war_cry' },
          { when: { arch: 'x*' }, sound: 'never' },
        ],
      },
    },
  });
  const { K, game } = boot(spec, { ctx: { audio, hud } });
  const e = K.units.spawn('raider', 'layout.gate');
  assert.equal(K.book.stats.spawned, 1);
  K.emit('unit:damage', { e, amount: 12, from: K.units.player });
  K.units.kill(e, { from: K.units.player });
  assert.equal(K.book.stats.kills, 1);
  assert.equal(K.book.stats.dealt, 12);
  assert.equal(K.book.stats.goldEarned, 0);
  assert.deepEqual(kills, ['You slew a Raider']);
  assert.deepEqual(played, ['goblin_war_cry']);
  assert.ok(M.globMatch('goblin_*', 'goblin_raider') && !M.globMatch('goblin_*', 'troll'));
  game.stepOnce();
  const c = K.probe.counters();
  assert.equal(c.units, 1, 'dead units leave the live view');
  assert.ok(c.entities >= 2);
  assert.equal(c.kccMoves, 0);
  game.dispose();
});

test('hooks and strings helpers keep siege semantics', () => {
  const hooks = { cues: [{ clip: 'slash', from: 0.3, props: { damage: 9, reach: 32 } }] };
  const cue = M.cueOf(hooks, 'slash', { from: 0.2, damage: 13, arcDeg: 110, reach: 1.7 });
  assert.deepEqual(cue, {
    clip: 'slash',
    from: 0.3,
    damage: 9,
    arcDeg: 110,
    knockback: 0.4,
    reach: 2,
    compiled: true,
  });
  assert.equal(M.clipSecs(null, 'slash', { slash: 0.7 }, { slash: 0.9 }), 0.7);
  assert.equal(M.clipSecs({ duration: () => 1.5 }, 'slash'), 1.5);
  assert.equal(M.clipSecs(null, 'x'), 1);
  const S = M.resolveStrings(STRINGS, 'ko', { title: 'O' });
  assert.equal(S.unitRaider, '약탈자');
  assert.equal(S.title, 'O');
  assert.equal(S.t('feedKill', { foe: 'A' }), 'A 처치');
  assert.equal(S.t('noSuchKey'), 'noSuchKey');
  assert.equal(KIT.fmt('{a}-{b}', { a: 1 }), '1-');
  assert.ok(Math.abs(KIT.math.wrap(3 * Math.PI) - -Math.PI) < 1e-9);
});

test('lint: collectRefs gathers models, clips, vfx, sounds, anchors, strings and units', () => {
  const refs = KIT.collectRefs(LINT_SPEC);
  assert.deepEqual([...refs.models].sort(), ['adventurer_ranger', 'goblin', 'goblin_raider']);
  assert.ok(refs.clips.has('biped_death_back') && refs.clips.has('biped_idle'));
  assert.deepEqual([...refs.vfx].sort(), ['a', 'b', 'crossbow_bolt', 'fire_loop']);
  assert.deepEqual([...refs.sounds].sort(), ['bell_toll', 'day_theme', 'thud', 'war_drums']);
  assert.deepEqual([...refs.anchors].sort(), ['thornhold', 'warren_gate']);
  assert.ok(refs.strings.has('unitRaider') && refs.strings.has('toastDay'));
  assert.deepEqual([...refs.units].sort(), ['captain', 'raider', 'siege_ram', 'troll']);
});
