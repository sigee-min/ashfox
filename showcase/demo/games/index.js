import siege from './siege/index.js';
import sellswords from './sellswords/index.js';

/**
 * Game registry for the landing viewer, keyed by game id. Each definition names its
 * world, the catalog asset ids it needs (resolved to hrefs by the landing build from
 * `scripts/landing/catalog/games.js`), its HUD strings, a `setup(game, ctx)` that builds
 * the level and the player, and a `view(game)` the HUD renders every frame.
 */
export const GAMES = new Map([siege, sellswords].map((def) => [def.id, def]));

export const getGameDef = (id) => GAMES.get(id) || null;

export const listGames = () => [...GAMES.values()];
