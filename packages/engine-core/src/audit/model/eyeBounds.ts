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
  while (end - start > 1) {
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

export const indexRanges = <T, Q>(
  input: readonly T[],
  axes: readonly Axis<T>[],
  intersects: Intersects<Q>,
) => {
  const items = input.slice();
  type Query = (query: Q, accept: (item: T) => boolean) => boolean;
  const build = (start: number, end: number): Query => {
    if (end - start <= 8)
      return (_, accept) => {
        for (let i = start; i < end; i++) if (accept(items[i]!)) return true;
        return false;
      };
    const { low, high, axis } = span(items, start, end, axes);
    const mid = (start + end) >>> 1;
    selectMedian(items, start, end, mid, axis);
    const left = build(start, mid),
      right = build(mid, end);
    return (query, accept) =>
      intersects(query, low, high) && (left(query, accept) || right(query, accept));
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
