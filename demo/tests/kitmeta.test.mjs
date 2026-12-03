import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { M, MODULES, boot, run, metaSpec, TABLES, cleanup } from './kitmeta.fixtures.mjs';

/**
 * P6 kit meta-game: squads, waves, econ, shop, progress, flow verbs and rules, interact
 * and the kit/ui bindings on null widgets (contract §6.4, §6.6).
 */

after(cleanup);

const killHorde = (K) => {
  for (const e of K.store.with('unit')) if (e.faction === 'horde') K.units.kill(e);
};

const dayOne = (opts) => {
  const b = boot(metaSpec(), opts);
  b.handle.start();
  run(b.game, 0.1);
  return b;
};

// ------------------------------------------------------------------ formation

test('formation slots: count, spacing and facing', () => {
  for (const kind of M.FORMATIONS) {
    const s = M.slots(kind, 6, { x: 10, z: -4 }, 0, 2);
    assert.equal(s.length, 6, kind);
    for (const p of s)
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z) && Number.isFinite(p.yaw));
  }
  const line = M.slots('line', 3, { x: 0, z: 0 }, 0, 2);
  const xs = line.map((p) => p.x).sort((a, b) => a - b);
  assert.ok(Math.abs(xs[1] - xs[0] - 2) < 1e-9 && Math.abs(xs[2] - xs[1] - 2) < 1e-9);
  assert.ok(line.every((p) => Math.abs(p.z) < 1e-9));
  assert.deepEqual(M.slots('line', 0, { x: 0, z: 0 }), []);
});

// ------------------------------------------------------------------ waves

/** Siege's waveQueue (games/siege/flow.js) for parity. */
const siegeQueue = (goblins, sappers) => {
  const list = [];
  for (let i = 0; i < goblins; i += 1) list.push('goblin');
  for (let i = 0; i < sappers; i += 1) {
    const at = Math.min(list.length, Math.round(((i + 1) * goblins) / (sappers + 1)));
    list.splice(at + i, 0, 'sapper');
  }
  return list;
};

test('waves trail mix reproduces siege sapper interleave', () => {
  for (const [g, s] of [
    [6, 0],
    [8, 1],
    [10, 2],
    [14, 3],
    [3, 5],
  ]) {
    const q = M.trailQueue({ unit: 'goblin', count: g }, [{ unit: 'sapper', count: s }]).map(
      (x) => x.unit,
    );
    assert.deepEqual(q, siegeQueue(g, s), `${g}/${s}`);
  }
});

test('waves budget spends within budget on weighted units, deterministically', () => {
  const a = M.budgetUnits(M.createRng(3), 12, { raider: 3, brute: 1 }, { raider: 1, brute: 3 });
  const b = M.budgetUnits(M.createRng(3), 12, { raider: 3, brute: 1 }, { raider: 1, brute: 3 });
  assert.deepEqual(a, b);
  const spent = a.reduce((n, u) => n + (u === 'brute' ? 3 : 1), 0);
  assert.equal(spent, 12);
  assert.ok(a.includes('raider'));
});

test('waves release at gates with jitter, respect cap and clear', () => {
  const { K, game } = boot();
  const spawns = [];
  K.on('wave:spawn', (p) => spawns.push(p));
  let cleared = 0;
  K.on('wave:clear', () => (cleared += 1));
  K.waves.start('night', 1);
  assert.equal(K.waves.queued(), 7);
  assert.equal(K.waves.cleared(), false);
  run(game, 6);
  assert.equal(K.waves.alive(), 6, 'cap pauses the queue');
  assert.equal(K.waves.remaining(), 7);
  const g = K.L.point('warrenExit');
  for (const { e } of spawns) {
    assert.ok(Math.abs(e.position.x - g.x) <= 5 + 1e-6);
    assert.ok(Math.abs(e.position.z - g.z) <= 2.5 + 1e-6);
    assert.equal(e.wave, 1);
  }
  // Trail order: brutes trail the raider rush exactly like siege's sappers.
  const want = siegeQueue(5, 2).map((k) => (k === 'goblin' ? 'raider' : 'brute'));
  assert.deepEqual(
    spawns.map((p) => p.e.unit.arch),
    want.slice(0, 6),
  );
  for (let i = 0; i < 10 && !K.waves.cleared(); i += 1) {
    killHorde(K);
    run(game, 1);
  }
  assert.equal(K.waves.cleared(), true);
  assert.equal(K.waves.remaining(), 0);
  assert.equal(cleared, 1);
  assert.equal(K.book.stats.spawned, 7);
});

test('waves budget wave and cadence are reproducible per seed', () => {
  const trace = () => {
    const { K, game } = boot();
    const out = [];
    K.on('wave:spawn', ({ e, gate }) =>
      out.push(`${game.frame}:${e.unit.arch}:${gate}:${e.position.x.toFixed(3)}`),
    );
    K.waves.start('night', 2);
    run(game, 3);
    return out;
  };
  const a = trace();
  assert.ok(a.length >= 4);
  assert.deepEqual(trace(), a);
});

test('wave beats: parse, filter and fire once', () => {
  assert.deepEqual(M.parseAt('budget:0.6'), { kind: 'budget', value: 0.6 });
  assert.deepEqual(M.parseAt('time:20'), { kind: 'time', value: 20 });
  assert.deepEqual(M.parseAt('event:prop:broken:gate'), {
    kind: 'event',
    event: 'prop:broken',
    filter: 'gate',
  });
  assert.deepEqual(M.parseAt('event:boss'), { kind: 'event', event: 'boss', filter: null });
  assert.equal(M.matchFilter('gate', { p: { name: 'gate' } }), true);
  assert.equal(M.matchFilter('gate', { p: { tags: new Set(['wall']) } }), false);

  const { K, game } = boot();
  const beats = [];
  K.on('wave:beat', (p) => beats.push(p.id));
  K.waves.start('beat', 1);
  run(game, 1.5);
  assert.equal(beats.length, 1);
  const brutes = [...K.store.with('unit')].filter((e) => e.unit.arch === 'brute');
  assert.equal(brutes.length, 1);
  assert.equal(K.waves.alive(), 3, 'injected units count as wave units');
});

// ------------------------------------------------------------------ econ, shop, squads

test('shop offers are stable per night and seed; reroll and denial', () => {
  const a = dayOne();
  const b = dayOne();
  const ids = (K) => K.shop.offers().map((o) => `${o.company}:${o.price}`);
  assert.deepEqual(ids(a.K), ids(b.K));
  assert.equal(a.K.shop.offers()[0].company, 'spears', 'fixed offers first');

  const denied = [];
  a.K.on('econ:denied', (p) => denied.push(p));
  a.K.intent('reroll', {});
  run(a.game, 0.05);
  assert.equal(a.K.econ.gold, 90);
  assert.equal(a.K.shop.rerolls, 1);
  a.K.econ.spend(85, 'test');
  a.K.intent('hire', { offer: 0 });
  run(a.game, 0.05);
  assert.equal(a.K.squads.list().length, 0);
  assert.ok(denied.length >= 1);
});

test('hire, assign and order a company', () => {
  const { K, game } = dayOne();
  K.intent('hire', { offer: 0 });
  run(game, 0.05);
  const [c] = K.squads.list();
  assert.equal(c.kind, 'spears');
  assert.equal(c.members.length, 4);
  assert.equal(K.econ.gold, 70);
  assert.equal(K.squads.assign(c, 'nope'), 'no post');
  K.intent('assign', { company: c.id, post: 'wall' });
  run(game, 0.05);
  assert.equal(c.post, 'wall');
  for (const e of c.members) {
    assert.ok(e.member.slot && Number.isFinite(e.member.slot.x));
    assert.equal(K.squads.of(e), c);
  }
  K.intent('order', { company: 'all', kind: 'fallback' });
  run(game, 0.05);
  assert.equal(c.order.kind, 'fallback');
  assert.ok(M.ORDERS.includes('focus'));
});

test('upkeep deserts the newest companies when gold runs short', () => {
  const { K, game } = dayOne();
  K.econ.earn(200, 'test');
  K.squads.hire('spears');
  K.squads.hire('spears');
  run(game, 0.05);
  const lost = [];
  K.on('squad:lost', (p) => lost.push(p));
  K.econ.spend(K.econ.gold - 15, 'test');
  K.econ.upkeep();
  assert.equal(K.squads.list().length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason, 'unpaid');
  assert.equal(K.squads.list()[0].id, 'c1', 'the oldest company stays');
});

test('loot drops on death and pays when collected', () => {
  const { K, game } = dayOne();
  const p = K.units.player;
  const e = K.units.spawn('raider', { x: p.position.x + 1, z: p.position.z }, {});
  const drops = [];
  K.on('loot:drop', (d) => drops.push(d));
  const g0 = K.econ.gold;
  K.units.kill(e);
  run(game, 1);
  assert.equal(drops.length, 1);
  assert.ok(K.econ.gold >= g0 + 3 && K.econ.gold <= g0 + 5);
});

test('progress promotes companies and buys perks', () => {
  const { K, game } = dayOne();
  K.econ.earn(100, 'test');
  K.squads.hire('spears');
  K.progress.promote();
  assert.equal(K.squads.list()[0].rank, 1);
  K.intent('perk', { id: 'tough' });
  run(game, 0.05);
  assert.equal(K.progress.has('tough'), true);
});

test('a perk that names an ability shortens its cooldown for the player', () => {
  const tables = {
    ...TABLES(),
    abilities: { shout: { exec: 'buff', targets: 'self', cooldown: 10 } },
  };
  tables.perks = { ...tables.perks, drill: { cost: 20, ability: 'shout', cooldown: 0.7 } };
  const b = boot(metaSpec({ tables, modules: [...MODULES, 'abilities', 'status'] }));
  b.handle.start();
  run(b.game, 0.1);
  const p = b.K.units.player;
  p.abilities = { ids: ['shout'], cd: {} };
  assert.ok(b.K.abilities.use(p, 'shout'));
  assert.equal(b.K.abilities.cd(p, 'shout'), 10);
  b.K.abilities.tick(p, 10);
  b.K.progress.perk('drill');
  assert.ok(b.K.abilities.use(p, 'shout'));
  assert.ok(Math.abs(b.K.abilities.cd(p, 'shout') - 7) < 1e-9, 'perk factor 0.7 applied');
  assert.ok(
    Math.abs(b.K.abilities.cdMax(p, 'shout') - 7) < 1e-9,
    'the HUD ring spans the real cooldown',
  );
});

// ------------------------------------------------------------------ flow, verbs, rules

test('flow runs day → night → day+1 → victory with bounty and end', () => {
  const { K, game } = dayOne();
  const phases = [];
  K.on('flow:phase', (p) => phases.push(`${p.to}${p.n}`));
  assert.equal(K.flow.phase, 'day');
  assert.equal(K.flow.left > 4, true);
  K.intent('bell', {});
  run(game, 0.05);
  assert.equal(K.flow.phase, 'night');
  for (let i = 0; i < 30 && K.flow.phase === 'night'; i += 1) {
    killHorde(K);
    run(game, 0.5);
  }
  assert.equal(K.flow.phase, 'day');
  assert.equal(K.flow.n, 2);
  assert.equal(K.econ.gold, 120, 'night 1 bounty (20) at night exit');
  run(game, 5.1);
  assert.equal(K.flow.phase, 'night');
  for (let i = 0; i < 40 && !game.result; i += 1) {
    killHorde(K);
    run(game, 0.5);
  }
  assert.equal(game.result?.result, 'victory');
  assert.equal(game.result.n, 2);
  assert.deepEqual(phases, ['night1', 'day2', 'night2', 'victory2']);
  assert.equal(game.errors ?? 0, 0);
});

test('rules: player death ends in defeat with the table reason', () => {
  const { K, game } = dayOne();
  K.units.kill(K.units.player);
  run(game, 0.05);
  assert.equal(K.flow.phase, 'defeat');
  assert.equal(K.flow.ended.reason, 'fallen');
  run(game, 1);
  assert.equal(game.result.result, 'defeat');
  assert.equal(game.result.reason, 'fallen');
});

test('rules: reach counts each unit once and warns below the count', () => {
  const t = TABLES();
  t.flow.lose = [
    { rule: 'reach', zone: 'layout.keep', count: 2, warn: 'toastRaid', reason: 'raid' },
  ];
  const b = boot(metaSpec({ tables: t }));
  b.handle.start();
  run(b.game, 0.05);
  const { K, game } = b;
  const warns = [];
  K.on('flow:warn', (p) => warns.push(p.n));
  K.units.spawn('raider', { x: 0, z: 1 }, {});
  run(game, 0.05);
  assert.deepEqual(warns, [1]);
  assert.equal(K.flow.ended, null);
  K.units.spawn('raider', { x: 1, z: 0 }, {});
  run(game, 0.05);
  assert.equal(K.flow.ended?.reason, 'raid');
  assert.equal(K.book.stats.raided, 2);
  assert.equal(M.insideOf({ axis: 'z', at: 14, outside: 1 })({ x: 0, z: 13 }), true);
  assert.equal(M.insideOf({ x: 0, z: 0, radius: 2 })({ x: 3, z: 0 }), false);
});

test('flow verbs: pickKey, custom verbs, unknown verb counts an error', () => {
  assert.equal(M.pickKey('a'), 'a');
  assert.equal(M.pickKey({ ifLast: 'l', else: 'e' }, { last: true }), 'l');
  assert.equal(M.pickKey({ raid: 'r', else: 'e' }, { reason: 'raid' }), 'r');
  assert.equal(M.pickKey({ raid: 'r', else: 'e' }, { reason: 'fallen' }), 'e');
  const { K, game } = dayOne();
  const seen = [];
  M.registerAction('testMark', (k, x) => seen.push([x, M.actionCtx().n]));
  const p = K.units.player;
  p.hp = 50;
  M.runActions(K, [['testMark', 7], ['heal', 'player', 0.25], ['nope'], ['testMark', 8]], { n: 3 });
  assert.deepEqual(seen, [
    [7, 3],
    [8, 3],
  ]);
  assert.equal(p.hp, 100);
  assert.equal(game.errors, 1);
});

test('clock tod follows the phase table', () => {
  assert.equal(M.todAt(0.9, 0), 0.9);
  assert.ok(Math.abs(M.todAt([0.3, 0.6], 0.5) - 0.45) < 1e-9);
  assert.equal(M.todAt(undefined, 0), null);
  const { K, game } = dayOne();
  assert.ok(K.clock.tod > 0.29 && K.clock.tod < 0.33);
  K.intent('bell', {});
  run(game, 0.05);
  assert.ok(Math.abs(K.clock.tod - 0.9) < 1e-9);
});

// ------------------------------------------------------------------ interact

test('interact focuses the nearest enabled spot and fires its intent', () => {
  const t = TABLES();
  const b = boot(
    metaSpec({
      tables: t,
      plugins: {
        build: (K) =>
          K.interact.add({
            id: 'bell',
            at: 'layout.bell',
            label: 'spotBell',
            when: { phase: 'day' },
            intent: { kind: 'bell', payload: {} },
          }),
      },
    }),
  );
  b.handle.start();
  run(b.game, 0.1);
  const { K, game } = b;
  assert.equal(K.interact.focus?.id, 'bell');
  assert.deepEqual(M.prompt.model(K), { key: 'E', text: 'Ring the bell' });
  K.interact.use('bell');
  run(game, 0.1);
  assert.equal(K.flow.phase, 'night');
  run(game, 0.05);
  assert.equal(K.interact.focus, null, 'disabled outside its phase');
});

// ------------------------------------------------------------------ ui bindings

test('ui mounts kit widgets on null widgets and registers models', () => {
  const { K, widgets } = dayOne();
  assert.deepEqual(widgets.mounted, [
    'daybar',
    'board',
    'deploy',
    'radial',
    'prompt',
    'bars',
    'roster',
  ]);
  const view = K.view.compose();
  for (const id of ['daybar', 'board', 'deploy', 'radial', 'bars', 'roster']) {
    assert.ok(view.widgets[id] !== undefined, id);
  }
  assert.ok(M.widgetIds().includes('summary'));
});

test('ui models are pure: reading twice changes nothing', () => {
  const { K, game } = dayOne();
  const g = K.econ.gold;
  const f = game.frame;
  for (const w of [M.board, M.deploy, M.daybar, M.roster, M.bars, M.summary]) {
    assert.deepEqual(w.model(K), w.model(K));
  }
  assert.equal(K.econ.gold, g);
  assert.equal(game.frame, f);
  const m = M.board.model(K);
  assert.deepEqual(m.tabs, ['hire', 'fortify', 'perks']);
  assert.equal(m.offers[0].id, 'offer:0');
  assert.equal(m.items[0].id, 'item:stakes');
  assert.equal(m.perks[0].id, 'perk:tough');
});

test('ui actions map to intents and modals open only in their phases', () => {
  const { K, game, handle, widgets } = dayOne();
  assert.deepEqual(M.board.actions.pick({ id: 'offer:0' }), ['hire', { offer: 0 }]);
  assert.deepEqual(M.board.actions.pick({ id: 'item:stakes' }), ['buy', { item: 'stakes' }]);
  assert.deepEqual(M.board.actions.pick({ id: 'perk:tough' }), ['perk', { id: 'tough' }]);
  assert.deepEqual(M.deploy.actions.assign({ id: 'c1', post: 'wall' }), [
    'assign',
    { company: 'c1', post: 'wall' },
  ]);

  K.intent('ui:open', { widget: 'board' });
  run(game, 0.05);
  assert.equal(K.ui.isOpen('board'), true);
  assert.ok(widgets.opened.includes('board'));
  handle.intent('board', 'tab', { id: 'perks' });
  assert.equal(M.board.model(K).tab, 'perks');
  handle.intent('board', 'pick', { id: 'offer:0' });
  run(game, 0.05);
  assert.equal(K.squads.list().length, 1);
  const c = K.squads.list()[0];
  assert.deepEqual(M.deploy.model(K).companies[0].options, ['wall', 'keep']);
  handle.intent('deploy', 'assign', { id: c.id, post: 'wall' });
  run(game, 0.05);
  assert.equal(c.post, 'wall');
  assert.equal(M.roster.model(K).companies[0].post, 'wall');

  // Night: board closes and cannot reopen.
  handle.intent('daybar', 'noop', {});
  K.intent('bell', {});
  run(game, 0.05);
  assert.equal(K.flow.phase, 'night');
  assert.equal(K.ui.isOpen('board'), false);
  assert.equal(K.ui.open('board'), 'not now');
});

test('radial: hold command, pick with keys, release orders the reserve', () => {
  const input = { state: { command: false, order2: false, look: { dx: 0, dy: 0 } } };
  const { K, game, handle } = dayOne({ ctx: { input } });
  K.squads.hire('spears');
  run(game, 0.05);
  const feelPush = [];
  K.on('ui:open', (p) => feelPush.push(p.widget));
  input.state.command = true;
  handle.frame(1 / 60);
  run(game, 0.05);
  assert.equal(K.ui.radial.open, true);
  assert.equal(M.radialModel(K).open, true);
  input.state.order2 = true;
  handle.frame(1 / 60);
  assert.equal(K.ui.radial.active, M.ORDERS[1]);
  input.state.command = false;
  input.state.order2 = false;
  handle.frame(1 / 60);
  run(game, 0.05);
  assert.equal(K.ui.radial.open, false);
  assert.deepEqual(feelPush, ['radial']);
  assert.equal(K.squads.list()[0].order.kind, M.ORDERS[1]);
});

test('summary menu rows include nights, stats and time', () => {
  const { K } = dayOne();
  const rows = M.summary.rowsOf(K, { kills: 3, taken: 10.4 }, 75);
  assert.deepEqual(rows[0], { label: 'Nights', value: '1/2' });
  assert.ok(rows.some((r) => r.label === 'kills' && r.value === 3));
  assert.equal(rows[rows.length - 1].value, '1:15');
  const menu = M.summary.menu(K);
  assert.equal(menu.buttons[0].action, 'restart');
});
