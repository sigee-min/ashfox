import { defineGame, KIT_MODULES } from '../../kit/index.js';
import meta from './meta.json' with { type: 'json' };
import { STRINGS } from './strings.js';
import { LAYOUT } from './layout.js';
import { BASE_UNITS } from './units.js';
import { HOST_UNITS } from './host.js';
import { ABILITIES, SHOTS, STATUS } from './abilities.js';
import { COMPANIES, POSTS } from './squads.js';
import { ECONOMY, SHOP, PERKS, PROPS } from './economy.js';
import { WAVES } from './nights.js';
import { FLOW } from './flow.js';
import plugins from './plugins.js';

/**
 * "Thornhold: Sellswords" (contract §13): the player is the Captain of a sellsword band
 * holding Thornhold for five nights. Days are for the Sellsword Board (hire companies,
 * fortify, buy perks) and posting companies on the palisade; nights bring the goblin host
 * with its archers, shamans, drummers, wolf riders, trolls, the siege ram and, on the last
 * night, the goblin warlord. Built on every kit module in the kit's native mode.
 */

export default defineGame({
  meta,
  strings: STRINGS,
  sim: { rng: 'streams', move: 'deferred' },
  modules: [...KIT_MODULES],
  tables: {
    units: { ...BASE_UNITS, ...HOST_UNITS },
    shots: SHOTS,
    abilities: ABILITIES,
    status: STATUS,
    companies: COMPANIES,
    posts: POSTS,
    economy: ECONOMY,
    shop: SHOP,
    perks: PERKS,
    props: PROPS,
    waves: WAVES,
    flow: FLOW,
    book: { counters: ['nightsSurvived', 'goldEarned', 'companiesLost', 'veterans'] },
    remains: { physicalCorpses: 24, maxCorpses: 40, maxDebris: 64 },
  },
  layout: LAYOUT,
  hero: {
    arch: 'captain',
    at: 'layout.playerSpawn',
    bind: { attack: 'ability:captain_slash', ability: 'ability:rally' },
  },
  ui: ['daybar', 'board', 'deploy', 'radial', 'prompt', 'bars', 'roster', 'summary'],
  input: {
    keys: {
      KeyE: 'interact',
      KeyQ: 'command',
      KeyB: 'board',
      KeyG: 'deploy',
      KeyN: 'bell',
      Digit1: 'order1',
      Digit2: 'order2',
      Digit3: 'order3',
      Digit4: 'order4',
      Digit5: 'order5',
    },
    // X interacts; Y stays the default ability (Rally), RT attacks.
    pad: { 5: 'command', 2: 'interact' },
    // Order keys are held so a pick made while holding Q survives to the release.
    held: ['command', 'order1', 'order2', 'order3', 'order4', 'order5'],
  },
  plugins,
  perf: {
    kccPerStep: 48,
    brainsPerStep: 96,
    entities: 900,
    shotsBody: 24,
    alive: 160,
    prewarm: { goblin: 48, goblin_archer: 16, goblin_wolf_rider: 8 },
  },
  test: {
    smokeSeconds: 30,
    bot: 'shopper',
    completeBy: 3600,
    debug: true,
    soak: { phase: 'night', n: 5, seconds: 60 },
  },
  endMenu: 'summary',
});
