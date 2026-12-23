/** The article that explains how to make each kind, and the finished asset each article shows. */
export const GUIDE_ROUTES = Object.freeze({
  model: 'guides/models',
  structure: 'language/structures',
  world: 'language/worlds',
  vfx: 'guides/vfx',
  sprite: 'guides/sprites',
  tile: 'guides/sprites',
  sound: 'guides/sounds',
});

/** Keyed by the English route below /docs/; the article then starts with a picture of its asset. */
export const ARTICLE_ASSETS = Object.freeze({
  '': 'fantasy_harbor',
  'guides/ai-agent-quick-start': 'wayfinder_dial',
  'guides/animation': 'climbing_gecko',
  'guides/create-a-new-theme': 'fantasy_harbor',
  'guides/models': 'tideline_heron',
  'guides/precision-modeling': 'orchard_automaton',
  'guides/sounds': 'glass_chime',
  'guides/sprites': 'shell_badge',
  'guides/vfx': 'prismatic_ripple',
  'language/sounds': 'evening_marsh',
  'language/sprites': 'seed_pouch',
  'language/structures': 'tidal_observatory',
  'language/syntax': 'port_sailor',
  'language/textures': 'clockwork_tram',
  'language/vfx': 'spore_bloom',
  'language/worlds': 'fantasy_harbor',
});
