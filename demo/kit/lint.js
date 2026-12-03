/**
 * `collectRefs(spec)` walks a game spec and returns every id it references, by kind:
 * `{ models, clips, vfx, sounds, anchors, strings, units, abilities, shots, status }` (Sets).
 * Candidate lists contribute every member. The walk is key-driven (model, vfx, sfx, sound,
 * music, nameKey, shot, status, ability, unit, ...) plus the flow verb tuples
 * (`[['toast', key], ['sound', id], ['spawn', unit, n, gate], ...]`), so it covers tables a
 * module owns without knowing its schema. games.test checks these sets against meta.json.
 */

const KINDS = [
  'models',
  'clips',
  'vfx',
  'sounds',
  'anchors',
  'strings',
  'units',
  'abilities',
  'shots',
  'status',
];

const KEY_KIND = {
  model: 'models',
  vfx: 'vfx',
  cast: 'vfx',
  release: 'vfx',
  sfx: 'sounds',
  sound: 'sounds',
  music: 'sounds',
  nameKey: 'strings',
  label: 'strings',
  objective: 'strings',
  warn: 'strings',
  shot: 'shots',
  slow: 'status',
  status: 'status',
  ability: 'abilities',
  abilities: 'abilities',
  unit: 'units',
  arch: 'units',
  boss: 'units',
};

/** Flow verbs whose arguments are references: verb → [[argIndex, kind], ...]. */
const VERB_ARGS = {
  toast: [[1, 'strings']],
  sound: [[1, 'sounds']],
  loop: [[2, 'sounds']],
  vfx: [[1, 'vfx']],
  music: [[1, 'sounds']],
  spawn: [[1, 'units']],
};

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

const addIds = (set, v) => {
  if (typeof v === 'string') set.add(v);
  else if (Array.isArray(v)) for (const x of v) addIds(set, x);
};

const walkAnim = (out, anim) => {
  for (const [role, v] of Object.entries(anim || {})) {
    if (role === 'secs' || role === 'rates') continue;
    if (isObj(v)) for (const inner of Object.values(v)) addIds(out.clips, inner);
    else addIds(out.clips, v);
  }
};

const isVerbList = (v) =>
  Array.isArray(v) && v.length > 0 && v.every((x) => Array.isArray(x) && typeof x[0] === 'string');

const walkVerbs = (out, steps) => {
  for (const [verb, ...args] of steps) {
    for (const [i, kind] of VERB_ARGS[verb] || []) {
      const v = args[i - 1];
      if (typeof v === 'string') out[kind].add(v);
    }
  }
};

const walk = (out, v, key, parent) => {
  if (v == null) return;
  if (key === 'anim' && isObj(v)) return walkAnim(out, v);
  if (isVerbList(v)) return walkVerbs(out, v);
  if (typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
    if (key === 'toast' || key === 'ok' || key === 'fail' || key === 'wait') {
      if (key === 'toast' || parent === 'toast') addIds(out.strings, v);
      return;
    }
    if (key === 'loop' && parent === 'vfx') return addIds(out.vfx, v);
    if (key === 'impact' && parent === 'fx') return addIds(out.vfx, v);
    const kind = KEY_KIND[key];
    if (kind) addIds(out[kind], v);
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) walk(out, x, key, parent);
    return;
  }
  if (!isObj(v)) return;
  // A `status: { id, dur }` object names a status by id.
  if (key === 'status' && typeof v.id === 'string') out.status.add(v.id);
  for (const [k, x] of Object.entries(v)) walk(out, x, k, key);
};

/** Map tables whose keys are unit ids (wave weights and costs, prewarm). */
const unitKeyed = (out, tables) => {
  const waves = tables?.waves;
  if (waves) {
    for (const id of Object.keys(waves.costs || {})) out.units.add(id);
    for (const sets of Object.values(waves.sets || {})) {
      for (const set of [].concat(sets))
        for (const id of Object.keys(set?.weights || {})) out.units.add(id);
    }
  }
};

export const collectRefs = (spec = {}) => {
  const out = Object.fromEntries(KINDS.map((k) => [k, new Set()]));
  const tables = spec.tables || {};
  for (const [name, table] of Object.entries(tables)) {
    if (name === 'units') {
      for (const u of Object.values(table || {})) walk(out, u, null, 'units');
    } else {
      walk(out, table, name, null);
    }
  }
  unitKeyed(out, tables);
  for (const def of Object.values(spec.layout?.anchors || {})) {
    if (typeof def?.anchor === 'string') out.anchors.add(def.anchor);
  }
  if (spec.hero?.arch) out.units.add(spec.hero.arch);
  for (const id of Object.keys(spec.perf?.prewarm || {})) out.models.add(id);
  return out;
};
