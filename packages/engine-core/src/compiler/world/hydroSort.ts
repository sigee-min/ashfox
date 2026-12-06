export { MinHeap } from '../../math/minHeap';

const comesBefore = (a: number, b: number, filled: Float32Array): boolean => {
  const ha = filled[a]!;
  const hb = filled[b]!;
  return ha > hb || (ha === hb && a < b);
};

const insertionSortRange = (
  order: Int32Array,
  filled: Float32Array,
  lo: number,
  hi: number,
): void => {
  for (let i = lo + 1; i <= hi; i += 1) {
    const key = order[i]!;
    let j = i - 1;
    while (j >= lo && comesBefore(key, order[j]!, filled)) {
      order[j + 1] = order[j]!;
      j -= 1;
    }
    order[j + 1] = key;
  }
};

const swapOrder = (order: Int32Array, a: number, b: number): void => {
  const t = order[a]!;
  order[a] = order[b]!;
  order[b] = t;
};

const partitionHeightRange = (
  order: Int32Array,
  filled: Float32Array,
  lo: number,
  hi: number,
): number => {
  const mid = (lo + hi) >> 1;
  if (comesBefore(order[mid]!, order[lo]!, filled)) swapOrder(order, lo, mid);
  if (comesBefore(order[hi]!, order[lo]!, filled)) swapOrder(order, lo, hi);
  if (comesBefore(order[mid]!, order[hi]!, filled)) swapOrder(order, mid, hi);
  const pivot = order[hi]!;
  let i = lo - 1;
  for (let j = lo; j < hi; j += 1) {
    if (comesBefore(order[j]!, pivot, filled)) {
      i += 1;
      swapOrder(order, i, j);
    }
  }
  const p = i + 1;
  order[hi] = order[p]!;
  order[p] = pivot;
  return p;
};

/** In-place iterative quicksort ordering grid indices by descending height then ascending index. */
export const sortOrderByHeightDesc = (order: Int32Array, filled: Float32Array): void => {
  if (order.length <= 1) return;
  const stackLo = new Int32Array(64);
  const stackHi = new Int32Array(64);
  let sp = 1;
  stackLo[0] = 0;
  stackHi[0] = order.length - 1;
  while (sp > 0) {
    sp -= 1;
    let lo = stackLo[sp]!;
    let hi = stackHi[sp]!;
    while (hi - lo > 16) {
      const p = partitionHeightRange(order, filled, lo, hi);
      if (p - lo < hi - p) {
        stackLo[sp] = p + 1;
        stackHi[sp] = hi;
        sp += 1;
        hi = p - 1;
      } else {
        stackLo[sp] = lo;
        stackHi[sp] = p - 1;
        sp += 1;
        lo = p + 1;
      }
    }
    if (hi > lo) insertionSortRange(order, filled, lo, hi);
  }
};
