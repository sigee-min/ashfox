import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Fixtures for kitai.test.mjs (P5): bundles the kit with esbuild for Node and builds a flat
 * headless arena (no physics: bodies use the rail mover) with one archetype per built-in
 * brain, a scripted input, a fake `shots.fire` that records every shot, and `boot`.
 */

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const kit = (file) => JSON.stringify(path.join(repoRoot, 'showcase/demo/kit', file));
const plat = (file) => JSON.stringify(path.join(repoRoot, 'showcase/demo/platform', file));

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-kitai-test-'));
export const cleanup = () => rm(tempDir, { recursive: true, force: true });
const outfile = path.join(tempDir, 'kitai.bundle.mjs');
buildSync({
  stdin: {
    contents: `
      export * as KIT from ${kit('index.js')};
      export { createGame } from ${plat('game.js')};
      export { brainIds } from ${kit('ai/brain.js')};
      export { createTokens, pick } from ${kit('ai/target.js')};
      export { solveBallistic, arcHeightAt } from ${kit('combat/ballistic.js')};
      export { HERO, heroConfig } from ${kit('hero/hero.js')};
      export { EXECUTORS, fxCue } from ${kit('hero/exec.js')};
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
  id: 'kit_ai_test',
  world: 'flat',
  seed: 7,
  title: { en: 'AI test', ko: 'AI 테스트' },
  summary: { en: 'Test', ko: '테스트' },
  assets: { models: ['goblin', 'adventurer_ranger'], vfx: [], sounds: [] },
};

export const STRINGS = {
  en: { wait: 'Wait {s}s', noAlly: 'No mage', rallied: 'Rallied', rage: 'Rage!', title: 'T' },
  ko: { wait: '{s}초', noAlly: '없음', rallied: '집결', rage: '분노', title: 'T' },
};

export const LAYOUT = {
  anchors: { centre: { fallback: { x: 0, y: 0, z: 0 } } },
  points: {
    playerSpawn: { from: 'centre', offset: [0, 0, 0] },
    gate: { from: 'centre', offset: [0, 0, 14] },
  },
};

const SLASH = {
  role: 'attack.slash',
  cue: { from: 0.3, damage: 10, arcDeg: 110, reach: 1.6 },
  cooldown: 1.2,
  windup: 0.25,
  knock: 2,
};

export const UNITS = {
  _biped: {
    model: ['goblin'],
    body: { radius: 0.34, height: 1.95 },
    health: { hp: 100 },
    tags: ['actor'],
    move: { speed: 3.6 },
  },
  captain: {
    extends: '_biped',
    player: true,
    model: ['adventurer_ranger'],
    faction: 'defenders',
    tags: ['player'],
    health: { hp: 160 },
    abilities: ['captain_slash', 'call_burst', 'rally'],
  },
  dummy: { extends: '_biped', faction: 'horde', health: { hp: 500 }, brain: { id: 'dummy' } },
  raider: {
    extends: '_biped',
    faction: 'horde',
    tags: ['horde', 'goblin'],
    health: { hp: 60 },
    brain: { id: 'melee', aggro: 16, retarget: 0.3 },
    attacks: { slash: SLASH },
  },
  warden: {
    extends: '_biped',
    faction: 'defenders',
    tags: ['ally'],
    move: { speed: 3 },
    brain: { id: 'guard', aggro: 10, leash: 9 },
    attacks: { slash: SLASH },
  },
  mage: {
    extends: '_biped',
    faction: 'defenders',
    tags: ['ally', 'mage'],
    brain: {
      id: 'caster',
      range: 30,
      castEvery: 2,
      shot: 'firebolt',
      burst: { ability: 'mage_burst' },
    },
  },
  archer: {
    extends: '_biped',
    faction: 'horde',
    brain: { id: 'ranged', range: [6, 20], kite: 5, volley: 2, shot: 'arrow', reloadSec: 1 },
  },
  healer: {
    extends: '_biped',
    faction: 'horde',
    brain: { id: 'support', heal: { amount: 20, below: 0.7, every: 1, radius: 10 }, keepBack: 6 },
  },
  sapper: {
    extends: '_biped',
    faction: 'horde',
    brain: { id: 'sapper', shot: 'pipe_bomb', tossAt: 8 },
  },
  warlord: {
    extends: '_biped',
    faction: 'horde',
    tags: ['boss'],
    health: { hp: 400 },
    attacks: { slash: SLASH },
    brain: {
      id: 'boss',
      phases: [
        { id: 'calm', brain: 'melee', cfg: { aggro: 4 }, until: { hpBelow: 0.5 } },
        {
          id: 'rage',
          brain: 'melee',
          cfg: { aggro: 40 },
          status: 'enraged',
          enter: { toast: 'rage' },
        },
      ],
    },
  },
};

export const ABILITIES = {
  captain_slash: {
    exec: 'melee',
    role: 'attack.heavy',
    damage: 30,
    cooldown: 0,
    cue: { reach: 2 },
  },
  call_burst: {
    exec: 'delegate',
    delegate: { arch: 'mage', order: 'channel' },
    maxRange: 22,
    cooldown: 18,
    toast: { ok: 'rallied', fail: 'noAlly', wait: 'wait' },
  },
  mage_burst: {
    exec: 'aoe',
    radius: 7,
    damage: 60,
    impulse: 9,
    falloff: 0.5,
    cooldown: 0,
    fx: {
      impact: [
        { vfx: 'radiant_smite', scale: 2.2 },
        { sound: 'frag_blast', gain: 0.8 },
      ],
    },
  },
  rally: { exec: 'aura', radius: 10, heal: 30, cooldown: 25, status: { id: 'rallied', dur: 8 } },
  big: { exec: 'buff', targets: 'self', cooldown: 5, priority: 2, status: { id: 'rallied' } },
  small: { exec: 'buff', targets: 'self', cooldown: 5, priority: 1, status: { id: 'rallied' } },
  costly: { exec: 'buff', targets: 'self', cooldown: 1, cost: { stamina: 500 } },
};

export const STATUS = {
  enraged: { dur: 0, mods: { speed: 1.3, damage: 1.4 } },
  rallied: { dur: 8, mods: { damage: 1.2 } },
};

export const SHOTS = {
  firebolt: { mode: 'body', speed: 26, gravity: 9.81 },
  arrow: { mode: 'ray', speed: 38, gravity: 0 },
  pipe_bomb: { mode: 'body', speed: 12, gravity: 9.81, fuse: 2.5 },
};

export const MODULES = [
  'ai',
  'hero',
  'abilities',
  'body',
  'anim',
  'health',
  'combat',
  'status',
  'lod',
];

/** Scripted input: `set({ move, sprint })`, `press(action)` (an edge until `release`). */
export const createInput = () => {
  const state = { move: { x: 0, y: 0 }, sprint: false };
  const edges = new Set();
  return {
    state,
    pressed: (a) => edges.has(a),
    takeIntents: () => [],
    set: (v) => Object.assign(state, v),
    press: (a) => edges.add(a),
    release: () => edges.clear(),
  };
};

/** Records `hud.toast` and `follow.setTarget`. */
export const createUi = () => {
  const toasts = [];
  return {
    toasts,
    hud: { toast: (text, ms) => toasts.push({ text, ms }), damageFlash: () => {} },
    follow: {
      yaw: 0,
      target: null,
      setTarget(p) {
        this.target = p;
      },
      shake: () => {},
    },
  };
};

export const baseSpec = (over = {}) => ({
  meta: META,
  strings: STRINGS,
  sim: { rng: 'streams', move: 'deferred' },
  modules: MODULES,
  tables: { units: UNITS, abilities: ABILITIES, status: STATUS, shots: SHOTS },
  layout: LAYOUT,
  hero: {
    arch: 'captain',
    at: 'layout.playerSpawn',
    bind: {
      attack: 'ability:captain_slash',
      ability: 'ability:call_burst',
      rally: 'ability:rally',
      command: 'ui:radial',
    },
  },
  ...over,
});

/** A plugin set: a `dummy` brain that stands still, and the fake shots service. */
export const plugins = (shots, extra = {}) => ({
  brains: {
    dummy: () => ({
      id: 'dummy',
      initial: 'idle',
      states: { idle: { update: (e, dt) => e.K.body.drive(e, 0, 0) } },
    }),
    ...(extra.brains || {}),
  },
  build: (K) => {
    if (!K.shots) {
      K.shots = {
        fire: (id, owner, from, aim, opts) => {
          shots.push({ id, owner, from, aim, opts, t: K.game.time });
          return {};
        },
      };
    }
    extra.build?.(K);
  },
  ...(extra.systems ? { systems: extra.systems } : {}),
});

/** Boots the arena; returns `{ K, game, input, ui, shots, errors, step(n) }`. */
export const boot = ({ seed = 7, spec: specOver = {}, extra = {}, hero = true } = {}) => {
  const shots = [];
  const spec = baseSpec({ plugins: plugins(shots, extra), ...specOver });
  if (!hero) delete spec.hero;
  const def = KIT.defineGame(spec);
  const game = M.createGame({ seed });
  const errors = [];
  game.on('error', (e) => errors.push(e));
  const input = createInput();
  const ui = createUi();
  def.setup(game, { lang: 'en', input, hud: ui.hud, follow: ui.follow });
  game.start();
  const K = game.kit;
  const step = (n = 1, each) => {
    for (let i = 0; i < n; i += 1) {
      each?.(i);
      game.advance(game.dt);
      input.release();
    }
  };
  return { K, game, def, input, ui, shots, errors, step };
};

export const near = (a, b, eps, msg) => {
  if (!(Math.abs(a - b) <= eps)) throw new Error(`${msg}: ${a} vs ${b} (±${eps})`);
};

/** Stable fingerprint of every unit (position, hp, state) for determinism checks. */
export const fingerprint = (K) =>
  K.store
    .with('unit')
    .map(
      (e) =>
        `${e.id}:${e.unit.arch}:${e.position.x.toFixed(5)},${e.position.z.toFixed(5)}:${(e.hp ?? 0).toFixed(4)}:${e.machine?.state}`,
    )
    .join('|');
