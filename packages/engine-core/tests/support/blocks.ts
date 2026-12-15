import { toBlockState } from '../../src/project/structure/block';
import { parseBlockState } from '../../src/project/structure/literal';
export const asState = (source: string) => toBlockState(parseBlockState(source));
import { testStructureCatalog } from './look';
import { resolveGridState } from '../../src/compiler/structure/tiles/blocks';
import { stateKey } from '../../src/project/structure/block';
export const cell = (source: string) =>
  resolveGridState(testStructureCatalog.blocks, asState(source));
export const literal = (state: import('../../src/project/structure/block').BlockState) =>
  (state.block.includes(':') ? '' : 'minecraft:') + stateKey(state);
export const blockNames = () => [...testStructureCatalog.blocks.keys()];
export const barkBlocks = [...testStructureCatalog.blocks.values()]
  .filter((b) => b.value.tags.includes('bark'))
  .map((b) => ({ name: b.id, side: b.value.surface, top: b.value.top }));
export const leafBlocks = [...testStructureCatalog.blocks.values()]
  .filter((b) => b.value.form === 'foliage')
  .map((b) => ({ name: b.id, tile: b.value.surface }));

import { turnState, reflectState } from '../../src/project/structure/block';
import type { BlockRotation, MirrorAxis } from '../../src/project/structure/contract';
export const rotateBlockState = (raw: string, rotation: BlockRotation) =>
  literal(turnState(asState(raw), rotation));
export const mirrorBlockState = (raw: string, axis: MirrorAxis) =>
  literal(reflectState(asState(raw), axis));
