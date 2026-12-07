import { srgb } from '../../../../textures/colorSpace';
import {
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  setCell,
  shade,
  voxelKey,
  type PropCell,
  type VoxelGrid,
} from './worldPropGrid';

export { decodeVoxelX, decodeVoxelY, decodeVoxelZ, voxelKey, type PropCell, type VoxelGrid };

export type PropSpecies = 'rock' | 'log' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';
export type PropVariant =
  'oak' | 'birch' | 'dead' | 'conifer' | 'palm' | 'shrub' | 'hedge' | 'rock' | 'log' | 'marker';

interface PropClass {
  readonly species: PropSpecies;
  readonly variant: PropVariant;
  readonly berries: boolean;
}

const MARKER_WOOD = srgb(0.68, 0.52, 0.36);

const propCls = (species: PropSpecies, variant: PropVariant, berries = false): PropClass => ({
  species,
  variant,
  berries,
});

const PROP_CLASS_RULES: readonly (readonly [RegExp, (lower: string) => PropClass])[] = [
  [/(?:fallen|dead|mossy)_log/, () => propCls('log', 'log')],
  [/rock|boulder|stone|outcrop/, () => propCls('rock', 'rock')],
  [/dead|snag|withered|charred|burnt/, () => propCls('broadleaf', 'dead')],
  [/pine|spruce|fir|conifer|cedar/, () => propCls('conifer', 'conifer')],
  [/palm/, () => propCls('palm', 'palm')],
  [/hedge/, () => propCls('shrub', 'hedge')],
  [/bush|shrub|thicket|berry/, (lower) => propCls('shrub', 'shrub', /berry/.test(lower))],
  [/birch|aspen/, () => propCls('broadleaf', 'birch')],
  [/tree|oak|maple|elm|willow|grove/, () => propCls('broadleaf', 'oak')],
];

/** Classifies an asset id; unmatched (non-vegetation) assets get the neutral timber marker. */
export const classifyPropAsset = (asset: string): PropClass => {
  const lower = asset.toLowerCase();
  for (const [re, build] of PROP_CLASS_RULES) if (re.test(lower)) return build(lower);
  return propCls('marker', 'marker');
};

/** Builds a compact voxel post marker for custom unmatched POI/scatter props. */
export const buildMarkerGrid = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  const tint = shade(MARKER_WOOD, rng() < 0.4 ? 0.94 : 1.0);
  for (let y = 0; y < 6; y += 1) setCell(cells, 0, y, 0, 'prop_wood_plank', tint);
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) setCell(cells, x, 6, z, 'prop_wood_plank', tint);
  }
  return { size: 0.3, cells };
};

export const hashString = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};
