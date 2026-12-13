import { isFootprintCorner, visitRoomPerimeter, type RoomFootprint } from './octagon';

export const visitRoomCorners = (
  { from, to, shape }: RoomFootprint,
  visit: (x: number, z: number) => void,
): void => {
  if (shape === 'octagon') {
    visitRoomPerimeter({ from, to, shape }, (x, z) => {
      if (isFootprintCorner(x, z, from, to, shape)) visit(x, z);
    });
    return;
  }
  for (const z of [from[2], to[2]]) for (const x of [from[0], to[0]]) visit(x, z);
};
