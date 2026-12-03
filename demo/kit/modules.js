import intents from './ecs/intents.js';
import units from './ecs/archetype.js';
import book from './present/book.js';
import fx from './present/fx.js';
import view from './present/view.js';
import feel from './combat/feel.js';
import body from './body/body.js';
import anim from './body/anim.js';
import render from './body/render.js';
import lod from './body/lod.js';
import remains from './body/remains.js';
import factions from './combat/factions.js';
import health from './combat/health.js';
import status from './combat/status.js';
import combat from './combat/melee.js';
import shots from './combat/shots.js';
import props from './world/props.js';
import portals from './world/portals.js';
import ai from './ai/brain.js';
import hero from './hero/hero.js';
import abilities from './hero/abilities.js';
import squads from './squads/squads.js';
import waves from './waves/waves.js';
import econ from './econ/wallet.js';
import loot from './econ/loot.js';
import shop from './econ/shop.js';
import progress from './progress/progress.js';
import place from './world/place.js';
import interact from './world/interact.js';
import flow from './flow/phases.js';
import rules from './flow/rules.js';
import clock from './flow/clock.js';
import ui from './ui/registry.js';

/**
 * The kit module registry (contract §4.2, §4.8): the fixed default install order and the
 * id → module map. The file mapping is fixed (`units → ecs/archetype.js`,
 * `render → body/render.js`, `combat → combat/melee.js`, `ui → ui/registry.js`, ...).
 * Module files import specific kit files, never `kit/index.js` (no import cycles).
 */

export const KIT_MODULES = Object.freeze([
  'intents',
  'feel',
  'book',
  'fx',
  'view',
  'units',
  'body',
  'anim',
  'render',
  'lod',
  'remains',
  'factions',
  'health',
  'status',
  'combat',
  'shots',
  'props',
  'portals',
  'ai',
  'hero',
  'abilities',
  'squads',
  'waves',
  'econ',
  'loot',
  'shop',
  'progress',
  'place',
  'interact',
  'flow',
  'rules',
  'clock',
  'ui',
]);

/** Kit core modules installed for every game (P3; cheap and needed by `defineGame`). */
export const CORE_MODULES = Object.freeze(['intents', 'book', 'fx', 'view', 'units']);

const ALL = [
  intents,
  feel,
  book,
  fx,
  view,
  units,
  body,
  anim,
  render,
  lod,
  remains,
  factions,
  health,
  status,
  combat,
  shots,
  props,
  portals,
  ai,
  hero,
  abilities,
  squads,
  waves,
  econ,
  loot,
  shop,
  progress,
  place,
  interact,
  flow,
  rules,
  clock,
  ui,
];

export const MODULES = new Map(ALL.map((m) => [m.id, m]));

/**
 * Install order for `requested` ids: transitive `needs` are added, then a toposort over
 * `needs` (hard) and `after` (soft, only when both are present), ties broken by the
 * KIT_MODULES order (extra registered ids after it, by name). Throws on unknown ids and
 * cycles.
 */
export const resolveModules = (requested = [], registry = MODULES) => {
  const rank = (id) => {
    const i = KIT_MODULES.indexOf(id);
    return i < 0 ? KIT_MODULES.length : i;
  };
  const wanted = new Set();
  const add = (id, from) => {
    if (wanted.has(id)) return;
    const m = registry.get(id);
    if (!m)
      throw new Error(
        from ? `module ${from} needs unknown module ${id}` : `unknown kit module ${id}`,
      );
    wanted.add(id);
    for (const dep of m.needs || []) add(dep, id);
  };
  for (const id of [...CORE_MODULES, ...requested]) add(id, null);
  const deps = new Map();
  for (const id of wanted) {
    const m = registry.get(id);
    const soft = (m.after || []).filter((x) => wanted.has(x));
    deps.set(id, new Set([...(m.needs || []), ...soft]));
  }
  const order = [];
  const ids = [...wanted].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  const placed = new Set();
  while (order.length < ids.length) {
    const next = ids.find((id) => !placed.has(id) && [...deps.get(id)].every((d) => placed.has(d)));
    if (!next) {
      const left = ids.filter((id) => !placed.has(id));
      throw new Error(`kit module dependency cycle among ${left.join(', ')}`);
    }
    placed.add(next);
    order.push(next);
  }
  return order.map((id) => registry.get(id));
};
