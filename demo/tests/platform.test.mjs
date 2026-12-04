import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chunkList, loadPlatform, makeBins } from './platform.fixtures.mjs';

/**
 * Node tests for the landing viewer platform core: rng, machine, lifecycle, physics with
 * real Rapier, and the game loop. Player input, the follow camera and the playable siege
 * game are covered by game.test.mjs.
 */

const { P, RAPIER, cleanup } = await loadPlatform('platform');
after(cleanup);
const { LAYER } = P;

const BODY_MASK = () => LAYER.TERRAIN | LAYER.STATIC | LAYER.CHARACTER | LAYER.DEBRIS;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const silenced = (fn) => {
  const { error, warn } = console;
  console.error = () => {};
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
};

// ---------------------------------------------------------------- rng

test('rng: same seed gives the same sequence, fork diverges', () => {
  const a = P.createRng(42);
  const b = P.createRng(42);
  const seqA = Array.from({ length: 16 }, () => a.next());
  const seqB = Array.from({ length: 16 }, () => b.next());
  assert.deepEqual(seqA, seqB);
  for (const v of seqA) assert.ok(v >= 0 && v < 1);
  const r = P.createRng(7);
  for (let i = 0; i < 200; i++) {
    const n = r.int(2, 5);
    assert.ok(Number.isInteger(n) && n >= 2 && n <= 5);
    const s = r.spread(3);
    assert.ok(s >= -3 && s < 3);
  }
  const fork = P.createRng(42).fork(1);
  assert.notDeepEqual(
    Array.from({ length: 4 }, () => fork.next()),
    seqA.slice(0, 4),
  );
});

// ---------------------------------------------------------------- machine

test('machine: transitions, events, time and history', () => {
  const log = [];
  const ctx = { log };
  const m = P.createMachine(
    {
      id: 'probe',
      initial: 'idle',
      states: {
        idle: {
          enter: () => log.push('enter idle'),
          exit: () => log.push('exit idle'),
          update: (c, dt) => c.log.push(`update idle ${dt}`),
          on: { alert: 'chase', maybe: (c, payload) => (payload?.go ? 'chase' : null) },
        },
        chase: {
          enter: (c, machine, payload) => log.push(`enter chase ${payload?.why ?? ''}`.trim()),
          exit: () => log.push('exit chase'),
          on: { calm: 'idle' },
        },
      },
    },
    ctx,
  );
  assert.equal(m.state, 'idle');
  assert.ok(m.is('idle'));
  m.update(0.25);
  m.update(0.25);
  assert.ok(Math.abs(m.time - 0.5) < 1e-9);
  assert.ok(log.includes('update idle 0.25'));

  assert.equal(m.send('unknown_event'), false);
  assert.equal(m.state, 'idle');
  m.send('maybe', { go: false });
  assert.equal(m.state, 'idle');

  assert.equal(m.send('alert'), true);
  assert.equal(m.state, 'chase');
  assert.equal(m.prev, 'idle');
  assert.equal(m.time, 0);
  assert.ok(m.is('idle', 'chase'));
  assert.ok(!m.is('idle'));
  assert.ok(log.indexOf('exit idle') < log.indexOf('enter chase'));

  assert.equal(m.send('calm'), true);
  assert.equal(m.send('maybe', { go: true }), true);
  assert.equal(m.state, 'chase');

  m.go('idle', { why: 'manual' });
  assert.equal(m.state, 'idle');
  const last = m.history[m.history.length - 1];
  assert.equal(last.from, 'chase');
  assert.equal(last.to, 'idle');
  for (let i = 0; i < 20; i++) m.go(i % 2 ? 'idle' : 'chase');
  assert.equal(m.history.length, 8);
});

test('machine: unknown state throws with id', () => {
  const m = P.createMachine({ id: 'probe', initial: 'idle', states: { idle: {} } }, {});
  assert.throws(() => m.go('nope'), /Unknown state nope in machine probe/);
  assert.equal(m.state, 'idle');
});

test('machine: throwing hook rethrows with id and state, state stays on target', () => {
  const m = P.createMachine(
    {
      id: 'bomb_probe',
      initial: 'idle',
      states: {
        idle: {},
        exploding: {
          enter: () => {
            throw new Error('boom');
          },
        },
      },
    },
    {},
  );
  assert.throws(
    () => m.go('exploding'),
    (err) => /bomb_probe/.test(err.message) && /exploding/.test(err.message),
  );
  assert.equal(m.state, 'exploding');
});

test('machine: go during enter is queued until the transition finishes', () => {
  const log = [];
  let m = null;
  m = P.createMachine(
    {
      id: 'queue_probe',
      initial: 'idle',
      states: {
        idle: { exit: () => log.push('exit idle') },
        a: {
          enter: (ctx, machine) => {
            log.push('enter a');
            machine.go('b');
            log.push('after go b');
          },
          exit: () => log.push('exit a'),
        },
        b: { enter: () => log.push('enter b') },
      },
    },
    {},
  );
  m.go('a');
  assert.equal(m.state, 'b');
  assert.deepEqual(log, ['exit idle', 'enter a', 'after go b', 'exit a', 'enter b']);
});

// ---------------------------------------------------------------- lifecycle

test('lifecycle: valid path, restart, dispose and invalid transitions', () => {
  let changes = 0;
  const life = P.createLifecycle(() => changes++);
  assert.equal(life.state, 'idle');
  assert.equal(life.can('running'), false);
  assert.throws(() => life.to('running'));
  assert.throws(() => life.to('paused'));
  for (const s of ['loading', 'ready', 'running', 'paused', 'running', 'ended', 'running']) {
    life.to(s);
    assert.equal(life.state, s);
  }
  assert.ok(changes >= 7);
  assert.equal(life.can('loading'), false);
  assert.throws(() => life.to('ready'));
  life.to('disposed');
  assert.equal(life.state, 'disposed');
  const other = P.createLifecycle(() => {});
  other.to('disposed');
  assert.equal(other.state, 'disposed');
});

// ---------------------------------------------------------------- physics

const SLOPE = (x, z) => 20 + 0.1 * x + 0.05 * z;

test('physics: terrain colliders match the voxel column sampler', () => {
  const manifest = { id: 'slope', size: 128, chunkSize: 64, heightMin: 0, heightMax: 40 };
  manifest.heightBin = {
    layout: 'column_top_u16',
    samplesPerAxis: 32,
    spacing: 2,
    decodeMin: 0,
    decodeMax: 40,
  };
  manifest.chunksPerAxis = 2;
  manifest.chunks = chunkList(manifest);
  const bins = makeBins(manifest, SLOPE);
  const sample = P.createHeightSampler(manifest, bins);
  const physics = P.createPhysics(RAPIER);
  try {
    P.buildTerrainColliders(physics, manifest, bins);
    physics.updateQueries();
    const points = [
      [-50.5, -40.5],
      [-10.5, 30.25],
      [0.5, 0.5],
      [12.5, -55.5],
      [40.75, 22.5],
      [60.5, 60.5],
    ];
    for (const [x, z] of points) {
      const expected = sample(x, z);
      const cx = Math.floor(x / 2) * 2 + 1;
      const cz = Math.floor(z / 2) * 2 + 1;
      assert.ok(Math.abs(expected - SLOPE(cx, cz)) < 0.01, `sampler at ${x},${z}`);
      const got = physics.groundHeight(x, z);
      assert.ok(finite(got), `groundHeight at ${x},${z} returned ${got}`);
      assert.ok(Math.abs(got - expected) < 0.05, `collider ${got} vs sampler ${expected}`);
    }
  } finally {
    physics.dispose();
  }
});

const addFloor = (physics) =>
  physics.addStaticBox({ center: [0, -0.5, 0], half: [40, 0.5, 40], layer: LAYER.TERRAIN });

test('physics: a static box blocks a raycast and carries its data', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    const data = { kind: 'structure', alias: 'probe_wall' };
    physics.addStaticBox({ center: [0, 1, 5], half: [2, 1, 0.5], data });
    physics.updateQueries();
    const hit = physics.raycast([0, 1, 0], [0, 0, 1], 20);
    assert.ok(hit, 'ray should hit the wall');
    assert.ok(Math.abs(hit.dist - 4.5) < 0.02, `dist ${hit.dist}`);
    assert.ok(Math.abs(hit.point[2] - 4.5) < 0.02);
    assert.equal(hit.data, data);
    assert.equal(physics.raycast([10, 1, 0], [0, 0, 1], 20), null);
    const masked = physics.raycast([0, 1, 0], [0, 0, 1], 20, { mask: LAYER.TERRAIN });
    assert.equal(masked, null);
  } finally {
    physics.dispose();
  }
});

test('physics: structure colliders from placements block rays', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    const manifest = {
      id: 'box',
      settlements: [
        {
          name: 'hold',
          at: [0, 0],
          padElevation: 2,
          radius: 10,
          placements: [
            {
              alias: 'tower',
              structure: 'watchtower',
              position: [0, 2, 0],
              facingDeg: 90,
              footprint: [4, 4],
              padElevation: 2,
            },
          ],
        },
      ],
    };
    P.buildStructureColliders(physics, manifest, {
      watchtower: { min: [-2, 0, -1], max: [2, 20, 1] },
    });
    physics.updateQueries();
    // Yawed 90 degrees, the local x extent (2 m) runs along world z.
    const alongZ = physics.raycast([0, 3, -10], [0, 0, 1], 30);
    assert.ok(alongZ, 'ray along z should hit the rotated structure');
    assert.ok(Math.abs(alongZ.dist - 8) < 0.05, `dist ${alongZ.dist}`);
    assert.equal(alongZ.data?.kind, 'structure');
    assert.equal(alongZ.data?.alias, 'tower');
    // The collider stops at min(6, aabb height) above the pad.
    assert.equal(physics.raycast([0, 9, -10], [0, 0, 1], 30), null);
  } finally {
    physics.dispose();
  }
});

test('physics: compiled .structure.json colliders let a capsule walk in and climb', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    // Pad-local compiled colliders: a floor, a wall with a 1-block door gap, then a flight of
    // quarter-block treads (the stepped stair geometry the compiler emits).
    const colliders = [
      { from: [-4, -1, -4], to: [4, 0, 14], material: 'stone' },
      { from: [-4, 0, 3], to: [-0.5, 3, 3.5], material: 'stone' },
      { from: [0.5, 0, 3], to: [4, 3, 3.5], material: 'stone' },
    ];
    for (let k = 0; k < 8; k++) {
      colliders.push({
        from: [-1, 0, 6 + k * 0.25],
        to: [1, 0.25 * (k + 1), 14],
        material: 'wood',
      });
    }
    const placement = { alias: 'house', structure: 'house', position: [0, 0, 0], facingDeg: 0 };
    const manifest = { settlements: [{ name: 's', padElevation: 0, placements: [placement] }] };
    const built = P.buildStructureColliders(
      physics,
      manifest,
      { house: { min: [-4, 0, -4], max: [4, 6, 14] } },
      { house: { unitsPerBlock: 1, colliders } },
    );
    assert.equal(built.length, colliders.length, 'one static box per compiled collider');
    assert.deepEqual(built.boundsOnly, [], 'no placement fell back to a bounds box');
    physics.updateQueries();
    const handle = physics.addKinematicCapsule({
      position: [0, 0.05, 0],
      radius: 0.3,
      height: 1.8,
      collidesWith: BODY_MASK(),
      data: { kind: 'probe' },
    });
    for (let i = 0; i < 240; i++) {
      physics.moveCharacter(handle, { x: 0, y: -0.05, z: 0.08 });
      physics.step(1 / 60);
    }
    const t = handle.body.translation();
    assert.ok(t.z > 9, `capsule should pass the door and climb the treads, z=${t.z}`);
    assert.ok(t.y > 1.5, `capsule should climb the treads, y=${t.y}`);
    physics.remove(handle);
  } finally {
    physics.dispose();
  }
});

test('physics: a placement without compiled colliders is reported, not silent', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    const placement = { alias: 'hut', structure: 'hut', position: [0, 0, 0], footprint: [4, 4] };
    const manifest = { settlements: [{ name: 's', placements: [placement] }] };
    const built = P.buildStructureColliders(physics, manifest, {}, {});
    assert.deepEqual(built.boundsOnly, ['hut']);
  } finally {
    physics.dispose();
  }
});

test('physics: a kinematic capsule walks into a wall and stops', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    addFloor(physics);
    physics.addStaticBox({ center: [0, 1.5, 5], half: [4, 1.5, 0.5] });
    physics.updateQueries();
    const handle = physics.addKinematicCapsule({
      position: [0, 0.05, 0],
      radius: 0.3,
      height: 1.8,
      collidesWith: BODY_MASK(),
      data: { kind: 'probe' },
    });
    let last = null;
    for (let i = 0; i < 180; i++) {
      last = physics.moveCharacter(handle, { x: 0, y: -0.05, z: 0.1 });
      physics.step(1 / 60);
    }
    const t = handle.body.translation();
    assert.ok(finite(t.x) && finite(t.y) && finite(t.z));
    assert.ok(t.z > 3.5, `capsule should have walked forward, z=${t.z}`);
    assert.ok(t.z < 4.5 - 0.3 + 0.05, `capsule should stop at the wall, z=${t.z}`);
    assert.ok(Math.abs(t.y) < 0.2, `capsule feet should stay on the floor, y=${t.y}`);
    assert.equal(last.grounded, true);
    physics.remove(handle);
  } finally {
    physics.dispose();
  }
});

test('physics: an explosion pushes a dynamic box away', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    addFloor(physics);
    const { body } = physics.addDynamicBody({
      position: [0, 0.26, 0],
      shape: { type: 'box', half: [0.25, 0.25, 0.25] },
      layer: LAYER.DEBRIS,
      collidesWith: BODY_MASK(),
      data: { kind: 'plank' },
    });
    for (let i = 0; i < 30; i++) physics.step(1 / 60);
    const before = body.translation();
    physics.updateQueries();
    const affected = physics.explode({ center: [-1.5, 0.2, 0], radius: 4, impulse: 6 });
    assert.ok(Array.isArray(affected) && affected.length >= 1);
    for (let i = 0; i < 20; i++) physics.step(1 / 60);
    const after = body.translation();
    assert.ok(after.x - before.x > 0.2, `box should move +x: ${before.x} -> ${after.x}`);
  } finally {
    physics.dispose();
  }
});

test('physics: collision events are drained with bound data', () => {
  const physics = P.createPhysics(RAPIER);
  try {
    const floorData = { kind: 'floor' };
    const floor = addFloor(physics);
    physics.bind(floor.collider ?? floor, floorData);
    const ballData = { kind: 'ball' };
    physics.addDynamicBody({
      position: [0, 2, 0],
      shape: { type: 'ball', r: 0.2 },
      layer: LAYER.PROJECTILE,
      collidesWith: BODY_MASK(),
      ccd: true,
      events: true,
      data: ballData,
    });
    const seen = [];
    for (let i = 0; i < 90; i++) {
      physics.step(1 / 60);
      physics.drainCollisions((a, b, started) => seen.push({ a: a.data, b: b.data, started }));
    }
    const hit = seen.find((s) => s.started && (s.a === ballData || s.b === ballData));
    assert.ok(hit, 'ball should report a started contact');
  } finally {
    physics.dispose();
  }
});

// ---------------------------------------------------------------- game

const newGame = (opts = {}) => {
  const physics = P.createPhysics(RAPIER);
  const game = P.createGame({ physics, seed: 3, ...opts });
  return { physics, game };
};

test('game: fixed-step count, clamp and setSpeed', () => {
  const { game } = newGame();
  try {
    const ticks = { fixed: 0, frame: 0 };
    game.addSystem({
      name: 'count',
      order: 10,
      fixedUpdate: () => ticks.fixed++,
      frameUpdate: () => ticks.frame++,
    });
    game.start();
    assert.equal(game.lifecycle.state, 'running');
    assert.equal(game.advance(3 / 60 + 1e-6), 3);
    assert.equal(ticks.fixed, 3);
    assert.equal(ticks.frame, 1);
    assert.ok(Math.abs(game.time - 3 / 60) < 1e-9);

    game.setSpeed(0.5);
    assert.equal(game.advance(4 / 60 + 1e-6), 2);
    game.setSpeed(10);
    assert.equal(game.advance(2 / 60 + 1e-6), 4);
    game.setSpeed(1);

    game.pause();
    assert.equal(game.lifecycle.state, 'paused');
    const pausedAt = game.time;
    assert.ok(!game.advance(1 / 60 + 1e-6));
    assert.equal(game.time, pausedAt);
    game.resume();
    assert.equal(game.lifecycle.state, 'running');

    const clamped = game.advance(5);
    assert.ok(clamped >= 5 && clamped <= 8, `clamped steps ${clamped}`);
  } finally {
    game.dispose();
  }
});

test('game: systems run sorted by order around the physics step', () => {
  const { game } = newGame();
  try {
    const order = [];
    game.addSystem({ name: 'late', order: 150, fixedUpdate: () => order.push('late') });
    game.addSystem({ name: 'early', order: 5, fixedUpdate: () => order.push('early') });
    game.addSystem({ name: 'mid', order: 50, fixedUpdate: () => order.push('mid') });
    game.start();
    game.stepOnce();
    assert.deepEqual(order, ['early', 'mid', 'late']);
  } finally {
    game.dispose();
  }
});

test('game: timers run on sim time and cancel', () => {
  const { game } = newGame();
  try {
    game.start();
    let once = 0;
    let cancelled = 0;
    let repeats = 0;
    game.after(0.1, () => once++);
    const cancel = game.after(0.2, () => cancelled++);
    const stopEvery = game.every(0.05, () => repeats++);
    for (let i = 0; i < 6; i++) game.stepOnce();
    cancel();
    for (let i = 0; i < 54; i++) game.stepOnce();
    assert.equal(once, 1);
    assert.equal(cancelled, 0);
    assert.ok(repeats >= 19 && repeats <= 21, `every fired ${repeats} times`);
    stopEvery();
    const frozen = repeats;
    for (let i = 0; i < 30; i++) game.stepOnce();
    assert.equal(repeats, frozen);
  } finally {
    game.dispose();
  }
});

test('game: spawn, query, events and deferred despawn', () => {
  const { game } = newGame();
  try {
    let spawned = 0;
    let despawned = 0;
    const a = game.spawn({ tags: new Set(['goblin']), onSpawn: () => spawned++ });
    const b = game.spawn({ onDespawn: () => despawned++ });
    assert.equal(spawned, 1);
    assert.ok(a.alive && b.alive);
    assert.ok(b.id > a.id);
    assert.ok(b.tags instanceof Set);
    assert.deepEqual(game.query('goblin'), [a]);
    assert.equal(game.getStats().byTag.goblin, 1);

    const seen = [];
    const off = game.on('ping', (p) => seen.push(p));
    game.on('ping', () => {
      throw new Error('listener failure');
    });
    silenced(() => game.emit('ping', 1));
    off();
    silenced(() => game.emit('ping', 2));
    assert.deepEqual(seen, [1]);

    let stillThere = null;
    game.addSystem({ name: 'kill', order: 20, fixedUpdate: (g) => b.alive && g.despawn(b) });
    game.addSystem({
      name: 'observe',
      order: 120,
      fixedUpdate: (g) => {
        if (stillThere === null) stillThere = g.entities.has(b);
      },
    });
    game.start();
    game.stepOnce();
    assert.equal(stillThere, true, 'despawn during a step is deferred to its end');
    assert.equal(game.entities.has(b), false);
    assert.equal(despawned, 1);
    assert.equal(game.getStats().entities, 1);

    game.despawn(a);
    assert.equal(game.entities.has(a), false);
  } finally {
    game.dispose();
  }
  assert.equal(game.lifecycle.state, 'disposed');
});
