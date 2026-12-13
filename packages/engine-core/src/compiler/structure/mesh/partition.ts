import type { LocalBoxSpec } from './subvoxelBox';
import { MASK_D, MASK_U } from './subvoxelBox';

const axes = [0, 1, 2] as const;
type Corner = [number, number, number];

// Clip a solid to the outside of a higher-priority box. Each cut peels off
// a disjoint slab before the next axis, leaving only the intersection.
const subtract = (box: LocalBoxSpec, cutter: LocalBoxSpec): LocalBoxSpec[] => {
  if (axes.some((i) => box.to[i] <= cutter.from[i] || box.from[i] >= cutter.to[i])) return [box];
  const pieces: LocalBoxSpec[] = [];
  const from: Corner = [...box.from],
    to: Corner = [...box.to];
  for (const i of axes) {
    if (from[i] < cutter.from[i]) {
      const end: Corner = [...to];
      end[i] = cutter.from[i];
      pieces.push({ ...box, from: [...from], to: end });
      from[i] = end[i];
    }
    if (to[i] > cutter.to[i]) {
      const start: Corner = [...from];
      start[i] = cutter.to[i];
      pieces.push({ ...box, from: start, to: [...to] });
      to[i] = start[i];
    }
  }
  return pieces.map((piece) => {
    if (!box.skipMask) return piece;
    const cut =
      (piece.from[1] !== box.from[1] ? MASK_D : 0) | (piece.to[1] !== box.to[1] ? MASK_U : 0);
    return { ...piece, skipMask: box.skipMask & ~cut };
  });
};

/** Later trim owns the intersection. Only used for fixed-size block recipes. */
export const partitionBoxes = (boxes: readonly LocalBoxSpec[]): LocalBoxSpec[] => {
  const result: LocalBoxSpec[] = [];
  for (const [i, box] of boxes.entries()) {
    let parts = [box];
    for (let j = i + 1; j < boxes.length && parts.length; j++) {
      parts = parts.flatMap((part) => subtract(part, boxes[j]!));
    }
    result.push(...parts);
  }
  return result;
};
