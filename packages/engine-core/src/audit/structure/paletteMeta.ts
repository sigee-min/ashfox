import { readCell } from '../../compiler/structure/bricks';
import type { StructureGrid } from '../../compiler/structure/contract';
import type { GridState } from '../../compiler/structure/tiles';
import { stateParts } from '../../project/structure/block';
import type { CardinalFacing } from '../../project/structure/contract';
import { readFacing } from '../../project/structure/facings';

import { describeBlockState, type BlockDescriptor } from '../../compiler/structure/tiles';

export interface StairInfo {
  readonly facing: CardinalFacing;
  readonly half: 'bottom' | 'top';
  readonly shape: string;
}

const readStairInfo = (state: GridState): StairInfo => {
  const { properties } = stateParts(state);
  const facing = readFacing(properties);
  const half = properties.half === 'top' ? 'top' : 'bottom';
  return { facing, half, shape: properties.shape ?? 'straight' };
};

export interface PaletteStateMeta {
  readonly baseId: string;
  readonly descriptor: BlockDescriptor;
  readonly isDoor: boolean;
  readonly isStair: boolean;
  readonly stairInfo: StairInfo | null;
  readonly isSlab: boolean;
  readonly isTopSlab: boolean;
  readonly isLadder: boolean;
  readonly isPassable: boolean;
  readonly canStandOn: boolean;
  readonly isRoofCover: boolean;
  readonly isWallBarrier: boolean;
  readonly isOpening: boolean;
}

const isRoofCapable = (desc: BlockDescriptor): boolean => {
  if (desc.solidOpaque || desc.shape === 'stair' || desc.shape === 'slab') return true;
  if (desc.shape === 'trapdoor' || desc.shape === 'door') return true;
  if (desc.shape === 'full' && desc.material === 'foliage') return true;
  return desc.shape === 'full' && desc.material === 'glass';
};

const isBarrierBlock = (
  index: number,
  desc: BlockDescriptor,
  isPassable: boolean,
  isDoor: boolean,
): boolean => {
  if (index <= 0) return false;
  if (isDoor || desc.shape === 'pane' || desc.shape === 'wall' || desc.shape === 'fence')
    return true;
  return !isPassable;
};

/** Returns decoded palette metadata for an in-bounds non-air voxel, or null. */
export const voxelMetaAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): PaletteStateMeta | null => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const st = readCell(grid.voxels, (y * d + z) * w + x);
  return st > 0 ? paletteMeta[st]! : null;
};

/** Pre-decodes every palette entry once so voxel passes stay O(1) per cell. */
export const buildPaletteMeta = (states: readonly GridState[]): readonly PaletteStateMeta[] =>
  states.map((state, index) => {
    const descriptor = describeBlockState(state);
    if (index === 0) {
      return {
        baseId: state.block,
        descriptor,
        isDoor: false,
        isStair: false,
        stairInfo: null,
        isSlab: false,
        isTopSlab: false,
        isLadder: false,
        isPassable: true,
        canStandOn: false,
        isRoofCover: false,
        isWallBarrier: false,
        isOpening: false,
      };
    }
    const baseId = state.block;
    const isDoor = descriptor.shape === 'door';
    const isStair = descriptor.shape === 'stair';
    const isSlab = descriptor.shape === 'slab';
    const isLadder = descriptor.climbable;
    const isPassable = descriptor.passable;
    const canStandOn = descriptor.standable;
    const isRoofCover = isRoofCapable(descriptor);
    const isWallBarrier = isBarrierBlock(index, descriptor, isPassable, isDoor);
    const isOpening = isDoor || descriptor.shape === 'pane' || descriptor.material === 'glass';
    return {
      baseId,
      descriptor,
      isDoor,
      isStair,
      stairInfo: isStair ? readStairInfo(state) : null,
      isSlab,
      isTopSlab: isSlab && state.properties?.type === 'top',
      isLadder,
      isPassable,
      canStandOn,
      isRoofCover,
      isWallBarrier,
      isOpening,
    };
  });
