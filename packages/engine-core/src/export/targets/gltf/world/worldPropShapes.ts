import { isTreeAsset } from '../../../../compiler/world/treeCatalog';

export type PropSpecies = 'tree' | 'rock' | 'log' | 'shrub' | 'marker';
export type PropVariant = 'tree' | 'shrub' | 'hedge' | 'rock' | 'log' | 'marker';

interface PropClass {
  readonly species: PropSpecies;
  readonly variant: PropVariant;
  readonly berries: boolean;
}

const propCls = (species: PropSpecies, variant: PropVariant, berries = false): PropClass => ({
  species,
  variant,
  berries,
});

/** Non-tree natural props only: trees resolve through the `TreeSpeciesMeta` asset registry. */
const PROP_CLASS_RULES: readonly (readonly [RegExp, (lower: string) => PropClass])[] = [
  [/(?:fallen|dead|mossy)_log/, () => propCls('log', 'log')],
  [/rock|boulder|stone|outcrop/, () => propCls('rock', 'rock')],
  [/hedge/, () => propCls('shrub', 'hedge')],
  [/bush|shrub|thicket|berry/, (lower) => propCls('shrub', 'shrub', /berry/.test(lower))],
];

/** Classifies an asset id; `marker` means it is not a catalog tree, rock, log or shrub. */
export const classifyPropAsset = (asset: string): PropClass => {
  if (isTreeAsset(asset)) return propCls('tree', 'tree');
  const lower = asset.toLowerCase();
  for (const [re, build] of PROP_CLASS_RULES) if (re.test(lower)) return build(lower);
  return propCls('marker', 'marker');
};
