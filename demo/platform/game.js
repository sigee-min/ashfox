import { createLifecycle } from './machine.js';
import { createRng } from './rng.js';

/**
 * Game interface of the viewer simulation platform: a fixed-step loop with entities,
 * events, sim-time timers and ordered systems. It runs headless: physics, graphics and
 * audio are optional (null physics skips the physics step; null graphics/audio become
 * no-op objects).
 */

const MAX_FRAME_DT = 0.1;
const MAX_STEPS = 8;
const LATE_ORDER = 100;
const EPS = 1e-9;

const NULL_HANDLE = Object.freeze({ alive: false, stop() {}, setRotation: () => false });
const NULL_RIGS = Object.freeze({
  isNull: true,
  prewarm: () => 0,
  acquire: () => null,
  release: () => {},
  stats: () => ({}),
  dispose: () => {},
});
const NULL_PROXY = Object.freeze({
  isNull: true,
  cap: 0,
  set: () => {},
  hide: () => {},
  alloc: () => -1,
  free: () => {},
});

/** No-op stand-in for graphics/audio: every method is callable and returns nothing useful. */
const createNullService = (kind) => {
  const known = {
    isNull: true,
    kind,
    root: null,
    spawnVfx: () => NULL_HANDLE,
    tracer: () => null,
    play: () => null,
    ...(kind === 'graphics' ? { rigs: NULL_RIGS, crowd: () => NULL_PROXY } : {}),
  };
  return new Proxy(known, {
    get: (target, key) => {
      if (Object.hasOwn(target, key)) return target[key];
      if (key === 'then' || typeof key === 'symbol') return undefined;
      return () => undefined;
    },
  });
};

/** Reads an entity or point position given as [x,y,z], {x,y,z} or e.position. */
const readPos = (value) => {
  const p = value?.position ?? value;
  if (!p) return null;
  if (Array.isArray(p) || ArrayBuffer.isView(p)) return [p[0], p[1] ?? 0, p[2]];
  if (typeof p.x === 'number') return [p.x, p.y ?? 0, p.z];
  return null;
};

/**
 * Event bus. `onError(where, name, err)` sees every caught failure (counted by the game);
 * the console warning stays once per function.
 */
const createEvents = (onError = null) => {
  const listeners = new Map();
  const logged = new WeakSet();
  const report = (name, fn, err, where = name === 'timer' ? 'timer' : 'listener') => {
    onError?.(where, name, err);
    if (!fn || logged.has(fn)) return;
    logged.add(fn);
    console.warn(`[game] listener for "${name}" failed:`, err);
  };
  return {
    on: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    emit: (name, payload) => {
      const set = listeners.get(name);
      if (!set || set.size === 0) return;
      for (const fn of [...set]) {
        try {
          fn(payload);
        } catch (err) {
          report(name, fn, err);
        }
      }
    },
    report,
    clear: () => listeners.clear(),
  };
};

const createTimers = (events, getTime, minPeriod) => {
  let list = [];
  let seq = 0;
  const add = (sec, fn, period) => {
    const timer = { id: (seq += 1), due: getTime() + Math.max(0, sec), fn, period, dead: false };
    list.push(timer);
    return () => {
      timer.dead = true;
    };
  };
  const run = () => {
    const now = getTime() + EPS;
    const due = list.filter((t) => !t.dead && t.due <= now);
    if (due.length === 0) return;
    due.sort((a, b) => a.due - b.due || a.id - b.id);
    for (const timer of due) {
      if (timer.dead) continue;
      if (timer.period == null) timer.dead = true;
      else timer.due += Math.max(minPeriod, timer.period);
      try {
        timer.fn();
      } catch (err) {
        events.report('timer', timer.fn, err);
      }
    }
    list = list.filter((t) => !t.dead);
  };
  return {
    after: (sec, fn) => add(sec, fn, null),
    every: (sec, fn) => add(sec, fn, sec),
    run,
    clear: () => {
      list = [];
    },
    get size() {
      return list.length;
    },
  };
};

const createSystems = () => {
  let list = [];
  let seq = 0;
  const add = (system) => {
    const entry = { ...system, order: system.order ?? 0, seq: (seq += 1), source: system };
    list = [...list, entry].sort((a, b) => a.order - b.order || a.seq - b.seq);
    return () => {
      list = list.filter((s) => s !== entry);
    };
  };
  return {
    add,
    all: () => list,
    clear: () => {
      list = [];
    },
  };
};

const buildEntityApi = (game, state) => {
  const finishDespawn = (e) => {
    game.entities.delete(e);
    try {
      e.onDespawn?.(game);
    } catch (err) {
      state.events.report('onDespawn', e.onDespawn, err);
    }
    try {
      e.dispose?.();
    } catch (err) {
      state.events.report('dispose', e.dispose, err);
    }
  };
  game.spawn = (e) => {
    e.id = state.nextId += 1;
    e.alive = true;
    if (!(e.tags instanceof Set)) e.tags = new Set(e.tags || []);
    game.entities.add(e);
    e.onSpawn?.(game);
    return e;
  };
  game.despawn = (e) => {
    if (!e || e.despawning || !game.entities.has(e)) return;
    e.despawning = true;
    e.alive = false;
    if (state.stepping) state.pending.push(e);
    else finishDespawn(e);
  };
  state.flush = () => {
    while (state.pending.length) finishDespawn(state.pending.shift());
  };
  game.query = (tag) => {
    const out = [];
    for (const e of game.entities) if (e.alive && e.tags.has(tag)) out.push(e);
    return out;
  };
  game.nearest = (pos, tag, maxDist = Infinity, filter = null) => {
    const origin = readPos(pos);
    if (!origin) return null;
    let best = null;
    let bestSq = maxDist * maxDist;
    for (const e of game.entities) {
      if (!e.alive || (tag != null && !e.tags.has(tag))) continue;
      const p = readPos(e);
      if (!p || (filter && !filter(e))) continue;
      const dx = p[0] - origin[0];
      const dy = p[1] - origin[1];
      const dz = p[2] - origin[2];
      const sq = dx * dx + dy * dy + dz * dz;
      if (sq <= bestSq) {
        bestSq = sq;
        best = e;
      }
    }
    return best ? { entity: best, dist: Math.sqrt(bestSq) } : null;
  };
};

const systemName = (system) => system.name ?? system.id ?? `order:${system.order}`;

/** Runs one system hook; a throw is counted and reported, then rethrown (unchanged behaviour). */
const runHook = (state, system, hook, ...args) => {
  try {
    system[hook](...args);
  } catch (err) {
    state.fail('system', systemName(system), err);
    throw err;
  }
};

/**
 * Sim step time: `game.dt` scaled by `game.timeScale` (the one slow-motion authority; hitstop
 * and menu slow-down set it). Systems flagged `realtime` get the unscaled tick.
 */
const simDt = (game) => game.dt * game.timeScale;

const runFixed = (game, state, late) => {
  for (const system of state.systems.all()) {
    if (!system.fixedUpdate || system.order >= LATE_ORDER !== late) continue;
    runHook(state, system, 'fixedUpdate', game, system.realtime ? game.dt : simDt(game));
  }
};

const dispatchCollisions = (game, physics) => {
  if (!physics?.drainCollisions) return;
  physics.drainCollisions((a, b, started) => {
    const ea = a?.data;
    const eb = b?.data;
    if (ea?.alive !== false) ea?.onCollision?.(b, started, game);
    if (eb?.alive !== false) eb?.onCollision?.(a, started, game);
    game.emit('collision', { a, b, started });
  });
};

const buildLoop = (game, state) => {
  const step = () => {
    state.stepping = true;
    try {
      runFixed(game, state, false);
      if (simDt(game) > 0) game.physics?.step(simDt(game));
      dispatchCollisions(game, game.physics);
      runFixed(game, state, true);
      state.flush();
    } finally {
      state.stepping = false;
    }
    game.frame += 1;
    game.time = game.frame * game.dt;
    state.timers.run();
    state.flush();
  };
  game.stepOnce = () => {
    if (game.lifecycle.state === 'disposed') return 0;
    step();
    return 1;
  };
  game.advance = (frameDt) => {
    if (game.lifecycle.state !== 'running') return 0;
    const raw = Number.isFinite(frameDt) ? Math.min(MAX_FRAME_DT, Math.max(0, frameDt)) : 0;
    const scaled = raw * game.speed;
    state.acc += scaled;
    let steps = 0;
    while (state.acc >= game.dt - EPS && steps < MAX_STEPS) {
      state.acc -= game.dt;
      step();
      steps += 1;
      if (game.lifecycle.state !== 'running') break;
    }
    if (steps >= MAX_STEPS) state.acc = Math.min(state.acc, game.dt);
    state.acc = Math.max(0, state.acc);
    const alpha = Math.min(1, state.acc / game.dt);
    for (const system of state.systems.all()) {
      if (system.frameUpdate) runHook(state, system, 'frameUpdate', game, scaled, alpha);
    }
    return steps;
  };
};

const buildControls = (game, state) => {
  const life = game.lifecycle;
  game.start = () => {
    if (life.state === 'idle') life.to('loading');
    if (life.state === 'loading') life.to('ready');
    if (life.state === 'ready' || life.state === 'ended') {
      game.result = null;
      life.to('running');
    }
    return game;
  };
  game.pause = () => {
    if (life.state === 'running') life.to('paused');
  };
  game.resume = () => {
    if (life.state === 'paused') life.to('running');
  };
  game.end = (result) => {
    if (!life.can('ended')) return false;
    game.result = result ?? null;
    life.to('ended');
    game.emit('end', game.result);
    return true;
  };
  game.setSpeed = (x) => {
    game.speed = Number.isFinite(x) ? Math.min(2, Math.max(0.25, x)) : 1;
    return game.speed;
  };
  game.getStats = () => {
    const byTag = {};
    let count = 0;
    for (const e of game.entities) {
      if (!e.alive) continue;
      count += 1;
      for (const tag of e.tags) byTag[tag] = (byTag[tag] || 0) + 1;
    }
    return { time: game.time, frame: game.frame, entities: count, byTag, state: life.state };
  };
  game.dispose = () => {
    if (life.state === 'disposed') return;
    for (const e of [...game.entities]) game.despawn(e);
    state.flush();
    for (const system of state.systems.all()) system.dispose?.(game);
    state.systems.clear();
    state.timers.clear();
    game.physics?.dispose?.();
    life.to('disposed');
    state.events.clear();
  };
};

export const createGame = ({
  physics = null,
  graphics = null,
  audio = null,
  seed = 1,
  dt = 1 / 60,
} = {}) => {
  let reporting = false;
  const fail = (where, name, err) => {
    game.errors += 1;
    // A failing 'error' listener is counted but never re-emitted (no recursion).
    if (reporting) return;
    reporting = true;
    try {
      events.emit('error', { where, name, err });
    } finally {
      reporting = false;
    }
  };
  const events = createEvents(fail);
  const game = {
    physics,
    graphics: graphics || createNullService('graphics'),
    audio: audio || createNullService('audio'),
    seed,
    dt,
    time: 0,
    frame: 0,
    speed: 1,
    timeScale: 1,
    result: null,
    errors: 0,
    rng: createRng(seed),
    entities: new Set(),
    on: events.on,
    emit: events.emit,
  };
  const state = {
    events,
    fail,
    nextId: 0,
    stepping: false,
    pending: [],
    acc: 0,
    flush: () => {},
    systems: createSystems(),
    timers: createTimers(events, () => game.time, dt),
  };
  game.lifecycle = createLifecycle((next, prev) => events.emit('lifecycle', { state: next, prev }));
  game.after = state.timers.after;
  game.every = state.timers.every;
  game.addSystem = state.systems.add;
  buildEntityApi(game, state);
  buildLoop(game, state);
  buildControls(game, state);
  return game;
};
