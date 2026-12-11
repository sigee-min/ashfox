import type { CardinalFacing } from '../../project/structure/contract';
import { parseBlockState } from '../../project/structure/state';
import { describeBlockState, type BlockDescriptor } from '../../compiler/structure/tiles/blocks';

export interface StairInfo {
  readonly facing: CardinalFacing;
  readonly half: 'bottom' | 'top';
  readonly shape: string;
}

const readStairInfo = (state: string): StairInfo => {
  const { properties } = parseBlockState(state);
  const f = properties.facing;
  const facing: CardinalFacing = f === 'south' || f === 'east' || f === 'west' ? f : 'north';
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

/** Pre-decodes every palette entry once so voxel passes stay O(1) per cell. */
export const buildPaletteMeta = (states: readonly string[]): readonly PaletteStateMeta[] =>
  states.map((state, index) => {
    const descriptor = describeBlockState(state);
    if (index === 0) {
      return {
        baseId: state,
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
    const bracket = state.indexOf('[');
    const baseId = bracket === -1 ? state : state.slice(0, bracket);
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
      isTopSlab: isSlab && state.includes('type=top'),
      isLadder,
      isPassable,
      canStandOn,
      isRoofCover,
      isWallBarrier,
      isOpening,
    };
  });
