import type { BlockCatalog } from '../../compiler/structure/tiles/catalog';
import { blockProperties, type BlockState } from '../../project/structure/block';
import type { ParsedBlockState } from '../../project/structure/state';

export const javaBlockState = (blocks: BlockCatalog, state: BlockState): ParsedBlockState => {
  if (state.block === 'air') return { name: 'minecraft:air', properties: {} };
  const target = blocks.get(state.block)?.value.minecraft;
  if (!target) throw new Error('Block "' + state.block + '" has no minecraft export id.');
  if (!/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/u.test(target))
    throw new Error('Invalid minecraft export id for block "' + state.block + '".');
  return {
    name: target.includes(':') ? target : 'minecraft:' + target,
    properties: blockProperties(state),
  };
};
