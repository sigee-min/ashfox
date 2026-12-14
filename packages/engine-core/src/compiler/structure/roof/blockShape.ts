import type { BlockState } from '../../../project/structure/block';
import type { RoofVoxelAccess, StateResolver } from './roofTypes';
export const formOf = (access: RoofVoxelAccess, state: BlockState) =>
  access.blocks.get(state.block)?.value.form;
export const isStairOrSlab = (
  form: NonNullable<ReturnType<StateResolver>['definition']>['form'] | undefined,
) => form === 'stair' || form === 'slab';
