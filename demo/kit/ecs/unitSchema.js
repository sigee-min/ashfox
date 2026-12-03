import {
  SchemaError,
  any,
  bool,
  cand,
  enumOf,
  list,
  map,
  num,
  obj,
  oneOf,
  opt,
  range,
  ref,
  str,
} from '../schema.js';

/**
 * Closed schema of one raw `UNITS` entry (contract §7.3). Every key is optional at the raw
 * level because `extends` supplies the rest; `checkConcrete` enforces the merged minimum.
 * Brain configs are checked against the union of the built-in brain keys (§6.3); games
 * with custom brains list theirs in `plugins.brainKeys` (per game; `allowBrainKeys` widens
 * the global set and is meant for kit brains only).
 */

const BRAIN_KEYS = new Set([
  'id',
  'aggro',
  'playerPref',
  'retarget',
  'cooldown',
  'maxOnTarget',
  'charge',
  'chargeUntil',
  'windup',
  'windupRate',
  'hackChance',
  'propTag',
  'flank',
  'pounce',
  'leash',
  'block',
  'brace',
  'range',
  'castEvery',
  'burst',
  'shot',
  'kite',
  'volley',
  'aimRole',
  'fireRole',
  'reloadRole',
  'reloadSec',
  'high',
  'over',
  'heal',
  'buff',
  'aura',
  'keepBack',
  'tossAt',
  'fuse',
  'dropFuse',
  'phases',
]);

/** Adds accepted brain config keys (custom brains registered by games). */
export const allowBrainKeys = (...keys) => {
  for (const k of keys.flat()) BRAIN_KEYS.add(k);
};

const brainSchema = (v, path, ctx) => {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) {
    throw new SchemaError(path, 'expected brain config object');
  }
  for (const key of Object.keys(v)) {
    if (!BRAIN_KEYS.has(key) && !ctx?.brainKeys?.has(key))
      throw new SchemaError(`${path}.${key}`, 'unknown key');
  }
  if (v.id !== undefined) str()(v.id, `${path}.id`, ctx);
  return { ...v };
};
brainSchema.kind = 'brain';

const candList = list(cand());
/** One anim role: a candidate list, death-style variants, or nested roles. */
const roleSchema = oneOf([cand(), candList, map(oneOf([cand(), candList]))]);

const animSchema = (v, path, ctx) => {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) {
    throw new SchemaError(path, 'expected anim role map');
  }
  const out = {};
  for (const [key, value] of Object.entries(v)) {
    const at = `${path}.${key}`;
    out[key] =
      key === 'secs' || key === 'rates' ? map(num())(value, at, ctx) : roleSchema(value, at, ctx);
  }
  return out;
};
animSchema.kind = 'anim';

const attackSchema = obj({
  role: str(),
  cue: opt(
    obj({
      from: opt(num()),
      damage: opt(num()),
      arcDeg: opt(num()),
      reach: opt(num()),
      knockback: opt(num()),
    }),
  ),
  windup: opt(num()),
  cooldown: opt(range()),
  knock: opt(num()),
  kind: opt(str()),
  sfx: opt(cand()),
  vfx: opt(cand()),
});

export const DRAW_NAMES = ['hp', 'speed', 'lane', 'traits', 'retarget', 'cooldown'];

export const UNIT_SCHEMA = obj({
  extends: opt(oneOf([str(), list(str())])),
  nameKey: opt(ref('strings')),
  model: opt(cand()),
  scale: opt(num(1, { min: 0 })),
  faction: opt(str()),
  tags: opt(list(str())),
  kind: opt(str()),
  body: opt(
    obj({
      radius: opt(num(undefined, { min: 0 })),
      height: opt(num(undefined, { min: 0 })),
      mover: opt(enumOf(['kcc', 'rail'])),
    }),
  ),
  move: opt(
    obj({
      speed: opt(range()),
      run: opt(range()),
      charge: opt(range()),
      turnRate: opt(num()),
      lane: opt(range()),
    }),
  ),
  anim: opt(animSchema),
  health: opt(
    obj({
      hp: opt(range(num(undefined, { min: 0 }))),
      armor: opt(num()),
      resist: opt(map(num())),
      iframes: opt(num()),
    }),
  ),
  react: opt(
    obj({
      stagger: opt(num()),
      heavyAt: opt(num()),
      heavyStagger: opt(num()),
      armorDuringSwing: opt(bool()),
      superArmor: opt(bool()),
    }),
  ),
  knockScale: opt(num()),
  brain: opt(brainSchema),
  abilities: opt(list(ref('abilities'))),
  attacks: opt(map(attackSchema)),
  traits: opt(map(num(undefined, { min: 0, max: 1 }))),
  spawnDraws: opt(list(enumOf(DRAW_NAMES))),
  loot: opt(
    obj({ gold: opt(range()), chance: opt(num(1, { min: 0, max: 1 })), model: opt(cand()) }),
  ),
  lod: opt(enumOf(['crowd', 'hero'])),
  value: opt(num()),
  boss: opt(bool()),
  player: opt(bool()),
  list: opt(str()),
  bonusVs: opt(map(num())),
  extra: opt(any()),
});

/** Merged (concrete) archetypes need a model and a faction. */
export const checkConcrete = (id, spec) => {
  if (id.startsWith('_')) return;
  if (spec.model === undefined) throw new SchemaError(`units.${id}.model`, 'required');
  if (spec.faction === undefined) throw new SchemaError(`units.${id}.faction`, 'required');
};
