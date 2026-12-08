import { parseBlockState } from '../../../project/structure/state';

export const isStairOrSlab = (state: string): boolean => {
  const name = parseBlockState(state).name;
  return name.endsWith('_stairs') || name.endsWith('_slab');
};
