import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlatform, viewerModule } from './platform.fixtures.mjs';
import { META, STRINGS, LAYOUT, UNITS } from './kitcore.fixtures.mjs';

/**
 * P4 kit body and combat (contract §6.1–6.2): verbatim maths parity against the siege
 * functions (same inputs, same outputs, real Rapier for the mover and wall debris), role
 * resolution, rail and the KCC budget, ray shots, status stacking, a blast over props and
 * portals.
 */

const k = (f) => viewerModule('kit', f);
/**
 * fixtures/siegeref holds the pre-kit siege modules the parity tests compare against: actor,
 * combat, util, defences, remains, layout and tune (nothing else is loaded). It is not fully
 * frozen: actor.js and util.js import the live `platform/machine.js` and `platform/actors.js`
 * (createMachine, faceYaw, createRig), so a change there moves both sides of a comparison.
 */
const s = (f) => JSON.stringify(new URL(`./fixtures/siegeref/${f}`, import.meta.url).pathname);
const { P, RAPIER, cleanup } = await loadPlatform(
  'kitbody',
  `
  export * as KIT from ${k('index.js')};
  export * as STEER from ${k('body/steer.js')};
  export { createBody } from ${k('body/body.js')};
  export { resolveRoles } from ${k('body/anim.js')};
  export * as BAL from ${k('combat/ballistic.js')};
  export { segCapsule } from ${k('combat/shotdefs.js')};
  export { createProps } from ${k('world/props.js')};
  export { createPortals } from ${k('world/portals.js')};
  export { createRemains } from ${k('body/remains.js')};
  export * as SA from ${s('actor.js')};
  export * as SC from ${s('combat.js')};
  export * as SU from ${s('util.js')};
  export * as SD from ${s('defences.js')};
  export * as SR from ${s('remains.js')};
  export { isOutside as siegeOutside } from ${s('layout.js')};
`,
);
after(cleanup);
const { KIT, STEER, BAL, SA, SC, SU, SD, SR, THREE } = P;

const DT = 1 / 60;
const BRUTE = { ...UNITS.raider };
delete BRUTE.brain;
const TEST_UNITS = { _biped: UNITS._biped, captain: UNITS.captain, raider: BRUTE };

const spec = (over = {}) => ({
  meta: META,
  strings: STRINGS,
  sim: { rng: 'legacy', move: 'inline' },
  modules: ['body', 'anim', 'health', 'factions', 'combat', 'remains'],
  tables: { units: TEST_UNITS },
  layout: LAYOUT,
  hero: { arch: 'captain', at: 'layout.playerSpawn' },
  ...over,
});

const groundWorld = () => {
  const physics = P.createPhysics(RAPIER);
  physics.addStaticBox({ center: [0, -0.5, 0], half: [300, 0.5, 300], layer: P.LAYER.TERRAIN });
  return physics;
};

const boot = (sp = spec(), { seed = 5, physics = null } = {}) => {
  const game = P.createGame({ seed, physics });
  KIT.defineGame(sp).setup(game, { lang: 'en' });
  game.start();
  return { game, K: game.kit };
};

const SPOTS = [
  [1.2, -20.5],
  [-1.4, -21],
  [0.4, -19.2],
  [2.6, -22.4],
  [-3, -18],
  [0.1, -24.6],
];
const spawnAll = (K) => SPOTS.map(([x, z]) => K.units.spawn('raider', { x, z }));
const snap = (K) => K.store.with('unit').map((u) => [u.id, u.hp, u.knock.x, u.knock.z, u.dead]);

// ------------------------------------------------------------ maths parity (pure)

test('steer: seekVel and turnTo are bit-identical to siege seek and turnTo', () => {
  const rng = P.createRng(3);
  for (let i = 0; i < 300; i += 1) {
    const e = { position: { x: rng.spread(5), z: rng.spread(5) }, yaw: rng.spread(3), alive: true };
    const crowd = [e];
    for (let j = rng.int(0, 6); j > 0; j -= 1) {
      crowd.push({
        alive: j !== 3,
        position: { x: e.position.x + rng.spread(1.5), z: e.position.z + rng.spread(1.5) },
      });
    }
    const goal = { x: rng.spread(8), z: rng.spread(8) };
    const opts = { stopAt: rng.range(0, 1), crowd };
    const speed = rng.range(1, 6);
    const want = SA.seek(null, e, goal, speed, opts);
    assert.deepEqual(STEER.seekVel(e, goal, speed, opts), want);
    const visit = (self, fn) => crowd.forEach(fn);
    assert.deepEqual(STEER.seekVel(e, goal, speed, { ...opts, crowd: visit }), want);
    const a = { ...e, position: { ...e.position } };
    const b = { ...e, position: { ...e.position } };
    SA.turnTo(a, goal, 8, DT);
    STEER.turnTo(b, goal, 8, DT);
    assert.equal(b.yaw, a.yaw);
  }
});

test('ballistic: solveBallistic, solveLead and arcHeightAt match siege; aimShot leads', () => {
  const rng = P.createRng(11);
  for (let i = 0; i < 300; i += 1) {
    const from = [rng.spread(10), rng.range(0, 4), rng.spread(10)];
    const to = [rng.spread(40), rng.range(-2, 6), rng.spread(40)];
    const speed = rng.range(8, 30);
    const high = i % 3 === 0;
    assert.deepEqual(
      BAL.solveBallistic(from, to, speed, 9.81, high),
      SU.solveBallistic(from, to, speed, 9.81, high),
    );
    const target = {
      position: { x: to[0], y: to[1], z: to[2] },
      velocity: { x: rng.spread(3), z: rng.spread(3) },
    };
    const sol = SU.solveLead(from, target, 1.1, speed, 9.81, high);
    assert.deepEqual(BAL.solveLead(from, target, 1.1, speed, 9.81, high), sol);
    if (sol) {
      const d = rng.range(0, 30);
      assert.equal(BAL.arcHeightAt(from, sol, d, 9.81), SU.arcHeightAt(from, sol, d, 9.81));
      assert.deepEqual(BAL.aimShot(from, target, { speed, g: 9.81, high }), sol);
    }
  }
});

test('segCapsule: closest approach of a segment to a vertical capsule axis', () => {
  const base = { x: 0, y: 0, z: 0 };
  assert.equal(P.segCapsule([-2, 1, 0], [2, 1, 0], base, 1.8, 0.4), 0.5);
  assert.equal(P.segCapsule([-2, 1, 1], [2, 1, 1], base, 1.8, 0.4), null, 'passes beside');
  assert.equal(P.segCapsule([-2, 3, 0], [2, 3, 0], base, 1.8, 0.4), null, 'passes above');
  const t = P.segCapsule([0, 1, -4], [0, 1, 4], base, 1.8, 0.5);
  assert.ok(Math.abs(t - 0.5) < 1e-12);
});

// ------------------------------------------------------------ mover parity (Rapier)

test('body.move is bit-identical to siege moveActor on real Rapier (gravity, knock)', () => {
  const run = (useKit) => {
    const physics = groundWorld();
    physics.addStaticBox({ center: [3, 0.5, 0], half: [0.5, 0.5, 3], layer: P.LAYER.STATIC });
    const e = {
      position: new THREE.Vector3(0, 0.8, 0),
      prev: new THREE.Vector3(0, 0.8, 0),
      knock: { x: 2.5, z: -1 },
      vy: 0,
      grounded: false,
      velocity: { x: 0, z: 0 },
    };
    e.kcc = physics.addKinematicCapsule({
      position: [0, 0.8, 0],
      radius: 0.34,
      height: 1.95,
      data: e,
    });
    const body = P.createBody({ svc: { physics }, spec: {}, L: {} });
    const out = [];
    for (let i = 0; i < 180; i += 1) {
      const vx = Math.sin(i * 0.05) * 4;
      const vz = Math.cos(i * 0.03) * 3;
      if (useKit) body.move(e, vx, vz, DT);
      else SA.moveActor({ physics }, e, vx, vz, DT);
      physics.step(DT);
      out.push([e.position.x, e.position.y, e.position.z, e.grounded, e.velocity.x]);
    }
    physics.dispose?.();
    return out;
  };
  assert.deepEqual(run(true), run(false));
});

test('body: rail fallback without physics; deferred KCC budget rotates across units', () => {
  const { K: H } = boot();
  const e = H.units.spawn('raider', { x: 0, z: -20 });
  const x0 = e.position.x;
  H.body.move(e, 3, 0, 0.5);
  assert.equal(e.position.x, x0 + 1.5, 'null physics moves on the rail');
  assert.ok(H.body.counts.rail >= 1);

  const physics = groundWorld();
  const sp = spec({ sim: { rng: 'streams', move: 'deferred' }, perf: { kccPerStep: 3 } });
  sp.modules = [...sp.modules, 'lod'];
  const { K, game } = boot(sp, { physics });
  const units = spawnAll(K);
  const starts = units.map((u) => u.position.x);
  K.systems.add({
    id: 'drive',
    phase: 'brain',
    run: () => units.forEach((u) => K.body.drive(u, 1, 0)),
  });
  const viaKcc = [];
  const move = K.body.move;
  K.body.move = (u, ...rest) => {
    viaKcc.push(u.id);
    return move(u, ...rest);
  };
  game.stepOnce();
  assert.equal(viaKcc.length, 3, 'KCC moves capped by perf.kccPerStep');
  assert.equal(K.body.counts.rail, 3, 'the rest ride the rail');
  const first = viaKcc.splice(0);
  game.stepOnce();
  assert.notDeepEqual(viaKcc, first, 'the cursor rotates');
  assert.equal(new Set([...first, ...viaKcc]).size, 6, 'two steps cover every unit');
  assert.deepEqual(
    units.map((u, i) => u.position.x > starts[i]),
    units.map(() => true),
    'every unit advanced along +x',
  );
});

// ------------------------------------------------------------ combat parity

test('health.hurt matches siege hurtActor (dealt, hp, knock) for non-lethal hits', () => {
  const { K } = boot();
  const rng = P.createRng(8);
  for (const u of spawnAll(K)) {
    for (let i = 0; i < 4; i += 1) {
      const info = {
        from: { position: { x: rng.spread(5), z: -20 + rng.spread(5) } },
        knock: rng.range(0.5, 5),
        kind: 'melee',
      };
      const twin = {
        alive: true,
        dead: false,
        hp: u.hp,
        position: { ...u.position },
        knock: { ...u.knock },
        knockScale: u.knockScale,
      };
      const amt = rng.range(1, 6);
      const want = SA.hurtActor({ game: { emit() {} } }, twin, amt, info);
      assert.equal(K.health.hurt(u, amt, info), want);
      assert.deepEqual([u.hp, u.knock.x, u.knock.z], [twin.hp, twin.knock.x, twin.knock.z]);
    }
  }
});

test('health.kill: corpse, unit:death before unit:damage, despawn at flush', () => {
  const { K, game } = boot();
  const e = K.units.spawn('raider', { x: 0, z: -20 });
  const seen = [];
  for (const ev of ['unit:death', 'unit:damage', 'unit:hurt'])
    K.on(ev, (p) => seen.push([ev, p.e === e]));
  const dealt = K.health.hurt(e, 999, { from: K.units.player, kind: 'melee' });
  assert.equal(dealt, e.maxHp ?? dealt);
  assert.deepEqual(seen, [
    ['unit:death', true],
    ['unit:damage', true],
  ]);
  assert.ok(e.dead && e.hp === 0 && e.corpse);
  assert.equal(K.remains.corpses().length, 1);
  game.stepOnce();
  assert.equal(e.alive, false);
});

const siegeOf = (K) => ({
  game: {
    query: (f) => K.store.with('unit').filter((u) => u.faction === f && u.alive),
    emit() {},
  },
  physics: { explode() {} },
  walls: [],
});

test('factions.nearestFoe, combat.sweep and blast match siege nearestFoe, meleeSweep, blast', () => {
  const A = boot();
  const B = boot();
  spawnAll(A.K);
  spawnAll(B.K);
  const S = siegeOf(B.K);
  const SA_ = siegeOf(A.K);
  for (const e of A.K.store.with('unit')) {
    for (const [range, cone] of [
      [Infinity, 360],
      [3, 360],
      [6, 90],
      [12, 40],
    ]) {
      assert.equal(A.K.factions.nearestFoe(e, range, cone), SC.nearestFoe(SA_, e, range, cone));
    }
  }
  const pa = A.K.units.player;
  const pb = B.K.units.player;
  for (const [x, z, yaw] of [
    [0, -21, 0],
    [1, -19, Math.PI],
    [-2, -20, 1],
  ]) {
    pa.position.set(x, pa.position.y, z);
    pb.position.set(x, pb.position.y, z);
    pa.yaw = pb.yaw = yaw;
    const opts = { reach: 2.2, arcDeg: 140, damage: 4, knock: 1.6 };
    const hitA = A.K.combat.sweep(pa, opts).map((u) => u.id);
    const hitB = SC.meleeSweep(S, pb, opts).map((u) => u.id);
    assert.deepEqual(hitA, hitB);
    assert.deepEqual(snap(A.K), snap(B.K));
  }
  const center = [0.5, A.K.units.player.position.y + 1.2, -20.5];
  const opts = { radius: 4, damage: 6, from: pa, factions: ['horde', 'defenders'] };
  const na = A.K.combat.blast(center, opts);
  const nb = SC.blast(S, center, { ...opts, from: pb });
  assert.equal(na, nb);
  assert.ok(na > 0);
  assert.deepEqual(snap(A.K), snap(B.K));
});

// ------------------------------------------------------------ anim, status, shots

test('anim roles: first present candidate wins; headless takes the first candidate', () => {
  const rig = { has: (n) => ['goblin_idle', 'biped_death_back'].includes(n) };
  const anim = {
    idle: ['missing_idle', 'goblin_idle', 'biped_idle'],
    walk: ['goblin_walk', 'biped_walk'],
    attack: { slash: ['slash'], heavy: 'overhead' },
    death: [['biped_death_front'], ['biped_death_back']],
    secs: { slash: 0.7 },
  };
  assert.deepEqual(P.resolveRoles(rig, anim), {
    idle: 'goblin_idle',
    walk: 'goblin_walk',
    'attack.slash': 'slash',
    'attack.heavy': 'overhead',
    death: ['biped_death_front', 'biped_death_back'],
  });
  assert.equal(P.resolveRoles(null, anim).idle, 'missing_idle');
});

test('status: add stacks to maxStacks, mods compose per stack, expire on time', () => {
  const sp = spec({
    tables: {
      units: TEST_UNITS,
      status: {
        rage: { dur: 1, stack: 'add', maxStacks: 3, mods: { damage: 1.2 } },
        slowed: { dur: 0.5, mods: { speed: 0.5 } },
      },
    },
  });
  sp.modules = [...sp.modules, 'status'];
  const { K, game } = boot(sp);
  const e = K.units.spawn('raider', { x: 0, z: -20 });
  const expired = [];
  K.on('status:expire', ({ id }) => expired.push(id));
  for (let i = 0; i < 4; i += 1) K.status.apply(e, 'rage');
  K.status.apply(e, 'slowed');
  K.status.apply(e, 'slowed');
  assert.equal(K.status.stacks(e, 'rage'), 3);
  assert.equal(K.status.stacks(e, 'slowed'), 1);
  const m = K.status.mods(e);
  assert.ok(Math.abs(m.damage - 1.6) < 1e-9);
  assert.equal(m.speed, 0.5);
  for (let i = 0; i < 40; i += 1) game.stepOnce();
  assert.deepEqual(expired, ['slowed']);
  for (let i = 0; i < 40; i += 1) game.stepOnce();
  assert.deepEqual(expired, ['slowed', 'rage']);
  assert.equal(K.status.mods(e).damage, 1);
});

test('shots: a ray shot hits the first foe capsule on its path, with status', () => {
  const sp = spec({
    tables: {
      units: TEST_UNITS,
      status: { slowed: { dur: 2, mods: { speed: 0.5 } } },
      shots: {
        arrow: {
          mode: 'ray',
          speed: 30,
          gravity: false,
          damage: 12,
          radius: 0.1,
          status: { id: 'slowed' },
        },
      },
    },
  });
  sp.modules = [...sp.modules, 'status', 'shots'];
  const { K, game } = boot(sp);
  const p = K.units.player;
  const near = K.units.spawn('raider', { x: p.position.x, z: p.position.z - 6 });
  const far = K.units.spawn('raider', { x: p.position.x, z: p.position.z - 9 });
  const hp = [near.hp, far.hp];
  const hits = [];
  K.on('shot:hit', ({ e }) => hits.push(e.id));
  const from = [p.position.x, p.position.y + 1.2, p.position.z - 0.6];
  const shot = K.shots.fire('arrow', p, from, { target: far });
  assert.ok(shot, 'aimed');
  for (let i = 0; i < 40 && !hits.length; i += 1) game.stepOnce();
  assert.deepEqual(hits, [near.id], 'the nearer capsule on the line is hit first');
  assert.equal(near.hp, hp[0] - 12);
  assert.equal(far.hp, hp[1]);
  assert.ok(K.status.has(near, 'slowed'));
});

// ------------------------------------------------------------ props and portals

const wallWorld = () => {
  const physics = groundWorld();
  const game = P.createGame({ seed: 9, physics });
  return { physics, game };
};

test('props: a blasted wall bursts stakes and topples its ladder exactly like siege', () => {
  const half = [1.5, 1.2, 0.25];
  const at = { x: 3, z: 10 };
  // Kit side.
  const kw = wallWorld();
  const events = [];
  const K = {
    game: kw.game,
    svc: { physics: kw.physics, graphics: kw.game.graphics },
    rng: () => kw.game.rng,
    store: { add() {}, attach() {} },
    emit: (n, p) => events.push([n, p]),
    L: {},
  };
  K.remains = P.createRemains(K, {});
  const props = P.createProps(K);
  const wall = props.destructible({ model: 'palisade_wall', at, half, hp: 100, kind: 'wall' });
  const ladder = props.staticProp('siege_ladder', {
    x: at.x,
    z: 11,
    scale: 1.4,
    half: [0.45, 1.2, 0.2],
  });
  ladder.rig.object.position.z = 11.25;
  ladder.rig.object.rotation.x = -0.4;
  props.attach(wall, ladder);
  // Siege side: same colliders in the same order.
  const sw = wallWorld();
  const S = {
    game: sw.game,
    physics: sw.physics,
    rng: sw.game.rng,
    graphics: sw.game.graphics,
    shared: {},
    ctx: {},
    audio: { play() {} },
    layout: { sectionWidth: 3 },
    stats: { wallsLost: 0 },
    breaches: [],
    loops: new Set(),
  };
  SR.installRemains(S);
  const mk = (pos, h) => {
    const e = {
      position: new THREE.Vector3(pos.x, pos.y, pos.z),
      rig: { object: new THREE.Group(), dispose() {} },
    };
    e.rig.object.position.copy(e.position);
    e.collider = sw.physics.addStaticBox({
      center: [pos.x, pos.y + h[1], pos.z],
      half: h,
      layer: P.LAYER.STATIC,
      data: e,
    });
    return sw.game.spawn(e);
  };
  const sWall = Object.assign(mk(wall.position, half), {
    hp: 100,
    maxHp: 100,
    section: { i: 0 },
    broken: false,
  });
  sWall.ladder = mk(ladder.position, [0.45, 1.2, 0.2]);
  sWall.ladder.rig.object.position.z = 11.25;
  sWall.ladder.rig.object.rotation.x = -0.4;

  const blastAt = { x: 2, z: 12 };
  props.damage(wall, 60, { blastAt });
  SD.damageWall(S, sWall, 60, { blastAt });
  assert.equal(wall.hp, sWall.hp);
  assert.ok(!wall.broken);
  props.damage(wall, 60, { blastAt });
  SD.damageWall(S, sWall, 60, { blastAt });
  assert.ok(wall.broken && sWall.broken);
  assert.equal(K.remains.debrisList().length, 5, '4 stakes + the ladder');
  assert.equal(kw.game.rng.next(), sw.game.rng.next(), 'same draws in the same order');
  for (let i = 0; i < 45; i += 1) {
    kw.physics.step(DT);
    sw.physics.step(DT);
  }
  const pose = (list) =>
    list.map((d) => {
      const t = d.handle.body.translation();
      return [d.life, t.x, t.y, t.z];
    });
  assert.deepEqual(pose(K.remains.debrisList()), pose(S.debris));
  assert.deepEqual(
    events.filter(([n]) => n.startsWith('prop:')).map(([n]) => n),
    ['prop:damage', 'prop:damage', 'prop:broken'],
  );
});

test('blast over props: damages intact props in order, breaks one, opens a portal', () => {
  const physics = groundWorld();
  const sp = spec();
  sp.modules = [...sp.modules, 'props', 'portals'];
  const { K, game } = boot(sp, { physics });
  const B = K.L.barrier('palisade');
  const [s0, s1] = B.sections;
  const mk = (sec) =>
    K.props.destructible({
      model: 'palisade_wall',
      at: { x: sec.x, z: sec.z },
      half: [1.5, 1.2, 0.25],
      hp: 100,
      kind: 'wall',
      tags: ['wall'],
      portal: { barrier: 'palisade', half: 1.35 },
    });
  const w0 = mk(s0);
  const w1 = mk(s1);
  const order = [];
  const opened = [];
  K.on('prop:damage', ({ p }) => order.push(p === w0 ? 0 : 1));
  K.on('portal:open', (e) => opened.push(e));
  const c = { x: s0.x, y: w0.position.y + 1, z: s0.z + 1 };
  K.combat.blast([c.x, c.y, c.z], {
    radius: 4.5,
    damage: 0,
    propDamage: 120,
    from: K.units.player,
  });
  assert.deepEqual(order, [0, 1], 'registration order');
  assert.ok(w0.broken, 'the near section breaks');
  assert.ok(!w1.broken && w1.hp < 100, 'the far one is damaged');
  assert.deepEqual(K.props.list('wall'), [w0, w1], 'broken props stay listed');
  assert.equal(K.props.nearest(w0.position, 'wall'), w1);
  assert.equal(opened.length, 1);
  const open = K.portals.open('palisade');
  assert.deepEqual(
    open.map((o) => o.kind),
    ['gate', 'breach'],
  );
  assert.equal(open[1].x, s0.x);
  const before = w1.hp;
  assert.equal(K.props.repair(w1, 500), 100 - before);
  assert.equal(w1.hp, 100);
  game.stepOnce();
  assert.equal(w0.alive, false);
  assert.equal(K.remains.debrisList().length, 4);
});

test('portals: isOutside, crossGoal and gateGoal match the siege maths', () => {
  const L = { lineZ: 7, lineX: 1, gateHalf: 2.2 };
  const K = { emit() {}, L: {} };
  const pt = P.createPortals(K);
  pt.barrier('palisade', { axis: 'z', at: 7, outside: 1, centre: 1, gateHalf: 2.2 });
  pt.addOpening('palisade', { x: -6, half: 1.35 });
  const breaches = [{ x: -6, half: 1.35, kind: 'breach' }];
  // Siege horde breachGoal and allies crossGoal, copied verbatim (they are not exported).
  const out = (p) => P.siegeOutside(L, p);
  const breachGoal = (e) => {
    let best = null;
    for (const o of [{ x: L.lineX, half: L.gateHalf, kind: 'gate' }, ...breaches]) {
      const d = Math.abs(o.x - e.position.x) + (o.kind === 'gate' ? 0 : -1);
      if (!best || d < best.d) best = { o, d };
    }
    const o = best.o;
    const aligned = Math.abs(e.position.x - o.x) < o.half - 0.35;
    const dir = out(e.position) ? -1 : 1;
    const near = (L.lineZ - e.position.z) * dir < 3.5;
    const x = o.x + (e.lane || 0) * (o.half - 0.6);
    if (aligned && near) return { x, z: L.lineZ + dir * 4 };
    return { x, z: L.lineZ - dir * 2.6 };
  };
  const crossGoal = (p) => {
    const o = out(p);
    const aligned = Math.abs(p.x - L.lineX) < L.gateHalf - 0.6;
    const near = Math.abs(p.z - L.lineZ) < 2;
    return { x: L.lineX, z: L.lineZ + ((aligned && near) !== o ? 1.5 : -1.5) };
  };
  const rng = P.createRng(21);
  for (let i = 0; i < 400; i += 1) {
    const p = { x: rng.spread(12), z: 7 + rng.spread(6) };
    const e = { position: p, lane: rng.spread(1) };
    assert.equal(pt.isOutside('palisade', p), out(p));
    assert.deepEqual(pt.crossGoal(e, 'palisade'), breachGoal(e));
    assert.deepEqual(pt.gateGoal(p, 'palisade'), crossGoal(p));
  }
  assert.ok(pt.sameSide('palisade', { x: 0, z: 9 }, { x: 5, z: 20 }));
  const dest = { x: 3, z: 20 };
  assert.equal(pt.crossGoal({ position: { x: 0, z: 9 } }, 'palisade', dest), dest);
  pt.barrier('west', { axis: 'x', at: -10, outside: -1, centre: 0, gateHalf: 2 });
  assert.ok(pt.isOutside('west', { x: -12, z: 0 }));
  assert.deepEqual(pt.gateGoal({ x: -9.5, z: 0.2 }, 'west'), { x: -11.5, z: 0 });
});
