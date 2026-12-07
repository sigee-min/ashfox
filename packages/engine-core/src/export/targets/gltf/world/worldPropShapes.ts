export type PropSpecies = 'rock' | 'log' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';
export type PropVariant =
  'oak' | 'birch' | 'dead' | 'conifer' | 'palm' | 'shrub' | 'hedge' | 'rock' | 'log' | 'marker';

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

/** Classifies an asset id; `marker` means it is not vegetation, rock or log. */
export const classifyPropAsset = (asset: string): PropClass => {
  const lower = asset.toLowerCase();
  for (const [re, build] of PROP_CLASS_RULES) if (re.test(lower)) return build(lower);
  return propCls('marker', 'marker');
};
