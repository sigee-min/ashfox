/** Landing stage: one compiled showcase asset per domain, resolved against the built catalog. */
export const STAGE_ITEMS = [
  { domain: 'model', id: 'tideline_heron', view: '3d', motion: 'fish' },
  { domain: 'structure', id: 'tidal_observatory', view: '3d', section: true },
  { domain: 'world', id: 'floating_orchard', view: '3d', mountDomain: 'structure' },
  { domain: 'vfx', id: 'spore_bloom', view: '3d', motion: 'spore_bloom' },
  {
    domain: 'sprite',
    id: 'wayfinder_dial',
    view: 'image',
    alt: 'stageSpriteAlt',
  },
  { domain: 'sound', id: 'evening_marsh', view: 'audio', alt: 'stageWaveAlt' },
];

export const STAGE_LABEL_KEYS = {
  model: ['domainModel', 'requestModel'],
  structure: ['domainStructure', 'requestStructure'],
  world: ['domainWorld', 'requestWorld'],
  vfx: ['domainVfx', 'requestVfx'],
  sprite: ['domainSprite', 'requestSprite'],
  sound: ['domainSound', 'requestSound'],
};

/**
 * Worlds served as a centred chunk window (plus the settlements standing in it) so the first
 * load stays small. The hero keeps the horizon around its window; the stage world tab drops it
 * and shows the window as a diorama under studio lighting.
 */
export const HERO_WORLD = { id: 'lantern_harbor', chunkSpan: 2 };
export const WINDOWED_WORLDS = [
  HERO_WORLD,
  { id: 'floating_orchard', chunkSpan: 2, diorama: true },
];

export const HOW_STEPS = [
  { title: 'howStep1', body: 'howStep1Body', command: 'ashfox library std search biped' },
  { title: 'howStep2', body: 'howStep2Body', command: 'ashfox check assets/' },
  { title: 'howStep3', body: 'howStep3Body', command: 'ashfox build assets/ --sdk three' },
];

export const ENGINE_TARGETS = [
  { label: 'Three.js', flag: '--sdk three', docPath: '/docs/guides/sdk/' },
  { label: 'Unity', flag: '--sdk unity', docPath: '/docs/guides/sdk/' },
  { label: 'Godot 4', flag: '--sdk godot', docPath: '/docs/guides/sdk/' },
  { label: 'glTF 2.0', flag: '*.glb', docPath: '/docs/guides/game-assets/' },
];
