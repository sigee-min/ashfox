/** Closed projected bounds keep edge hits for the exact surface or UV test. */
interface EyeBounds {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

type Visit<T> = (bounds: EyeBounds, accept: (item: T) => boolean) => boolean;

export const eyeBoundsOverlap = (a: EyeBounds, b: EyeBounds) =>
  a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

type Axis<T> = readonly [(item: T) => number, (item: T) => number, number];
type Intersects<Q> = (query: Q, low: readonly number[], high: readonly number[]) => boolean;

// In-place heapsort keeps the same single permutation even on hostile inputs.
const sortRange = <T>(items: T[], start: number, end: number, center: (item: T) => number) => {
  const sift = (root: number, limit: number) => {
    const item = items[start + root]!;
    while (2 * root + 1 < limit) {
      let child = 2 * root + 1;
      if (child + 1 < limit && center(items[start + child + 1]!) > center(items[start + child]!))
        child++;
      if (center(item) >= center(items[start + child]!)) break;
      items[start + root] = items[start + child]!;
      root = child;
    }
    items[start + root] = item;
  };
  const size = end - start;
  for (let i = (size >>> 1) - 1; i >= 0; i--) sift(i, size);
  for (let i = size - 1; i > 0; i--) {
    const max = items[start]!;
    items[start] = items[start + i]!;
    items[start + i] = max;
    sift(0, i);
  }
};

// Three-way quickselect keeps coincident projections together and only revisits
// the side containing the median. Leaves share the same private permutation.
const selectMedian = <T>(
  items: T[],
  start: number,
  end: number,
  mid: number,
  [low, high]: Axis<T>,
) => {
  const center = (item: T) => low(item) + high(item);
  // Limit total partition visits, even if every middle pivot is an extreme.
  // Sorting only the unresolved range bounds this split by O(n log n).
  let budget = 4 * (end - start);
  while (end - start > 1) {
    budget -= end - start;
    if (budget < 0) {
      return sortRange(items, start, end, center);
    }
    const pivot = center(items[(start + end) >>> 1]!);
    let left = start,
      right = end,
      i = start;
    while (i < right) {
      const item = items[i]!;
      const value = center(item);
      if (value < pivot) {
        items[i++] = items[left]!;
        items[left++] = item;
      } else if (value > pivot) {
        items[i] = items[--right]!;
        items[right] = item;
      } else i++;
    }
    if (mid < left) end = left;
    else if (mid >= right) start = right;
    else return;
  }
};

const span = <T>(items: readonly T[], start: number, end: number, axes: readonly Axis<T>[]) => {
  const low: number[] = [],
    high: number[] = [];
  let widest = 0,
    width = -Infinity;
  for (const [min, max, unit] of axes) {
    let lo = Infinity,
      hi = -Infinity;
    for (let i = start; i < end; i++) {
      lo = Math.min(lo, min(items[i]!));
      hi = Math.max(hi, max(items[i]!));
    }
    low.push(lo);
    high.push(hi);
    if ((hi - lo) / unit > width) {
      widest = low.length - 1;
      width = (hi - lo) / unit;
    }
  }
  return { low, high, axis: axes[widest]! };
};

const visitLeaf = <T>(
  items: readonly T[],
  start: number,
  end: number,
  accept: (item: T) => boolean,
) => {
  for (let i = start; i < end; i++) if (accept(items[i]!)) return true;
  return false;
};

export const indexRanges = <T, Q>(
  input: Iterable<T>,
  axes: readonly Axis<T>[],
  intersects: Intersects<Q>,
  coordinate?: (query: Q, axis: number) => number,
) => {
  const items = Array.from(input);
  type Query = (query: Q, accept: (item: T) => boolean) => boolean;
  const build = (start: number, end: number): Query => {
    if (end - start <= 8) return (_, accept) => visitLeaf(items, start, end, accept);
    const { low, high, axis } = span(items, start, end, axes);
    const mid = (start + end) >>> 1;
    selectMedian(items, start, end, mid, axis);
    const dimension = axes.indexOf(axis);
    const split = (axis[0](items[mid]!) + axis[1](items[mid]!)) / 2;
    const left = build(start, mid),
      right = build(mid, end);
    return (query, accept) =>
      intersects(query, low, high) &&
      (coordinate && coordinate(query, dimension) > split
        ? right(query, accept) || left(query, accept)
        : left(query, accept) || right(query, accept));
  };
  return build(0, items.length);
};

export const indexEyeBounds = <T extends EyeBounds>(items: readonly T[]): Visit<T> => {
  const visit = indexRanges<T, EyeBounds>(
    items,
    [
      [(b) => b.x0, (b) => b.x1, 1],
      [(b) => b.y0, (b) => b.y1, 1],
    ],
    (query, low, high) =>
      eyeBoundsOverlap({ x0: low[0]!, x1: high[0]!, y0: low[1]!, y1: high[1]! }, query),
  );
  return (query, accept) => visit(query, (item) => eyeBoundsOverlap(item, query) && accept(item));
};
