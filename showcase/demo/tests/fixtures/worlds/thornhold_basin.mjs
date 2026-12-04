/**
 * World fixture `thornhold_basin` for headless game tests: a flat synthetic manifest with the
 * real Thornhold settlement layout, flat height bins, structure collider bounds and named
 * anchors. The kit harness reads `manifest()`, `bins()`, `structureBounds()` and `anchors(P)`.
 */

/** Sellswords pois (world authoring adds the real ones later); names match its layout anchors. */
export const SELLSWORDS_POIS = [
  ['tavern', [-8, 6, -30], 0],
  ['alarm_bell', [4, 6, -22], 0],
  ['mercenary_camp', [-14, 6, -24], 0],
  ['pass_west', [-70, 6, 80], 180],
  ['pass_east', [70, 6, 80], 180],
  ['post_gate', [0, 6, 10], 0],
  ['post_west_wall', [-12, 6, 10], 0],
  ['post_east_wall', [12, 6, 10], 0],
  ['post_west_tower', [-23, 6, 4], 0],
  ['post_east_tower', [23, 6, 4], 0],
];

export const chunkList = (manifest) => {
  const per = manifest.size / manifest.chunkSize;
  const chunks = [];
  for (let cx = 0; cx < per; cx++) for (let cz = 0; cz < per; cz++) chunks.push({ cx, cz });
  return chunks;
};

export const THORNHOLD = [
  ['chapel', 'stone_chapel', [4, 6, -60], 0, [18, 11]],
  ['hold_inn', 'tavern', [-15, 6, -32], 90, [15, 19]],
  ['hold_forge', 'blacksmith', [16, 6, -26], 270, [14, 16]],
  ['lane_house_west', 'timber_house', [-12, 6, -10], 70, [13, 14]],
  ['lane_house_east', 'timber_house', [15, 6, -8], 290, [13, 14]],
  ['chapel_house', 'timber_house', [-18, 6, -54], 160, [14, 13]],
  ['meadow_cottage', 'thatch_cottage', [-33, 6, -16], 95, [11, 12]],
  ['orchard_cottage', 'thatch_cottage', [30, 6, -44], 235, [12, 11]],
  ['glebe_cottage', 'thatch_cottage', [20, 6, -59], 200, [12, 11]],
  ['tithe_barn', 'hay_barn', [-36, 6, -40], 75, [12, 16]],
  ['herbalist_cottage', 'storybook_cottage', [35, 6, -20], 265, [19, 21]],
  ['gate_tower_west', 'watchtower', [-23, 6, 4], 0, [11, 11]],
  ['gate_tower_east', 'watchtower', [23, 6, 4], 0, [11, 11]],
];

export const STRUCTURE_BOUNDS = {
  timber_house: { min: [-7.13, 0, -6.66], max: [7.16, 24.5, 5.66] },
  thatch_cottage: { min: [-6.16, 0, -5.66], max: [6.16, 11.5, 5.5] },
  stone_chapel: { min: [-9, 0, -5.66], max: [9.13, 24, 5.66] },
  watchtower: { min: [-5.66, 0, -5.66], max: [5.66, 24.5, 5.66] },
  hay_barn: { min: [-8.13, -0.58, -6.16], max: [8.13, 16.5, 5.16] },
  tavern: { min: [-9.63, 0, -8.66], max: [9.5, 17.5, 6.66] },
  blacksmith: { min: [-8.16, -0.18, -7.66], max: [8.16, 15.5, 6.5] },
  storybook_cottage: { min: [-11.13, -0.18, -10.16], max: [10, 18.5, 9] },
  dungeon_gate: { min: [-9, 0, -9], max: [8.16, 18, 8] },
};

const PAD = 6;

const placement = (settlement, [alias, structure, position, facingDeg, footprint]) => ({
  alias,
  structure,
  position,
  facingDeg,
  footprint,
  maxClearanceDelta: 0,
  padElevation: position[1],
  settlement,
});

/**
 * Flat synthetic thornhold_basin: the real settlement layout on a level plain. The size is
 * 256 (not 128) so the warren gate at z=100 stays on terrain.
 */
export const siegeManifest = ({ pois = false } = {}) => {
  const manifest = {
    id: 'thornhold_basin',
    schemaVersion: 2,
    size: 256,
    chunkSize: 64,
    chunksPerAxis: 4,
    heightMin: 0,
    heightMax: PAD * 2,
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 64,
      spacing: 1,
      decodeMin: 0,
      decodeMax: PAD * 2,
    },
    seaLevel: 0,
    oceanFloor: -20,
    pois: pois
      ? SELLSWORDS_POIS.map(([name, position, facingDeg]) => ({ name, position, facingDeg }))
      : [],
    settlements: [
      {
        name: 'thornhold',
        at: [0, -28],
        padElevation: PAD,
        radius: 52.06,
        safeZone: 52.06,
        placements: THORNHOLD.map((row) => placement('thornhold', row)),
      },
      {
        name: 'muster_field',
        at: [2, 42],
        padElevation: PAD,
        radius: 16,
        safeZone: 28,
        placements: [],
      },
      {
        name: 'goblin_warren',
        at: [6, 96],
        padElevation: PAD,
        radius: 14,
        safeZone: 16,
        placements: [
          placement('goblin_warren', ['warren_gate', 'dungeon_gate', [6, PAD, 100], 180, [8, 6]]),
        ],
      },
    ],
    navGraph: {
      nodes: [
        { id: 'settlement:thornhold', position: [0, PAD, -28] },
        { id: 'muster_field', position: [2, PAD, 42] },
        { id: 'goblin_warren', position: [6, PAD, 96] },
      ],
      edges: [],
    },
  };
  manifest.chunks = chunkList(manifest);
  return manifest;
};

export const flatBins = (manifest) => {
  const bins = new Map();
  for (const { cx, cz } of manifest.chunks) {
    const n = manifest.heightBin.samplesPerAxis;
    bins.set(`${cx}_${cz}`, new Uint16Array(n * n).fill(32768));
  }
  return bins;
};

/** Harness entry points: the manifest carries the Sellswords pois (siege ignores them). */
export const manifest = () => siegeManifest({ pois: true });
export const bins = (m = manifest()) => flatBins(m);
export const structureBounds = () => STRUCTURE_BOUNDS;
export const anchors = (P, m = manifest()) => P.createWorldAnchors(m);
