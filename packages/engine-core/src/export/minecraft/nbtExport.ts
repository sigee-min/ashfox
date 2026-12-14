import type { StructureProduct } from '../../compiler/structure/contract';
import { encodeStructureNbt } from './nbt';

export const exportStructureNbt = ({ blocks, grid, gridHooks }: StructureProduct): Uint8Array =>
  encodeStructureNbt(blocks, grid, gridHooks);
