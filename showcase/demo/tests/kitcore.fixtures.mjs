import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Fixtures for kitcore.test.mjs (P3): bundles the kit with esbuild for Node (like the
 * platform fixtures) and exports a small headless game spec plus a `boot` helper.
 */

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const kit = (file) => JSON.stringify(path.join(repoRoot, 'showcase/demo/kit', file));
const plat = (file) => JSON.stringify(path.join(repoRoot, 'showcase/demo/platform', file));

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-kitcore-test-'));
export const cleanup = () => rm(tempDir, { recursive: true, force: true });
const outfile = path.join(tempDir, 'kitcore.bundle.mjs');
buildSync({
  stdin: {
    contents: `
      export * as KIT from ${kit('index.js')};
      export { createGame } from ${plat('game.js')};
      export { createRng } from ${plat('rng.js')};
      export { createStore } from ${kit('ecs/store.js')};
      export { createGrid } from ${kit('ecs/grid.js')};
      export { createIntents } from ${kit('ecs/intents.js')};
      export { orderOf, PHASES } from ${kit('ecs/systems.js')};
      export { resolveArchetypes, spawnRolls, deepMerge } from ${kit('ecs/archetype.js')};
      export { resolveModules, MODULES } from ${kit('modules.js')};
      export { resolveLayout, nonFinite, anchorOf, groundAt } from ${kit('world/layout.js')};
      export { resolveSpec } from ${kit('define.js')};
      export { createKit } from ${kit('runtime.js')};
      export { validate, SchemaError } from ${kit('schema.js')};
      export { globMatch } from ${kit('present/fx.js')};
      export { cueOf, clipSecs } from ${kit('util/hooks.js')};
      export { resolveStrings } from ${kit('util/text.js')};
    `,
    resolveDir: repoRoot,
    loader: 'js',
  },
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  absWorkingDir: repoRoot,
  logLevel: 'error',
});
export const M = await import(pathToFileURL(outfile).href);
export const { KIT } = M;

export const finite = (v) => typeof v === 'number' && Number.isFinite(v);

// ---------------------------------------------------------------- fixtures

export const META = {
  id: 'kit_test',
  world: 'flat',
  seed: 5,
  title: { en: 'Kit test', ko: '킷 테스트' },
  summary: { en: 'Test', ko: '테스트' },
  assets: { models: ['goblin', 'adventurer_ranger'], vfx: [], sounds: [] },
};

export const STRINGS = {
  en: { unitCaptain: 'Captain', unitRaider: 'Raider', feedKill: 'You slew a {foe}', title: 'T' },
  ko: { unitCaptain: '대장', unitRaider: '약탈자', feedKill: '{foe} 처치', title: 'T' },
};

export const LAYOUT = {
  anchors: {
    hold: { anchor: 'thornhold', fallback: { x: 0, y: 6, z: -28 } },
    warren: { anchor: 'warren_gate', fallback: { x: 6, y: 3, z: 100, facingDeg: 180 } },
  },
  points: {
    warrenExit: { from: 'warren', ahead: 11 },
    playerSpawn: { from: 'hold', offset: [0, 0, 5] },
    gate: { from: 'hold', offset: [0, 0, 14] },
  },
  groups: {
    postGate: { from: 'gate', line: { x0: -3, x1: 3, z: -1, step: 2 } },
    pair: ['gate', 'layout.playerSpawn'],
  },
  barriers: {
    palisade: {
      axis: 'z',
      at: 'hold.z + 14',
      line: { x: 'hold', gateHalf: 2.2, perSide: 3, section: 3 },
    },
  },
  zones: { holdCentre: { from: 'hold', radius: 6 } },
};

export const UNITS = {
  _biped: {
    body: { radius: 0.34, height: 1.95 },
    anim: { idle: ['biped_idle'], death: [['biped_death_front'], ['biped_death_back']] },
    health: { hp: 100 },
    tags: ['actor'],
  },
  captain: {
    extends: '_biped',
    player: true,
    nameKey: 'unitCaptain',
    model: ['adventurer_ranger'],
    faction: 'defenders',
    tags: ['player'],
    health: { hp: 170 },
  },
  raider: {
    extends: '_biped',
    nameKey: 'unitRaider',
    model: ['goblin_raider', 'goblin'],
    faction: 'horde',
    tags: ['horde', 'goblin'],
    health: { hp: [42, 58] },
    move: { speed: [3.3, 3.9], lane: [-1, 1] },
    traits: { hacker: 0.3 },
    brain: { id: 'melee', retarget: [0, 0.5] },
  },
};

export const baseSpec = (over = {}) => ({
  meta: META,
  strings: STRINGS,
  sim: { rng: 'streams', move: 'deferred' },
  modules: [],
  tables: { units: UNITS, book: { feed: { kill: 'feedKill' } } },
  layout: LAYOUT,
  hero: { arch: 'captain', at: 'layout.playerSpawn' },
  ...over,
});

export const boot = (spec = baseSpec(), { seed = 5, ctx = {} } = {}) => {
  const def = KIT.defineGame(spec);
  const game = M.createGame({ seed });
  const handle = def.setup(game, { lang: 'en', ...ctx });
  game.start();
  return { def, game, handle, K: game.kit };
};

/** Runs a kit game that applies `bump` intents from a system, scripted input and the UI. */
export const runIntents = (frameDt) => {
  const spec = baseSpec({
    plugins: {
      intents: {
        bump: (K, p) => {
          K.bag.total += p.n;
          K.bag.at.push(K.game.frame);
          return true;
        },
        refuse: () => 'nope',
      },
      systems: [
        {
          id: 'pusher',
          phase: 'act',
          run: (K) => {
            if (K.game.frame === 12) K.intent('bump', { n: 3 });
          },
        },
      ],
    },
    sim: { rng: 'streams', move: 'deferred' },
  });
  const scripted = {
    takeIntents: () => (game.frame === 30 ? [{ kind: 'bump', payload: { n: 10 } }] : []),
  };
  const def = KIT.defineGame(spec);
  const game = M.createGame({ seed: 3 });
  def.setup(game, { input: scripted });
  const K = game.kit;
  K.bag = { total: 0, at: [] };
  game.start();
  let pushed = false;
  while (game.time < 1) {
    // An external push between steps (UI) once the game passes frame 40.
    if (!pushed && game.frame >= 40) {
      K.intent('bump', { n: 100 });
      K.intent('refuse', null);
      K.intent('missing', null);
      pushed = true;
    }
    game.advance(frameDt);
  }
  return { K, game };
};

/** A spec touching every reference kind collectRefs reads. */
export const LINT_SPEC = {
  ...baseSpec(),
  tables: {
    units: UNITS,
    shots: {
      bolt: { trail: { vfx: 'crossbow_bolt' }, impact: { vfx: ['a', 'b'], sfx: 'thud' } },
    },
    flow: {
      phases: {
        day: {
          music: 'day_theme',
          enter: [
            ['toast', 'toastDay'],
            ['sound', 'bell_toll', 'layout.gate'],
            ['loop', 'drums', 'war_drums', 0.3],
          ],
        },
      },
    },
    waves: {
      costs: { raider: 1 },
      sets: {
        night: [
          { weights: { troll: 1 }, beats: [{ at: 'time:20', do: [['spawn', 'siege_ram', 1]] }] },
        ],
      },
    },
    status: { burn: { vfx: { loop: 'fire_loop' } } },
  },
};
