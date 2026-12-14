import type { CardinalFacing, FacadeOpeningSpec } from '../../../project/structure/contract';
import { transformFacing } from '../../../project/structure/facings';
import { mirrorHinge } from '../../../project/structure/state';
import { TURN_RIGHT, OPPOSITE, CARDINAL_OFFSETS } from '../gridQuery';
import type { StructureRoomMeta } from '../contract';
import type { FrameTransform } from '../weather/weathering';
import { octagonWallRange } from './octagon';

export const wallOrientation = (localWall: CardinalFacing, frame: FrameTransform) => {
  const along = localWall === 'north' || localWall === 'south' ? 'east' : 'south';
  const direction = transformFacing(along, frame);
  return {
    wall: transformFacing(localWall, frame),
    localWall,
    reverse: direction === 'west' || direction === 'north',
    mirrored: frame.mirrorX,
  };
};
export type WallOrientation = Readonly<ReturnType<typeof wallOrientation>>;

export interface WallFrame {
  readonly spanLen: number;
  readonly minY: number;
  readonly maxY: number;
  readonly cellAt: (u: number, depthOffset?: number) => readonly [number, number];
}

export const buildWallFrame = (room: StructureRoomMeta, wall: CardinalFacing): WallFrame => {
  const [x0, y0, z0] = room.from;
  const [x1, y1, z1] = room.to;
  const [ox, oz] = CARDINAL_OFFSETS[wall];
  const [u0, u1] =
    room.shape === 'octagon'
      ? octagonWallRange(room.from, room.to, wall)
      : wall === 'north' || wall === 'south'
        ? [x0 + 1, x1 - 1]
        : [z0 + 1, z1 - 1];
  const spanLen = u1 - u0 + 1;
  if (wall === 'north' || wall === 'south') {
    const zBase = wall === 'north' ? z0 : z1;
    return {
      spanLen,
      minY: y0 + 1,
      maxY: y1 - 1,
      cellAt: (u, d = 0) => [u0 + u + ox * d, zBase + oz * d],
    };
  }
  const xBase = wall === 'west' ? x0 : x1;
  return {
    spanLen,
    minY: y0 + 1,
    maxY: y1 - 1,
    cellAt: (u, d = 0) => [xBase + ox * d, u0 + u + oz * d],
  };
};

const localHinge = (
  spec: FacadeOpeningSpec,
  facing: CardinalFacing,
  col: number,
): 'left' | 'right' => {
  if (spec.width === 1) return spec.hinge ?? 'left';
  // Columns advance along +X or +Z. Map the outer edge to the leaf's local frame.
  const [dx, dz] = CARDINAL_OFFSETS[TURN_RIGHT[facing]];
  const rightAdvances = dx > 0 || dz > 0;
  return col >= spec.width / 2 === rightAdvances ? 'right' : 'left';
};

export const doorHinge = (spec: FacadeOpeningSpec, orientation: WallOrientation, col: number) => {
  const localColumn = orientation.reverse ? spec.width - 1 - col : col;
  const hinge = localHinge(spec, OPPOSITE[orientation.localWall], localColumn);
  if (!orientation.mirrored) return hinge;
  return mirrorHinge(hinge);
};
