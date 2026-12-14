import { type WorldPropAsset } from './propCatalog';

export const firstWallWidth = (
  choices: readonly WorldPropAsset[],
  turn: number,
  attempt: (asset: WorldPropAsset) => number,
): number => {
  for (let i = 0; i < choices.length; i += 1) {
    const width = attempt(choices[(turn + i) % choices.length]!);
    if (width) return width;
  }
  return 0;
};
