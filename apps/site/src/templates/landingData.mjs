/** The world on the first screen: its stills and its 3D view. */
export const HERO_WORLD = { id: 'fantasy_harbor' };
export const WINDOWED_WORLDS = [HERO_WORLD];
export const HERO_TIMES = [
  { id: 'day', label: 'timeDay' },
  { id: 'low', label: 'timeLow' },
  { id: 'dusk', label: 'timeDusk' },
];

/**
 * The workbench, one compiled showcase asset per kind. `excerpt` lists the source lines on show as
 * [text of the first line, number of lines]. A mark ties one of these lines to a place in the
 * still, given in percent. The build fails when a text no longer names exactly one source line.
 */
export const WORKBENCH = [
  {
    kind: 'model',
    label: 'domainModel',
    request: 'requestModel',
    id: 'tideline_heron',
    clip: 'fish',
    excerpt: [
      ['coat=ramp(', 3],
      ['cube shank', 1],
      ['cube fold', 1],
      ['cube beak', 1],
      ['export motion fish', 2],
    ],
    marks: [
      { line: 'cube beak', at: [57, 28] },
      { line: 'cube fold', at: [43, 56] },
      { line: 'cube shank', at: [44.5, 75] },
    ],
  },
  {
    kind: 'structure',
    label: 'domainStructure',
    request: 'requestStructure',
    id: 'tidal_observatory',
    interior: 'structure-interior',
    excerpt: [
      ['room gallery', 1],
      ['place chart_table', 1],
      ['facade daylight', 3],
      ['on = gallery; style = spire', 1],
      ['battlement = true', 1],
      ['set { at = (9b, 2b, 12b)', 1],
    ],
    marks: [
      { line: 'window { at', at: [61, 85], view: 'exterior' },
      { line: 'on = gallery; style = spire', at: [55, 45], view: 'exterior' },
      { line: 'battlement = true', at: [54, 67], view: 'exterior' },
      { line: 'place chart_table', at: [65, 58], view: 'interior' },
      { line: 'window { at', at: [69, 35], view: 'interior' },
      { line: 'set { at = (9b, 2b, 12b)', at: [20.5, 37], view: 'interior' },
    ],
  },
  {
    kind: 'world',
    label: 'domainWorld',
    request: 'requestWorld',
    id: 'fantasy_harbor',
    excerpt: [
      ['place inn', 4],
      ['place beacon', 1],
      ['populate piers', 1],
      ['zone bay', 2],
    ],
    marks: [
      { line: 'place beacon', at: [52, 40] },
      { line: 'populate brigs', at: [15, 57] },
      { line: 'place stalls', at: [64.5, 57] },
      { line: 'populate piers', at: [35, 57.5] },
    ],
  },
  {
    kind: 'vfx',
    label: 'domainVfx',
    request: 'requestVfx',
    id: 'spore_bloom',
    clip: 'spore_bloom',
    excerpt: [
      ['palette { core', 1],
      ['element cap', 3],
      ['element frill', 3],
      ['emitter pollen', 4],
    ],
    marks: [
      { line: 'element cap', at: [38, 40] },
      { line: 'element frill', at: [31.5, 57] },
      { line: 'emitter pollen', at: [51, 46] },
    ],
  },
  {
    kind: 'sprite',
    label: 'domainSprite',
    request: 'requestSprite',
    id: 'wayfinder_dial',
    excerpt: [
      ['disc rim', 1],
      ['polygon tick_4', 1],
      ['polygon north', 2],
      ['disc pivot', 1],
    ],
    // The canvas is 128 px wide, so these are the coordinates of the source.
    marks: [
      { line: 'disc rim', at: [(115 / 128) * 100, (64 / 128) * 100] },
      { line: 'polygon tick_4', at: [(64 / 128) * 100, (100.5 / 128) * 100] },
      { line: 'polygon north', at: [(80 / 128) * 100, (44 / 128) * 100] },
      { line: 'disc pivot', at: [(64 / 128) * 100, (64 / 128) * 100] },
    ],
  },
  {
    kind: 'sound',
    label: 'domainSound',
    request: 'requestSound',
    id: 'evening_marsh',
    excerpt: [
      ['voice peeper', 2],
      ['voice plop', 2],
      ['step note_4', 2],
      ['step note_6', 1],
      ['loop { at', 1],
    ],
    // The file starts where the loop has faded in, 860 ms into the source, and lasts 3640 ms.
    marks: [
      { line: 'step note_4', at: [((2081 - 860) / 3640) * 100, 0] },
      { line: 'step note_5', at: [((3120 - 860) / 3640) * 100, 0] },
      { line: 'step note_6', at: [((3704 - 860) / 3640) * 100, 0] },
    ],
  },
];

export const ENGINE_TARGETS = [
  {
    label: 'Three.js',
    body: 'engineThree',
    flag: '--sdk three',
    docPath: '/docs/guides/sdk/#three-js',
  },
  {
    label: 'Bevy 0.20.1',
    body: 'engineBevy',
    flag: '--sdk bevy',
    docPath: '/docs/guides/sdk/#bevy-0-20-1',
  },
  {
    label: 'glTF 2.0',
    body: 'engineGltf',
    flag: '*.glb',
    docPath: '/docs/guides/game-assets/',
  },
];
