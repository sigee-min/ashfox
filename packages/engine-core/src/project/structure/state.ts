import type { CardinalFacing } from './contract';
import { toBlockState, blockProperties } from './block';
export { parseBlockState, formatBlockState, type ParsedBlockState } from './literal';

export const mirrorHinge = (hinge: string) => (hinge === 'left' ? 'right' : 'left');

export const withBlockFacing = (state: import('./block').BlockState, facing: CardinalFacing) => ({
  ...state,
  facing,
});
export const withBlockProperties = (
  state: import('./block').BlockState,
  patch: Readonly<Record<string, string>>,
) => ({
  collision: state.collision,
  mountCollision: state.mountCollision,
  ...toBlockState(
    { name: state.block, properties: { ...blockProperties(state), ...patch } },
    state.sourceNamespace,
  ),
});
