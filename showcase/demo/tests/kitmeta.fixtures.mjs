import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Fixtures for kitmeta.test.mjs (P6): bundles the kit meta-game modules for Node and
 * exports a small headless spec (mercenary companies, a raider horde, a night flow).
 */

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const kit = (file) => JSON.stringify(path.join(repoRoot, 'showcase/demo/kit', file));
const plat = (file) => JSON.stringify(path.join(repoRoot, 'showcase/demo/platform', file));

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-kitmeta-test-'));
export const cleanup = () => rm(tempDir, { recursive: true, force: true });
const outfile = path.join(tempDir, 'kitmeta.bundle.mjs');
buildSync({
  stdin: {
    contents: `
      export * as KIT from ${kit('index.js')};
      export { createGame } from ${plat('game.js')};
      export { createRng } from ${plat('rng.js')};
      export { createNullWidgets } from ${plat('widgets.js')};
      export { slots, FORMATIONS } from ${kit('squads/formation.js')};
      export { ORDERS } from ${kit('squads/squads.js')};
      export { trailQueue, budgetUnits } from ${kit('waves/waves.js')};
      export { parseAt, matchFilter } from ${kit('waves/beats.js')};
      export { registerAction, runActions, pickKey, actionCtx } from ${kit('flow/verbs.js')};
      export { insideOf, registerRule } from ${kit('flow/rules.js')};
      export { todAt } from ${kit('flow/clock.js')};
      export * as board from ${kit('ui/board.js')};
      export * as deploy from ${kit('ui/deploy.js')};
      export * as daybar from ${kit('ui/daybar.js')};
      export * as roster from ${kit('ui/roster.js')};
      export * as prompt from ${kit('ui/prompt.js')};
      export * as bars from ${kit('ui/bars.js')};
      export * as summary from ${kit('ui/summary.js')};
      export { model as radialModel } from ${kit('ui/radial.js')};
      export { widgetIds } from ${kit('ui/registry.js')};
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

export const META = {
  id: 'kit_meta_test',
  world: 'flat',
  seed: 7,
  title: { en: 'Meta test', ko: '메타 테스트' },
  summary: { en: 'Test', ko: '테스트' },
  assets: { models: [], vfx: [], sounds: [] },
};

const S = {
  unitCaptain: 'Captain',
  unitRaider: 'Raider',
  unitSpear: 'Spearman',
  coSpears: 'Spears',
  coBows: 'Bows',
  toastNight: 'Night {n}/{total}',
  toastWon: 'Won',
  toastLost: 'Lost',
  toastRaid: 'Raid {n}/{max}',
  objDay: 'Hire ({s}s)',
  objNight: 'Hold night {n}',
  spotBell: 'Ring the bell',
};
export const STRINGS = { en: S, ko: S };

export const LAYOUT = {
  anchors: {
    hold: { anchor: 'thornhold', fallback: { x: 0, y: 0, z: 0 } },
    warren: { anchor: 'warren_gate', fallback: { x: 0, y: 0, z: 60, facingDeg: 180 } },
  },
  points: {
    warrenExit: { from: 'warren', offset: [0, 0, -2] },
    westPass: { from: 'warren', offset: [-30, 0, 0] },
    playerSpawn: { from: 'hold', offset: [0, 0, 4] },
    muster: { from: 'hold', offset: [0, 0, -4] },
    bell: { from: 'hold', offset: [1, 0, 4] },
    gate: { from: 'hold', offset: [0, 0, 14] },
  },
  groups: { wall: { from: 'gate', line: { x0: -4, x1: 4, z: 0, step: 4 } } },
  barriers: { palisade: { axis: 'z', at: 'hold.z + 14', outside: 1 } },
  zones: { keep: { from: 'hold', radius: 5 } },
};

export const UNITS = {
  _biped: {
    model: ['goblin'],
    body: { radius: 0.34, height: 1.9 },
    health: { hp: 100 },
    tags: ['actor'],
  },
  captain: {
    extends: '_biped',
    player: true,
    nameKey: 'unitCaptain',
    faction: 'defenders',
    health: { hp: 200 },
  },
  raider: {
    extends: '_biped',
    nameKey: 'unitRaider',
    faction: 'horde',
    tags: ['horde'],
    health: { hp: [40, 60] },
    move: { speed: [3.2, 3.8], lane: [-1, 1] },
    loot: { gold: [3, 5], chance: 1 },
  },
  brute: { extends: 'raider', health: { hp: 120 } },
  spear: {
    extends: '_biped',
    nameKey: 'unitSpear',
    faction: 'defenders',
    tags: ['merc', 'spear'],
  },
  bow: { extends: 'spear', tags: ['merc', 'bow'] },
};

export const TABLES = () => ({
  units: UNITS,
  companies: {
    spears: { unit: 'spear', size: 4, price: 30, upkeep: 10, nameKey: 'coSpears', tags: ['line'] },
    bows: { unit: 'bow', size: 3, price: 40, upkeep: 15, nameKey: 'coBows', minNight: 2 },
  },
  posts: {
    wall: { group: 'layout.wall', cap: 2, formation: 'line', allow: ['line', 'bow'] },
    keep: { group: 'layout.muster', cap: 1, formation: 'box' },
  },
  economy: { start: 100, bounty: [20, 30, 40], magnet: 4 },
  shop: {
    reroll: 10,
    offerCount: 3,
    fixed: ['spears'],
    pool: { spears: 2, bows: 1 },
    items: { stakes: { category: 'fortify', cost: 15, max: 2 } },
  },
  perks: { tough: { cost: 50, status: { maxHp: 1.2 } } },
  waves: {
    gates: { warren: 'layout.warrenExit', west: 'layout.westPass' },
    costs: { raider: 1, brute: 3 },
    cap: 6,
    cadence: [0.7, 1.3],
    spawnEvery: 0.5,
    jitter: [5, 2.5],
    sets: {
      night: [
        {
          mix: 'trail',
          fixed: [
            { unit: 'raider', count: 5 },
            { unit: 'brute', count: 2 },
          ],
        },
        {
          mix: 'budget',
          budget: 12,
          weights: { raider: 3, brute: 1 },
          gates: { warren: 1, west: 1 },
        },
      ],
      beat: [
        {
          mix: 'fixed',
          fixed: [{ unit: 'raider', count: 2 }],
          beats: [{ at: 'time:0.4', do: [['spawn', 'brute', 1, 'west']] }],
        },
      ],
    },
  },
  flow: {
    total: 2,
    phases: {
      day: {
        duration: 5,
        until: 'intent:bell',
        ui: ['board', 'deploy'],
        objective: 'objDay',
        tod: [0.3, 0.6],
        enter: [['shop', 'roll']],
        next: 'night',
      },
      night: {
        until: 'waves.cleared',
        objective: 'objNight',
        tod: 0.9,
        enter: [
          ['toast', 'toastNight'],
          ['waves', 'night'],
        ],
        exit: [['econ', 'bounty']],
        next: { ifLast: 'victory', else: 'day+1' },
      },
      victory: { enter: [['toast', 'toastWon']] },
    },
    lose: [{ rule: 'playerDead', reason: 'fallen' }],
    win: [],
    end: { victoryDelay: 0.5, defeatDelay: 0.5 },
  },
});

export const MODULES = [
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
];

export const metaSpec = (over = {}) => ({
  meta: META,
  strings: STRINGS,
  sim: { rng: 'streams', move: 'deferred' },
  modules: MODULES,
  tables: TABLES(),
  layout: LAYOUT,
  hero: { arch: 'captain', at: 'layout.playerSpawn' },
  ui: ['daybar', 'board', 'deploy', 'radial', 'prompt', 'bars', 'roster', 'summary'],
  ...over,
});

export const boot = (spec = metaSpec(), { seed = 7, ctx = {} } = {}) => {
  const def = KIT.defineGame(spec);
  const game = M.createGame({ seed });
  const widgets = ctx.widgets ?? M.createNullWidgets();
  const handle = def.setup(game, { lang: 'en', widgets, ...ctx });
  game.start();
  return { def, game, handle, widgets, K: game.kit };
};

/** Steps `secs` of fixed steps. */
export const run = (game, secs, dt = 1 / 60) => {
  const end = game.time + secs;
  while (game.time < end - 1e-9 && !game.result) game.advance(dt);
};
