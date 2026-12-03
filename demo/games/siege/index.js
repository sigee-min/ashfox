import { defineGame } from '../../kit/index.js';
import meta from './meta.json' with { type: 'json' };
import { STRINGS } from './strings.js';
import { LAYOUT } from './layout.js';
import { UNITS } from './units.js';
import { ABILITIES, SHOTS } from './abilities.js';
import { WAVES } from './waves.js';
import { FLOW } from './flow.js';
import plugins from './plugins.js';

/**
 * "Thornhold Defence": the player is a ranger holding the Thornhold palisade gate with
 * three AI rangers and two battle-mages against four goblin waves from the warren. Built
 * on the gameplay kit in siege legacy mode (legacy rng, inline moves, legacy system order),
 * so a run is step-for-step identical to the original game.
 */

export default defineGame({
  meta,
  strings: STRINGS,
  sim: { rng: 'legacy', move: 'inline', flowOrder: 'legacy' },
  modules: [
    'feel',
    'body',
    'anim',
    'render',
    'remains',
    'factions',
    'health',
    'combat',
    'shots',
    'props',
    'portals',
    'ai',
    'hero',
    'abilities',
    'waves',
    'flow',
    'rules',
  ],
  tables: {
    units: UNITS,
    shots: SHOTS,
    abilities: ABILITIES,
    waves: WAVES,
    flow: FLOW,
  },
  layout: LAYOUT,
  hero: { arch: 'player', at: 'layout.playerSpawn', bind: { ability: 'ability:call_burst' } },
  plugins,
  perf: { shotsBody: 64 },
  test: { bot: 'bot', completeBy: 400 },
});
