/** Closed projected bounds keep edge hits for the exact surface or UV test. */
export interface EyeBounds {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

type Visit<T> = (bounds: EyeBounds, accept: (item: T) => boolean) => boolean;

export const eyeBoundsOverlap = (a: EyeBounds, b: EyeBounds) =>
  a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

/** Split the widest axis at the median. Callers can stop at the first exact hit. */
export const indexEyeBounds = <T extends EyeBounds>(items: T[]): Visit<T> => {
  if (items.length <= 8)
    return (query, accept) => items.some((item) => eyeBoundsOverlap(item, query) && accept(item));
  const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const item of items) {
    bounds.x0 = Math.min(bounds.x0, item.x0);
    bounds.y0 = Math.min(bounds.y0, item.y0);
    bounds.x1 = Math.max(bounds.x1, item.x1);
    bounds.y1 = Math.max(bounds.y1, item.y1);
  }
  const center =
    bounds.x1 - bounds.x0 >= bounds.y1 - bounds.y0
      ? (b: EyeBounds) => b.x0 + b.x1
      : (b: EyeBounds) => b.y0 + b.y1;
  items.sort((a, b) => center(a) - center(b));
  const mid = items.length >> 1;
  const left = indexEyeBounds(items.slice(0, mid));
  const right = indexEyeBounds(items.slice(mid));
  return (query, accept) =>
    eyeBoundsOverlap(bounds, query) && (left(query, accept) || right(query, accept));
};
