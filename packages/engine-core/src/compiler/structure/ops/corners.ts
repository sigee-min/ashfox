import { octagonChamfer, type RoomFootprint } from './octagon';

export const visitRoomCorners = (
  { from, to, shape }: RoomFootprint,
  visit: (x: number, z: number) => void,
): void => {
  const [x0, , z0] = from;
  const [x1, , z1] = to;
  if (shape !== 'octagon') {
    for (const z of [z0, z1]) for (const x of [x0, x1]) visit(x, z);
    return;
  }
  const c = octagonChamfer(x1 - x0 + 1, z1 - z0 + 1);
  // Keep perimeter order, merging coincident endpoints on three-cell spans.
  const row = (z: number, inset: number) => {
    visit(x0 + inset, z);
    if (x0 + inset !== x1 - inset) visit(x1 - inset, z);
  };
  row(z0, c);
  if (c === 2) row(z0 + 1, 1);
  if (c > 0) {
    row(z0 + c, 0);
    if (z0 + c !== z1 - c) row(z1 - c, 0);
  }
  if (c === 2) row(z1 - 1, 1);
  if (z0 !== z1) row(z1, c);
};
