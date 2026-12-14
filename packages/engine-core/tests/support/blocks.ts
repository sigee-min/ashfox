import { readPaletteState } from '../../src/project/structure/block';
import { testStructureCatalog } from './look';
import { resolveGridState } from '../../src/compiler/structure/tiles/blocks';
import { stateKey } from '../../src/project/structure/block';
export const cell = (source: string) =>
  resolveGridState(testStructureCatalog.blocks, readPaletteState(source));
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
  literal(turnState(readPaletteState(raw), rotation));
export const mirrorBlockState = (raw: string, axis: MirrorAxis) =>
  literal(reflectState(readPaletteState(raw), axis));
