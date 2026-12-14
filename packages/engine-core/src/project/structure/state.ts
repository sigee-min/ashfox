import type { CardinalFacing } from './contract';
import { toBlockState, blockProperties } from './block';
export {
  parseBlockState,
  formatBlockState,
  minecraftStateError,
  type ParsedBlockState,
} from './literal';

export const mirrorHinge = (hinge: string) => (hinge === 'left' ? 'right' : 'left');

export const withBlockFacing = (state: import('./block').BlockState, facing: CardinalFacing) => ({
  ...state,
  facing,
});
export const withBlockProperties = (
  state: import('./block').BlockState,
  patch: Readonly<Record<string, string>>,
) =>
  toBlockState(
    { name: state.block, properties: { ...blockProperties(state), ...patch } },
    state.sourceNamespace,
  );
