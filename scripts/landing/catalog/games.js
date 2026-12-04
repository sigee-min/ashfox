'use strict';

/**
 * Playable showcase games the landing viewer can start on top of a world.
 *
 * Ashfox has no game, simulation or cinematic concept: these rows only name which
 * compiled catalog assets a game pulls in. Game logic (physics, player controller, AI,
 * HUD) lives in the repository `showcase/demo/` tree (`showcase/demo/games/`). Each game folder's `meta.json` is the
 * single asset source: this module scans `showcase/demo/games/<dir>/meta.json` in directory
 * order, so adding a game needs no edit here. The landing build resolves every required
 * id to its catalog href and fails when one is missing; `assets.optional` ids are warned
 * about and omitted until they are authored.
 */
const fs = require('node:fs');
const path = require('node:path');

const GAMES_DIR = path.join(__dirname, '../../../showcase/demo/games');
const KINDS = ['models', 'vfx', 'sounds'];

const idList = (value, where) => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id)) {
    throw new Error(`${where} must be a list of asset ids`);
  }
  return [...value];
};

const readEntry = (dir) => {
  const file = path.join(GAMES_DIR, dir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const key of ['id', 'world']) {
    if (typeof meta[key] !== 'string' || !meta[key]) throw new Error(`${file}: ${key} is required`);
  }
  const assets = meta.assets || {};
  const optional = assets.optional || {};
  const entry = { id: meta.id, world: meta.world, title: meta.title, summary: meta.summary };
  for (const kind of KINDS) entry[kind] = idList(assets[kind], `${file}: assets.${kind}`);
  entry.optional = Object.fromEntries(
    KINDS.map((kind) => [kind, idList(optional[kind], `${file}: assets.optional.${kind}`)]),
  );
  return entry;
};

const scanGames = () => {
  if (!fs.existsSync(GAMES_DIR)) return [];
  return fs
    .readdirSync(GAMES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(GAMES_DIR, d.name, 'meta.json')))
    .map((d) => d.name)
    .sort()
    .map(readEntry);
};

const GAME_ENTRIES = scanGames();

const ids = new Set();
for (const game of GAME_ENTRIES) {
  if (ids.has(game.id)) throw new Error(`Duplicate game id ${game.id}`);
  ids.add(game.id);
}

module.exports = { GAME_ENTRIES };
