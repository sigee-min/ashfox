import type { LocalBoxSpec } from './subvoxelBox';
import { MASK_D, MASK_U } from './subvoxelBox';

const axes = [0, 1, 2] as const;
type Corner = [number, number, number];

const slab = (box: LocalBoxSpec, from: Corner, to: Corner): LocalBoxSpec => {
  if (!box.skipMask) return { ...box, from, to };
  const cut = (from[1] !== box.from[1] ? MASK_D : 0) | (to[1] !== box.to[1] ? MASK_U : 0);
  return { ...box, from, to, skipMask: box.skipMask & ~cut };
};

// Only fixed-size block recipes use this walk. Each split advances past its cutter,
// preserving slab order without collecting intermediate arrays of surviving pieces.
const appendVisible = (
  result: LocalBoxSpec[],
  boxes: readonly LocalBoxSpec[],
  box: LocalBoxSpec,
  start: number,
): void => {
  for (let j = start; j < boxes.length; j++) {
    const cutter = boxes[j]!;
    if (axes.some((i) => box.to[i] <= cutter.from[i] || box.from[i] >= cutter.to[i])) continue;
    const from: Corner = [...box.from],
      to: Corner = [...box.to];
    for (const i of axes) {
      if (from[i] < cutter.from[i]) {
        const end: Corner = [...to];
        end[i] = cutter.from[i];
        appendVisible(result, boxes, slab(box, [...from], end), j + 1);
        from[i] = end[i];
      }
      if (to[i] > cutter.to[i]) {
        const begin: Corner = [...from];
        begin[i] = cutter.to[i];
        appendVisible(result, boxes, slab(box, begin, [...to]), j + 1);
        to[i] = begin[i];
      }
    }
    return;
  }
  result.push(box);
};

/** Later trim owns the intersection. */
export const partitionBoxes = (boxes: readonly LocalBoxSpec[]): LocalBoxSpec[] => {
  const result: LocalBoxSpec[] = [];
  for (let i = 0; i < boxes.length; i++) appendVisible(result, boxes, boxes[i]!, i + 1);
  return result;
};
