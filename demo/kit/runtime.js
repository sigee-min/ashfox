import { createRng } from '../platform/rng.js';
import { createStore } from './ecs/store.js';
import { createSystems } from './ecs/systems.js';
import { createGrid } from './ecs/grid.js';
import { createIntents } from './ecs/intents.js';
import { createArch, resolveArchetypes } from './ecs/archetype.js';
import { createProbe } from './present/probe.js';
import { resolveStrings, fmt } from './util/text.js';
import { resolveLayout, layoutName } from './world/layout.js';
import { resolveModules } from './modules.js';
import { scopeBrain } from './ai/brain.js';
import { scopeExecutor } from './hero/abilities.js';
import { scopeRule } from './flow/rules.js';
import { scopeAction } from './flow/verbs.js';

/**
 * `createKit(game, ctx, spec) → K`: builds the kit instance over a platform
 * game, installs the modules in toposort order, runs their `build` hooks and the plugin
 * build, spawns the hero and initialises the flow. `K.handle` is what `setup` returns to
 * the session. Teardown (`kit_teardown`, dispose only) disposes modules in reverse order.
 */

const NULL_FN = () => undefined;

/** Null object: every property is a no-op function; `isNull` is true. */
export const nullService = (kind) =>
  new Proxy(
    { isNull: true, kind },
    {
      get: (target, key) => {
        if (Object.hasOwn(target, key)) return target[key];
        if (key === 'then' || typeof key === 'symbol') return undefined;
        return NULL_FN;
      },
    },
  );

const pickLang = (strings, lang) => (lang && strings?.[lang] ? lang : 'en');

const buildServices = (game, ctx) => ({
  physics: ctx.physics ?? game.physics ?? nullService('physics'),
  assets: ctx.assets ?? nullService('assets'),
  graphics: ctx.graphics ?? game.graphics ?? nullService('graphics'),
  audio: ctx.audio ?? game.audio ?? nullService('audio'),
  anchors: ctx.anchors ?? null,
  sampleHeight: typeof ctx.sampleHeight === 'function' ? ctx.sampleHeight : null,
  input: ctx.input ?? nullService('input'),
  follow: ctx.follow ?? nullService('follow'),
  hud: ctx.hud ?? nullService('hud'),
  widgets: ctx.widgets ?? nullService('widgets'),
  sky: ctx.sky ?? nullService('sky'),
  camera: ctx.camera ?? null,
  renderCamera:
    typeof ctx.renderCamera === 'function' ? ctx.renderCamera : () => ctx.camera ?? null,
  project: typeof ctx.project === 'function' ? ctx.project : () => null,
  lang: ctx.lang ?? 'en',
  manifest: ctx.manifest ?? null,
  reducedMotion: Boolean(ctx.reducedMotion),
});

/** FNV-1a of `String(salt)` mixed into `seed`; mirrors the platform's non-drawing derive. */
const deriveSeed = (seed, salt) => {
  let h = 0x811c9dc5;
  const text = String(salt);
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return (Math.imul((seed >>> 0) ^ h, 0x85ebca6b) ^ h) >>> 0;
};

const rngSource = (game, mode) => {
  if (mode === 'legacy') return () => game.rng;
  const streams = new Map();
  return (name = 'kit') => {
    const key = String(name);
    if (!streams.has(key)) {
      const r = game.rng;
      streams.set(key, r.derive ? r.derive(key) : createRng(deriveSeed(r.seed, key)));
    }
    return streams.get(key);
  };
};

const freezeDeep = (v) => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) freezeDeep(x);
  }
  return v;
};

/** Replaces every `'layout.<name>'` string in tables with the resolved layout value. */
export const resolveTableRefs = (v, L) => {
  if (typeof v === 'string') {
    if (!v.startsWith('layout.')) return v;
    const hit = L.get(v);
    if (hit === undefined) throw new Error(`unknown layout reference ${v}`);
    return hit;
  }
  if (Array.isArray(v)) return v.map((x) => resolveTableRefs(x, L));
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = resolveTableRefs(x, L);
    return out;
  }
  return v;
};

const moduleCfg = (K, m) => {
  const tables = m.tables || [];
  if (tables.length === 1) return K.T[tables[0]];
  if (tables.length > 1) return Object.fromEntries(tables.map((t) => [t, K.T[t]]));
  return K.T[m.id];
};

const wrapDespawn = (K) => {
  const { game } = K;
  const despawn = game.despawn;
  game.despawn = (e) => {
    if (e && K.store.isAttached(e) && !e.despawning) {
      K.store.detach(e);
      if (e.unit) K.emit('unit:despawn', { e });
    }
    return despawn(e);
  };
  return () => {
    game.despawn = despawn;
  };
};

const coreSystems = (K) => {
  K.systems.add({
    id: 'kit_sense',
    phase: 'sense',
    run: (k) => {
      const p = k.units?.player;
      if (p?.position) {
        k.focus.x = p.position.x;
        k.focus.z = p.position.z;
      }
      k.grid.rebuild(k.store.with('unit'));
    },
  });
  K.systems.add({ id: 'kit_probe', phase: 'cleanup', order: 189, run: (k) => k.probe.sample() });
  K.systems.add({ id: 'kit_cleanup', phase: 'cleanup', run: (k) => k.store.compact() });
};

const applyPlugins = (K, plugins, stage) => {
  if (!plugins) return [];
  const offs = [];
  if (stage === 'register') {
    // Scoped: teardown restores the registries, so nothing leaks into later games.
    for (const [id, f] of Object.entries(plugins.brains || {})) offs.push(scopeBrain(id, f));
    for (const [id, f] of Object.entries(plugins.executors || {})) offs.push(scopeExecutor(id, f));
    for (const [id, f] of Object.entries(plugins.rules || {})) offs.push(scopeRule(id, f));
    for (const [id, f] of Object.entries(plugins.actions || {})) offs.push(scopeAction(id, f));
    return offs;
  }
  for (const [kind, h] of Object.entries(plugins.intents || {})) offs.push(K.intents.on(kind, h));
  for (const [name, f] of Object.entries(plugins.on || {})) offs.push(K.on(name, (p) => f(K, p)));
  for (const sys of plugins.systems || []) offs.push(K.systems.add(sys));
  return offs;
};

const statusLine = (K, lang) => {
  const S = lang ? resolveStrings(K.spec.strings, pickLang(K.spec.strings, lang)) : K.S;
  const v = K.view?.compose?.();
  if (!v) return '';
  const parts = [];
  if (S.waveOf) parts.push(fmt(S.waveOf, { n: Math.max(1, v.wave), total: v.waves }));
  if (S.enemiesOf) parts.push(fmt(S.enemiesOf, { n: v.enemies }));
  if (S.alliesOf) parts.push(fmt(S.alliesOf, { n: v.allies }));
  return parts.join(' · ');
};

const createHandle = (K) => ({
  start: () => K.flow?.start?.(),
  status: (lang) => statusLine(K, lang),
  frame: (dt) => K.ui?.frame?.(dt),
  intent: (widget, action, payload) => {
    const mapped = K.ui?.intentOf?.(widget, action, payload);
    if (Array.isArray(mapped)) return K.intent(mapped[0], mapped[1] ?? null);
    if (action === 'close') return K.intent('ui:close', { widget });
    return false;
  },
  get player() {
    return K.units?.player ?? null;
  },
});

/** Builds `K` and boots the game; returns `K`. */
export const createKit = (game, ctx = {}, spec = {}) => {
  const sim = { rng: 'streams', move: 'deferred', flowOrder: 'kit', ...spec.sim };
  const svc = buildServices(game, ctx);
  svc.lang = pickLang(spec.strings, svc.lang);
  const K = { game, spec: { ...spec, sim }, svc, focus: { x: 0, z: 0 }, modules: [] };
  // `game.timeScale` is the one sim clock scale: fixed systems and physics step on it.
  game.timeScale = 1;
  Object.defineProperty(K, 'timeScale', {
    get: () => game.timeScale,
    set: (v) => {
      game.timeScale = Number.isFinite(v) && v >= 0 ? v : 1;
    },
    enumerable: true,
  });
  Object.defineProperty(K, 'dt', { get: () => game.dt * game.timeScale, enumerable: true });
  K.on = game.on;
  K.emit = game.emit;
  game.kit = K;
  K.S = resolveStrings(spec.strings, svc.lang, ctx.strings);
  K.L = resolveLayout(spec.layout || {}, { anchors: svc.anchors });
  K.T = freezeDeep(resolveTableRefs(spec.tables || {}, K.L));
  K.rng = rngSource(game, sim.rng);
  K.store = createStore(game);
  K.grid = createGrid({ cell: 2 });
  K.intents = createIntents(game);
  K.intent = (kind, payload) => K.intents.push(kind, payload);
  K.systems = createSystems(K);
  K.arch = createArch(K, resolveArchetypes(K.T.units || {}));
  K.probe = createProbe(K);
  const restore = wrapDespawn(K);
  coreSystems(K);

  const plugins = spec.plugins || null;
  const registered = applyPlugins(K, plugins, 'register');
  K.modules = resolveModules(spec.modules || []);
  for (const m of K.modules) {
    const api = m.install(K, moduleCfg(K, m));
    if (api !== undefined) K[m.id] = api;
  }
  for (const m of K.modules) m.build?.(K);
  const offs = applyPlugins(K, plugins, 'install');
  plugins?.build?.(K);

  const hero = spec.hero;
  if (hero?.arch) {
    const at = typeof hero.at === 'string' ? K.L.point(layoutName(hero.at)) : hero.at;
    if (K.hero?.spawn) K.hero.spawn(hero.arch, at);
    else K.units.spawn(hero.arch, at);
  }
  K.flow?.init?.();
  K.handle = createHandle(K);

  game.addSystem({
    name: 'kit_teardown',
    dispose() {
      for (const off of offs) off?.();
      for (const m of [...K.modules].reverse()) {
        try {
          m.dispose?.(K);
        } catch (err) {
          console.warn(`[kit] dispose of ${m.id} failed:`, err);
        }
      }
      for (const off of registered.reverse()) off();
      restore();
    },
  });
  return K;
};
