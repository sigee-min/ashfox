import {
  SchemaError,
  any,
  bool,
  enumOf,
  fn,
  int,
  list,
  map,
  num,
  obj,
  oneOf,
  opt,
  str,
} from './schema.js';
import { resolveArchetypes, validateUnits } from './ecs/archetype.js';
import { checkConcrete } from './ecs/unitSchema.js';
import { resolveLayout, layoutName } from './world/layout.js';
import { KIT_MODULES, resolveModules } from './modules.js';
import { PHASES } from './ecs/systems.js';
import { brainIds } from './ai/brain.js';
import { executorIds } from './hero/abilities.js';
import { createKit } from './runtime.js';

/**
 * `defineGame(spec)`: validates the spec at import time against closed
 * schemas, resolves archetypes and checks every table reference (`units`, `abilities`,
 * `shots`, `status`, `companies`, `posts`, `strings`, `layout`), and returns the exact
 * platform game definition `session.js` consumes, plus `input` and the resolved `spec`.
 */

export const TABLE_KEYS = Object.freeze([
  'units',
  'shots',
  'abilities',
  'status',
  'waves',
  'flow',
  'economy',
  'shop',
  'perks',
  'companies',
  'posts',
  'cues',
  'book',
  'hero',
  'factions',
  'lod',
  'remains',
  'props',
]);

const nullable = (schema) => {
  const s = (v, path, ctx) => (v === null ? null : schema(v, path, ctx));
  return Object.assign(s, { kind: schema.kind, optional: true });
};

const LANG_TEXT = map(str());
const POINT = obj({ x: num(), y: opt(num()), z: num(), yaw: opt(num()), facingDeg: opt(num()) });
const ASSET_LISTS = { models: opt(list(str())), vfx: opt(list(str())), sounds: opt(list(str())) };

export const META_SCHEMA = obj({
  id: str(),
  world: str(),
  seed: int(1),
  title: LANG_TEXT,
  summary: LANG_TEXT,
  cameraHome: opt(nullable(POINT)),
  assets: obj({
    ...ASSET_LISTS,
    optional: opt(obj({ ...ASSET_LISTS, structures: opt(list(str())) })),
    extra: opt(obj(ASSET_LISTS)),
  }),
});

const LAYOUT_REF = str();
export const LAYOUT_SCHEMA = obj({
  base: opt(str()),
  anchors: opt(map(obj({ anchor: opt(str()), fallback: POINT }))),
  points: opt(
    map(
      obj({
        from: LAYOUT_REF,
        offset: opt(list(num())),
        ahead: opt(num()),
        yaw: opt(num()),
      }),
    ),
  ),
  groups: opt(
    map(
      oneOf([
        list(LAYOUT_REF),
        obj({
          from: LAYOUT_REF,
          line: obj({ x0: num(0), x1: num(0), z: num(0), step: num(1, { min: 0.001 }) }),
        }),
      ]),
    ),
  ),
  barriers: opt(
    map(
      obj({
        axis: enumOf(['x', 'z'], 'z'),
        at: oneOf([num(), str()]),
        outside: enumOf([1, -1], 1),
        line: opt(
          obj({
            x: opt(oneOf([num(), str()])),
            x0: opt(num()),
            x1: opt(num()),
            gateHalf: num(0),
            perSide: int(0, { min: 0 }),
            section: num(1),
          }),
        ),
      }),
    ),
  ),
  zones: opt(map(obj({ from: LAYOUT_REF, radius: num(1, { min: 0 }) }))),
  derive: opt(fn()),
});

const SYSTEM = obj({
  id: str(),
  phase: opt(enumOf(Object.keys(PHASES))),
  order: opt(num()),
  needs: opt(list(str())),
  every: opt(any()),
  budget: opt(num()),
  // Steps on the raw tick instead of `game.timeScale` (hitstop-style timers).
  realtime: opt(bool()),
  run: opt(fn()),
  frame: opt(fn()),
  dispose: opt(fn()),
});

/**
 * One language's strings: text values, plus an optional `controls` list of `[keys,
 * labelKey]` pairs (the start and pause menus show it instead of the generic controls).
 */
const CONTROLS = list(list(str()));
const stringTable = (v, path, ctx) => {
  if (v == null || typeof v !== 'object' || Array.isArray(v))
    throw new SchemaError(path, 'expected string map');
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const at = path ? `${path}.${k}` : k;
    out[k] = k === 'controls' && Array.isArray(x) ? CONTROLS(x, at, ctx) : str()(x, at, ctx);
  }
  return out;
};
stringTable.kind = 'map';

const PLUGINS = obj({
  brains: opt(map(fn())),
  brainKeys: opt(list(str())),
  executors: opt(map(fn())),
  rules: opt(map(fn())),
  actions: opt(map(fn())),
  intents: opt(map(fn())),
  on: opt(map(fn())),
  systems: opt(list(SYSTEM)),
  widgets: opt(map(fn())),
  build: opt(fn()),
});

export const SPEC_SCHEMA = obj({
  meta: META_SCHEMA,
  strings: map(stringTable),
  sim: obj(
    {
      rng: enumOf(['legacy', 'streams'], 'streams'),
      move: enumOf(['inline', 'deferred'], 'deferred'),
      flowOrder: enumOf(['kit', 'legacy'], 'kit'),
    },
    { def: () => ({ rng: 'streams', move: 'deferred', flowOrder: 'kit' }) },
  ),
  modules: list(enumOf(KIT_MODULES), () => []),
  tables: obj(Object.fromEntries(TABLE_KEYS.map((k) => [k, opt(any())])), { def: () => ({}) }),
  layout: LAYOUT_SCHEMA,
  hero: opt(
    obj({
      arch: str(),
      at: oneOf([str(), POINT]),
      bind: opt(map(str())),
    }),
  ),
  ui: opt(list(str())),
  input: opt(obj({ keys: opt(map(str())), pad: opt(map(str())), held: opt(list(str())) })),
  plugins: opt(PLUGINS),
  view: opt(fn()),
  perf: opt(
    obj({
      kccPerStep: opt(num()),
      brainsPerStep: opt(num()),
      entities: opt(num()),
      shotsBody: opt(num()),
      alive: opt(num()),
      prewarm: opt(map(int(undefined, { min: 0 }))),
    }),
  ),
  test: opt(
    obj({
      smokeSeconds: opt(num()),
      bot: opt(str()),
      completeBy: opt(num()),
      debug: opt(bool()),
      soak: opt(obj({ phase: str(), n: opt(int()), seconds: opt(num()) })),
    }),
  ),
  endMenu: opt(str()),
});

/** Table kinds a `ref(kind)` may point into (and the spec part that holds the ids). */
const REF_TABLES = ['units', 'abilities', 'shots', 'status', 'companies', 'posts'];

const checkRefs = (refs, tables, strings, L) => {
  const en = strings?.en || {};
  for (const { kind, id, path } of refs) {
    if (REF_TABLES.includes(kind)) {
      const table = tables[kind];
      if (table && !Object.hasOwn(table, id))
        throw new SchemaError(path, `unknown ${kind} id ${id}`);
    } else if (kind === 'strings') {
      if (!Object.hasOwn(en, id)) throw new SchemaError(path, `unknown string key ${id}`);
    } else if (kind === 'layout') {
      if (!L.has(id)) throw new SchemaError(path, `unknown layout name ${id}`);
    }
  }
};

/** Every `'layout.<name>'` string in tables must name a layout value. */
const checkLayoutRefs = (v, path, L) => {
  if (typeof v === 'string') {
    if (v.startsWith('layout.') && !L.has(v))
      throw new SchemaError(path, `unknown layout reference ${v}`);
  } else if (Array.isArray(v)) {
    v.forEach((x, i) => checkLayoutRefs(x, `${path}[${i}]`, L));
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) checkLayoutRefs(x, `${path}.${k}`, L);
  }
};

/** Every unit brain id (and boss phase brain) and ability exec must be registered. */
const checkIds = (tables, plugins) => {
  const brains = new Set([...brainIds(), ...Object.keys(plugins?.brains ?? {})]);
  const execs = new Set([...executorIds(), ...Object.keys(plugins?.executors ?? {})]);
  for (const [id, u] of Object.entries(tables.units ?? {})) {
    const b = u.brain;
    if (b?.id !== undefined && !brains.has(b.id))
      throw new SchemaError(`units.${id}.brain.id`, `unknown brain ${b.id}`);
    (Array.isArray(b?.phases) ? b.phases : []).forEach((ph, i) => {
      if (ph?.brain !== undefined && !brains.has(ph.brain))
        throw new SchemaError(`units.${id}.brain.phases[${i}].brain`, `unknown brain ${ph.brain}`);
    });
  }
  for (const [id, a] of Object.entries(tables.abilities ?? {})) {
    if (!execs.has(a.exec)) throw new SchemaError(`abilities.${id}.exec`, `unknown exec ${a.exec}`);
  }
};

/** Validates and resolves a spec; returns the resolved spec (throws SchemaError). */
export const resolveSpec = (raw) => {
  const refs = [];
  const spec = SPEC_SCHEMA(raw, '', { refs });
  const modules = resolveModules(spec.modules);
  const tables = { ...spec.tables };
  if (tables.units) {
    const brainKeys = new Set(spec.plugins?.brainKeys ?? []);
    const units = validateUnits(tables.units, { refs, brainKeys });
    const resolved = resolveArchetypes(units);
    for (const [id, u] of Object.entries(resolved)) checkConcrete(id, u);
    tables.units = resolved;
  }
  for (const m of modules) {
    for (const [key, schema] of Object.entries(m.schema || {})) {
      if (tables[key] !== undefined) tables[key] = schema(tables[key], key, { refs });
    }
  }
  const L = resolveLayout(spec.layout);
  checkRefs(refs, tables, spec.strings, L);
  checkLayoutRefs(tables, 'tables', L);
  checkIds(tables, spec.plugins);
  if (spec.hero) {
    const arch = tables.units?.[spec.hero.arch];
    if (!arch || arch.abstract)
      throw new SchemaError('hero.arch', `unknown archetype ${spec.hero.arch}`);
    if (typeof spec.hero.at === 'string' && !L.has(layoutName(spec.hero.at))) {
      throw new SchemaError('hero.at', `unknown layout point ${spec.hero.at}`);
    }
  }
  return Object.freeze({ ...spec, tables, modules: modules.map((m) => m.id), resolved: true });
};

/** Merged required + optional asset id lists of a meta.json. */
const mergedAssets = (assets = {}) => {
  const out = {};
  for (const kind of ['models', 'vfx', 'sounds']) {
    out[kind] = [...new Set([...(assets[kind] || []), ...(assets.optional?.[kind] || [])])];
  }
  return out;
};

export const defineGame = (raw) => {
  const spec = resolveSpec(raw);
  const { meta } = spec;
  return {
    id: meta.id,
    world: meta.world,
    title: meta.title,
    summary: meta.summary,
    seed: meta.seed,
    cameraHome: meta.cameraHome ?? null,
    strings: spec.strings,
    assets: mergedAssets(meta.assets),
    input: spec.input ?? null,
    setup: (game, ctx) => createKit(game, ctx, spec).handle,
    view: (game) => game?.kit?.view?.compose?.() ?? null,
    stats: (game) => game?.kit?.book?.summary?.() ?? null,
    spec,
  };
};
