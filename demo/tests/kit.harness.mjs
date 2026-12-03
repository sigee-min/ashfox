/**
 * Generic headless harness for viewer games (kit contract §11.1). It boots any registered
 * game definition on a fixture world with real Rapier physics, fake assets, null graphics and
 * audio, scripted input, a real follow camera, a recording null HUD, null widgets and a null
 * sky, then drives it frame by frame the way `platform/session.js` does.
 *
 * `H.K` is `game.kit` (every game is built with `defineGame`). Bots (see kit.bots.mjs) and replays feed the same scripted input, so every player choice is in
 * the input log.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createFakeAssets,
  isFinitePos,
  loadPlatform,
  recordingHud,
  roundDeep,
  viewerModule,
} from './platform.fixtures.mjs';
import { resolveBot } from './kit.bots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const demoDir = path.join(here, '..');

/** Exports `names` from `demo/<rel>` only when the file exists and mentions each name. */
const optionalExports = (rel, names) => {
  const abs = path.join(demoDir, rel);
  if (!existsSync(abs)) return '';
  const text = readFileSync(abs, 'utf8');
  const have = names.filter((n) => new RegExp(`\\b${n}\\b`).test(text));
  return have.length ? `export { ${have.join(', ')} } from ${JSON.stringify(abs)};\n` : '';
};

/** Bundle source: platform deps, the game registry and (when present) the kit surface. */
const kitExports = () => {
  const p = (file) => viewerModule('platform', file);
  const kitIndex = path.join(demoDir, 'kit/index.js');
  return [
    `export { createInput, createScriptedInput, ACTIONS } from ${p('input.js')};`,
    `export { createFollowCamera } from ${p('follow.js')};`,
    `export { createHud, createNullHud } from ${p('hud.js')};`,
    `export { getGameDef, listGames, GAMES } from ${viewerModule('games', 'index.js')};`,
    existsSync(kitIndex) ? `export * as KIT from ${JSON.stringify(kitIndex)};` : '',
    optionalExports('platform/widgets.js', ['createNullWidgets']),
    optionalExports('platform/sky.js', ['createNullSky']),
    optionalExports('kit/world/layout.js', ['resolveLayout', 'nonFinite']),
    optionalExports('kit/lint.js', ['collectRefs']),
  ].join('\n');
};

/** Bundles platform + games (+ kit) for Node. Returns `{ P, RAPIER, cleanup }`. */
export const loadKit = (name = 'kit') => loadPlatform(name, kitExports());

/** World fixture module `fixtures/worlds/<world>.mjs`. */
export const loadWorld = async (world) => {
  const file = path.join(here, 'fixtures/worlds', `${world}.mjs`);
  if (!existsSync(file)) throw new Error(`no world fixture for ${world}`);
  return import(pathToFileURL(file).href);
};

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** 32-bit FNV-1a of a string, as 8 hex digits. */
export const fnv1a = (text) => {
  let h = FNV_OFFSET;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

const r = (v, k) => (Number.isFinite(v) ? Math.round(v * k) / k : String(v));

/** Live units in ascending id (the kit store). */
export const unitsOf = (H) => (H.K?.store?.with ? [...H.K.store.with('unit')] : []);

/** The player entity. */
export const playerOf = (H) => {
  const K = H.K;
  return K?.units?.player ?? K?.hero?.player ?? K?.player ?? null;
};

const hpOf = (e) => e.hp ?? e.health?.hp ?? 0;

/** FNV-1a over (id, pos to 1e-3, hp to 1e-2) of the live units in id order. */
export const hashUnits = (H) =>
  fnv1a(
    unitsOf(H)
      .map((e) => {
        const p = e.position;
        return `${e.id},${r(p.x, 1e3)},${r(p.y, 1e3)},${r(p.z, 1e3)},${r(hpOf(e), 1e2)}`;
      })
      .join(';'),
  );

/** Phase, phase number, stats and gold. */
const progressOf = (H) => {
  const K = H.K;
  if (!K) return { phase: null, n: 0, stats: null, gold: undefined };
  return {
    phase: K.flow?.phase ?? null,
    n: K.flow?.n ?? 0,
    stats: K.book?.stats ?? null,
    gold: K.econ?.gold,
  };
};

/** Deterministic, rounded snapshot of a run (§11.1). */
export const snapshotOf = (H) => {
  const { game } = H;
  const { phase, n, stats, gold } = progressOf(H);
  const res = game.result;
  const snap = {
    state: game.lifecycle.state,
    result: res ? { result: res.result ?? null, reason: res.reason ?? null } : null,
    time: game.time,
    phase,
    n,
    stats,
    byTag: game.getStats().byTag,
    hash: hashUnits(H),
  };
  if (gold !== undefined) snap.gold = gold;
  return roundDeep(snap);
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** Array frames repeat the last frame's held state past the end (createScriptedInput rule). */
const arrayFrame = (frames, i) => {
  if (!Array.isArray(frames) || frames.length === 0) return null;
  if (i < frames.length) return frames[i];
  const { press, look, zoom, intents, ...held } = frames[frames.length - 1] || {};
  return held;
};

/** Merges a bot frame over a scripted frame; presses and intents concatenate. */
const mergeFrame = (a, b) => {
  if (!a) return b || null;
  if (!b) return a;
  const out = { ...a, ...b };
  if (a.press || b.press) out.press = [...(a.press || []), ...(b.press || [])];
  if (a.intents || b.intents) out.intents = [...(a.intents || []), ...(b.intents || [])];
  return out;
};

/** Counts `[game]` warnings (listener, timer, system failures) while a harness is live. */
const watchWarnings = () => {
  const original = console.warn;
  const box = { count: 0, restore: () => (console.warn = original) };
  console.warn = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[game]')) box.count += 1;
    original(...args);
  };
  return box;
};

/** Tracks every `game.on` registration so the leak check can prove they are all gone. */
const trackListeners = (game) => {
  const seen = [];
  const on = game.on;
  game.on = (name, fn) => {
    const rec = { name, calls: 0 };
    const wrapped = (payload) => {
      rec.calls += 1;
      return fn(payload);
    };
    seen.push(rec);
    return on(name, wrapped);
  };
  return seen;
};

const buildWorld = async (P, RAPIER, def, world) => {
  const W = world === 'fixture' ? await loadWorld(def.world) : world;
  const manifest = W.manifest();
  const bins = W.bins(manifest);
  const sampleHeight = P.createHeightSampler(manifest, bins);
  const physics = P.createPhysics(RAPIER);
  P.buildTerrainColliders(physics, manifest, bins);
  P.buildStructureColliders(physics, manifest, W.structureBounds());
  physics.updateQueries();
  const anchors = W.anchors ? W.anchors(P, manifest) : P.createWorldAnchors(manifest);
  return { manifest, sampleHeight, physics, anchors };
};

const physicsCounts = (physics) => ({
  bodies: physics.world?.bodies?.len?.() ?? 0,
  colliders: physics.world?.colliders?.len?.() ?? 0,
});

/**
 * Boots a game headless. `frames` is a scripted frame list or `(i, H) => frame`; `bot` is a
 * bot object or name (kit.bots.mjs). The game is started (session order: `game.start`,
 * `'start'` event, `handle.start`) but not advanced.
 */
export const bootKitGame = async (P, RAPIER, opts = {}) => {
  const { id, seed, frames = [], bot = null, world = 'fixture', debug = true } = opts;
  const def = P.getGameDef(id);
  assert.ok(def && typeof def.setup === 'function', `${id} game is registered`);
  const W = await buildWorld(P, RAPIER, def, world);
  const { physics, sampleHeight, manifest } = W;
  const baseline = physicsCounts(physics);
  const warnings = watchWarnings();
  const assets = createFakeAssets({ THREE: P.THREE, readHooks: P.readHooks });
  await assets.load();
  const graphics = P.createNullGraphics();
  const audio = P.createNullAudio();
  const game = P.createGame({ physics, graphics, audio, seed: seed ?? def.seed ?? 1 });
  const listeners = trackListeners(game);
  const H = { def, game, physics, sampleHeight, manifest, baseline, listeners, K: null };
  H.bot = resolveBot(bot);
  H.inputLog = [];
  H.pending = [];
  const frameFn = (i) => {
    const base = typeof frames === 'function' ? frames(i, H) : arrayFrame(frames, i);
    let f = mergeFrame(clone(base), H.bot ? H.bot.frame(H, i) : null);
    if (H.pending.length) f = mergeFrame(f, { intents: H.pending.splice(0) });
    H.inputLog.push(clone(f) ?? {});
    return f;
  };
  const input = P.createScriptedInput(frameFn);
  const follow = P.createFollowCamera({ physics, sampleHeight });
  const hud = recordingHud(P);
  const widgets = P.createNullWidgets?.() ?? null;
  const sky = P.createNullSky?.() ?? null;
  const ctx = {
    physics,
    assets,
    graphics,
    audio,
    anchors: W.anchors,
    sampleHeight,
    rng: game.rng,
    lang: 'en',
    manifest,
    input,
    follow,
    hud,
    widgets,
    sky,
    project: () => null,
    reducedMotion: true,
    debug,
    strings: def.strings?.en ?? {},
    camera: follow.camera,
  };
  Object.assign(H, { input, follow, hud, widgets, sky, ctx, assets, graphics });
  H.handle = (await def.setup(game, ctx)) ?? null;
  H.K = game.kit ?? null;
  game.start();
  game.emit('start', { seed: game.seed });
  H.handle?.start?.();
  input.lock();
  H.frame = (dt = 1 / 60) => frameOnce(H, dt);
  H.run = (o) => runFor(H, o);
  H.intent = (kind, payload) => H.pending.push({ kind, payload: clone(payload) });
  H.snapshot = () => snapshotOf(H);
  H.hash = () => hashUnits(H);
  H.errors = () => Math.max(game.errors ?? 0, warnings.count);
  H.counters = () => countersOf(H);
  H.view = () => def.view?.(game) ?? null;
  H.dispose = () => disposeHarness(H, warnings);
  return H;
};

/** One viewer frame in session order: input, fixed steps, handle.frame, HUD, camera. */
const frameOnce = (H, dt) => {
  const { input, game, follow } = H;
  const logged = H.inputLog.length;
  input.poll(dt);
  // Without input-side intents (pre-P1 input), the harness forwards them to the kit queue.
  if (typeof input.takeIntents !== 'function' && H.inputLog.length > logged) {
    const f = H.inputLog[logged];
    for (const it of f?.intents || []) H.K?.intent?.(it.kind, it.payload);
  }
  const steps = game.advance(dt);
  H.handle?.frame?.(dt);
  const view = H.def.view?.(game) ?? null;
  if (view) {
    H.hud.update(view);
    H.widgets?.update?.(view.widgets ?? {});
  }
  follow.update(dt, input);
  input.consumeLook();
  if (steps > 0 || game.lifecycle.state !== 'running') input.consumeEdges();
  return steps;
};

/** Deterministic counters: entities, units, physics bodies and the kit probe when present. */
const countersOf = (H) => {
  const { game, physics, K } = H;
  const counts = physicsCounts(physics);
  const out = {
    entities: game.entities.size,
    units: unitsOf(H).length,
    bodies: counts.bodies,
    colliders: counts.colliders,
  };
  const probe = H.game.kit?.probe?.counters?.();
  if (probe) Object.assign(out, probe);
  else if (physics.stats) {
    // `last` is the window closed by the latest physics step (counters reset per step).
    const win = physics.stats.last ?? physics.stats;
    for (const k of ['kccMoves', 'rays', 'overlaps']) out[k] = win[k] ?? 0;
  }
  return out;
};

const peakInto = (peak, c) => {
  for (const [k, v] of Object.entries(c)) {
    if (typeof v === 'number') peak[k] = Math.max(peak[k] ?? -Infinity, v);
  }
};

/**
 * Runs until the game leaves `running`, `seconds` of game time pass or `until(H)` holds.
 * Every `every` frames it checks positions, samples counter peaks and calls `probe(H)`.
 */
const runFor = (H, { seconds = 400, until = null, bot, every = 60, probe = null } = {}) => {
  if (bot !== undefined) H.bot = resolveBot(bot);
  const { game } = H;
  const n0 = progressOf(H).n;
  let maxPhase = n0;
  let nonFinite = 0;
  const peak = {};
  peakInto(peak, countersOf(H));
  H.physics.resetPeak?.();
  for (let f = 0; game.lifecycle.state === 'running' && game.time < seconds; f++) {
    H.frame();
    maxPhase = Math.max(maxPhase, progressOf(H).n);
    if (f % every === 0) {
      for (const e of game.entities) if (e.position && !isFinitePos(e.position)) nonFinite++;
      peakInto(peak, countersOf(H));
      probe?.(H, f);
    }
    if (until?.(H)) break;
  }
  // Per-step physics peaks (kccMoves, rays, overlaps) over the whole run, not just samples.
  const stepPeak = H.physics.stats?.peak;
  if (stepPeak) peakInto(peak, { ...stepPeak });
  return {
    result: roundDeep(game.result),
    state: game.lifecycle.state,
    stats: roundDeep(progressOf(H).stats),
    view: roundDeep(H.view()),
    time: roundDeep(game.time),
    maxPhase,
    nonFinite,
    peak,
    snapshot: snapshotOf(H),
    intentLog: clone(H.K?.intents?.log ?? []),
    inputLog: H.inputLog,
  };
};

const disposeHarness = (H, warnings) => {
  const { game, physics } = H;
  if (!H.disposed) {
    H.disposed = true;
    const free = physics.dispose;
    physics.dispose = () => {
      H.afterDispose = physicsCounts(physics);
      return free();
    };
    if (game.lifecycle.state !== 'disposed') game.dispose();
    physics.dispose = free;
    H.input.dispose?.();
    H.widgets?.dispose?.();
    H.assets.dispose();
  }
  warnings.restore();
};

const DEFAULT_SECONDS = 70;

/** One run of `id`: boot, run, snapshot, dispose. `opts.bot` may be a name or a bot. */
export const playGame = async (kit, id, opts = {}) => {
  const { seed, bot = null, frames = [], seconds = DEFAULT_SECONDS, probe } = opts;
  const H = await bootKitGame(kit.P, kit.RAPIER, { id, seed, frames, bot });
  try {
    const R = H.run({ seconds, probe });
    R.errors = H.errors();
    return R;
  } finally {
    H.dispose();
  }
};

/** Two runs with the same seed and bot give equal snapshots. */
export const assertDeterministic = async (kit, id, opts = {}) => {
  const a = await playGame(kit, id, opts);
  const b = await playGame(kit, id, opts);
  assert.deepEqual(b.snapshot, a.snapshot, `${id}: same seed and bot, same snapshot`);
  return a;
};

/**
 * Run A with a bot; run B replays A's recorded input frames (with their intents) and no bot.
 * Snapshots and applied-intent logs must be equal, so no state changed outside the inputs.
 */
export const assertReplay = async (kit, id, opts = {}) => {
  const a = await playGame(kit, id, opts);
  const b = await playGame(kit, id, { ...opts, bot: null, frames: a.inputLog });
  assert.deepEqual(b.snapshot, a.snapshot, `${id}: replayed input reproduces the run`);
  assert.deepEqual(b.intentLog, a.intentLog, `${id}: replay applies the same intents`);
  return a;
};

/** After dispose: no entities, physics back to the level baseline, no live rigs or listeners. */
export const assertNoLeaks = (H) => {
  if (!H.disposed) H.dispose();
  const { game } = H;
  assert.equal(game.lifecycle.state, 'disposed', 'game disposed');
  assert.equal(game.entities.size, 0, 'no entities left');
  assert.equal(game.stepOnce(), 0, 'a disposed game does not step');
  if (H.afterDispose) {
    assert.equal(H.afterDispose.bodies, H.baseline.bodies, 'rigid bodies back to the level');
    assert.equal(H.afterDispose.colliders, H.baseline.colliders, 'colliders back to the level');
  }
  const rigs = H.graphics?.rigs?.stats?.();
  if (rigs && typeof rigs === 'object') {
    const live = Object.values(rigs).reduce((n, s) => n + (s?.live ?? 0), 0);
    assert.equal(live, 0, 'no live pooled rigs');
  }
  const before = H.listeners.map((l) => l.calls);
  for (const name of new Set(H.listeners.map((l) => l.name))) game.emit(name, {});
  assert.deepEqual(
    H.listeners.map((l) => l.calls),
    before,
    'no game listener survives dispose',
  );
};

/** Golden file path `fixtures/golden/<id>.<seed>.<bot>.json`. */
export const goldenPath = (id, seed, bot) =>
  path.join(here, 'fixtures/golden', `${id}.${seed}.${bot}.json`);
