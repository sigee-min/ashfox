import { finite, vec3 } from '../util/math.js';
import { hooksOf } from '../util/hooks.js';
import { groundAt, layoutName } from '../world/layout.js';
import { UNIT_SCHEMA } from './unitSchema.js';

/**
 * Archetypes (contract §5.1–5.2) and the `units` kit module. Tables use `extends` (deep
 * merge; arrays and candidate lists replace), `_`-prefixed abstract ids and `[a, b]` ranges
 * rolled at spawn in the canonical draw order on `K.rng('spawn')`:
 * hp, speed, lane, traits (key order), retarget, cooldown — or the archetype's own
 * `spawnDraws` list. Component builders registered by owner modules turn archetype keys
 * into entity components.
 */

export const DEFAULT_DRAWS = Object.freeze([
  'hp',
  'speed',
  'lane',
  'traits',
  'retarget',
  'cooldown',
]);

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge, everything else (arrays, candidate lists, ranges) replaces. */
export const deepMerge = (base, over) => {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over))
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  return out;
};

/** Resolves `extends` chains of a raw unit table; returns `{ [id]: resolvedSpec }`. */
export const resolveArchetypes = (table = {}) => {
  const done = new Map();
  const visiting = new Set();
  const visit = (id, from) => {
    if (done.has(id)) return done.get(id);
    const raw = table[id];
    if (!raw) throw new Error(`units.${from ?? id}: unknown archetype ${id}`);
    if (visiting.has(id)) throw new Error(`units.${id}: extends cycle`);
    visiting.add(id);
    const parents = raw.extends == null ? [] : [].concat(raw.extends);
    let acc = {};
    for (const p of parents) acc = deepMerge(acc, visit(p, id));
    const { extends: _ignored, ...own } = raw;
    const spec = deepMerge(acc, own);
    visiting.delete(id);
    done.set(id, spec);
    return spec;
  };
  const out = {};
  for (const id of Object.keys(table)) {
    const spec = visit(id);
    out[id] = Object.freeze({ ...spec, id, abstract: id.startsWith('_') });
  }
  return out;
};

/** Validates a raw unit table (closed schema per archetype); returns the validated table. */
export const validateUnits = (table, ctx = {}) => {
  const out = {};
  for (const [id, raw] of Object.entries(table || {}))
    out[id] = UNIT_SCHEMA(raw, `units.${id}`, ctx);
  return out;
};

/** Rolls a number or `[a, b]` range on `rng`; returns undefined for absent values. */
export const roll = (rng, v) => (Array.isArray(v) ? rng.range(v[0], v[1]) : v);

/**
 * Draws a spawn's random values on `rng` in canonical (or `spawnDraws`) order and returns
 * the rolled fields `{ hp, speed, lane, traits, retarget, cooldown }`.
 */
export const spawnRolls = (rng, spec) => {
  const out = {};
  for (const step of spec.spawnDraws ?? DEFAULT_DRAWS) {
    if (step === 'hp') {
      const hp = spec.health?.hp;
      out.hp = Array.isArray(hp) ? Math.round(rng.range(hp[0], hp[1])) : hp;
    } else if (step === 'speed') out.speed = roll(rng, spec.move?.speed);
    else if (step === 'lane') out.lane = roll(rng, spec.move?.lane);
    else if (step === 'traits') {
      out.traits = {};
      for (const [k, p] of Object.entries(spec.traits || {})) out.traits[k] = rng.chance(p);
    } else if (step === 'retarget') out.retarget = roll(rng, spec.brain?.retarget);
    else if (step === 'cooldown') out.cooldown = roll(rng, spec.brain?.cooldown);
  }
  // Fields a `spawnDraws` list omits keep their fixed (non-range) value without a draw.
  const fixed = (v) => (Array.isArray(v) ? undefined : v);
  out.hp ??= fixed(spec.health?.hp);
  out.speed ??= fixed(spec.move?.speed);
  out.retarget ??= fixed(spec.brain?.retarget);
  out.cooldown ??= fixed(spec.brain?.cooldown);
  return out;
};

const firstPresent = (assets, kind, ids) => {
  const list = [].concat(ids ?? []);
  for (const id of list) if (assets?.has?.(kind, id)) return id;
  return list[0] ?? null;
};

/** Archetype registry for one kit instance: specs, component builders, model resolution. */
export const createArch = (K, specs) => {
  const builders = new Map();
  const models = new Map();
  return {
    specs,
    get: (id) => specs[id] ?? null,
    /** Registers the builder of component `key`: `(K, e, spec) → data` (undefined = none). */
    component: (key, build) => {
      builders.set(key, build);
      K.store.register(key);
    },
    builders: () => [...builders.keys()],
    /** First candidate model present in the library (cached per archetype). */
    model: (id) => {
      if (!models.has(id)) models.set(id, firstPresent(K.svc.assets, 'models', specs[id]?.model));
      return models.get(id);
    },
    build: (e, spec) => {
      for (const [key, build] of builders) {
        if (spec[key] === undefined) continue;
        const data = build(K, e, spec);
        if (data !== undefined) K.store.add(e, key, data);
      }
    },
  };
};

const resolveAt = (K, at) => {
  if (typeof at === 'string') return K.L.point(layoutName(at));
  if (at && finite(at.x) && finite(at.z)) return at;
  throw new Error(`units.spawn: bad position ${JSON.stringify(at)}`);
};

const createUnits = (K) => {
  let player = null;
  const spawn = (archId, at, over = {}) => {
    const spec = K.arch.get(archId);
    if (!spec) throw new Error(`units.spawn: unknown archetype ${archId}`);
    if (spec.abstract) throw new Error(`units.spawn: ${archId} is abstract`);
    const r = spawnRolls(K.rng('spawn'), spec);
    const p = resolveAt(K, at);
    const y = groundAt(K, p.x, p.z);
    const yaw = finite(p.yaw) ? p.yaw : 0;
    const model = K.arch.model(archId);
    const e = {
      kind: spec.kind ?? archId,
      faction: over.faction ?? spec.faction,
      model,
      tags: new Set(spec.tags || []),
      position: vec3(p.x, y, p.z),
      prev: vec3(p.x, y, p.z),
      yaw,
      dead: false,
      isPlayer: Boolean(spec.player),
      hooks: hooksOf(K.svc.assets, model),
      unit: { arch: archId, spec, model, nameKey: spec.nameKey ?? null, value: spec.value ?? 0 },
      over: { ...over },
    };
    if (r.hp !== undefined) {
      e.hp = r.hp;
      e.maxHp = r.hp;
    }
    if (r.speed !== undefined) e.speed = r.speed;
    if (r.lane !== undefined) e.lane = r.lane;
    if (r.retarget !== undefined) e.retarget = r.retarget;
    if (r.cooldown !== undefined) e.cooldown = r.cooldown;
    for (const [k, v] of Object.entries(r.traits || {})) e[k] = v;
    K.game.spawn(e);
    K.store.add(e, 'unit', e.unit);
    K.arch.build(e, spec);
    K.store.attach(e);
    if (e.isPlayer) player = e;
    K.emit('unit:spawn', { e, arch: archId });
    return e;
  };

  const kill = (e, info = {}) => {
    if (!e || e.dead) return false;
    e.dead = true;
    K.store.touch();
    K.emit('unit:death', { e, from: info.from ?? null, kind: info.kind ?? null, info });
    return true;
  };

  return {
    spawn,
    kill,
    alive: (faction) => {
      let n = 0;
      for (const e of K.store.with('unit')) if (faction == null || e.faction === faction) n += 1;
      return n;
    },
    byArch: (id) => K.store.with('unit').filter((e) => e.unit.arch === id),
    get player() {
      return player;
    },
    set player(e) {
      player = e;
    },
  };
};

/** Kit module `units`: archetype spawning and death bookkeeping. */
export default {
  id: 'units',
  needs: [],
  tables: ['units'],
  install(K) {
    return createUnits(K);
  },
};
