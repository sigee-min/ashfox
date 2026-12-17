type Point2 = readonly [number, number];
type Point3 = readonly [number, number, number];
type Point = Point2 | Point3;
interface Entry<T, P extends Point> {
  readonly pos: P;
  readonly value: T;
  readonly order: number;
}
interface Node<T, P extends Point> {
  readonly entry: Entry<T, P>;
  readonly axis: number;
  readonly left: Node<T, P> | undefined;
  readonly right: Node<T, P> | undefined;
}

// Split the widest extent so even a vertical shaft has useful pruning planes.
const build = <T, P extends Point>(entries: Entry<T, P>[]): Node<T, P> | undefined => {
  if (!entries.length) return undefined;
  let axis = 0;
  let widest = -1;
  for (let i = 0; i < entries[0]!.pos.length; i++) {
    let min = Infinity;
    let max = -Infinity;
    for (const { pos } of entries) {
      min = Math.min(min, pos[i]!);
      max = Math.max(max, pos[i]!);
    }
    if (max - min > widest) {
      widest = max - min;
      axis = i;
    }
  }
  entries.sort((a, b) => a.pos[axis]! - b.pos[axis]!);
  const mid = Math.floor(entries.length / 2);
  return {
    entry: entries[mid]!,
    axis,
    left: build(entries.slice(0, mid)),
    right: build(entries.slice(mid + 1)),
  };
};

const closer = (d: number, distance: number, order: number, first: number): boolean =>
  d < distance || (d === distance && order < first);

const nearestPoint = <T, P extends Point>(
  root: Node<T, P> | undefined,
  target: P,
  distanceOf: (a: P, b: P) => number,
) => {
  let best: Entry<T, P> | undefined;
  let distance = Infinity;
  let first = Infinity;
  let competitor = Infinity;
  const visit = (node: Node<T, P> | undefined): void => {
    if (!node) return;
    const { axis, entry, left, right } = node;
    const p = entry.pos;
    const d = distanceOf(p, target);
    if (closer(d, distance, entry.order, first)) {
      competitor = Math.min(competitor, distance);
      distance = d;
      first = entry.order;
      best = entry;
    } else competitor = Math.min(competitor, d);
    const delta = target[axis]! - p[axis]!;
    visit(delta < 0 ? left : right);
    const far = delta < 0 ? right : left;
    if (!far) return;
    if (Math.abs(delta) <= distance) visit(far);
    else competitor = Math.min(competitor, Math.abs(delta));
  };
  visit(root);
  return best && { value: best.value, distance, gap: competitor - distance };
};

type Sample<T, P extends Point> = { readonly pos: P; readonly value: T };

const indexPoints = <T, P extends Point>(
  points: readonly Sample<T, P>[],
  distanceOf: (a: P, b: P) => number,
) => {
  const root = build(points.map((point, order) => ({ ...point, order })));
  return (target: P) => nearestPoint(root, target, distanceOf);
};

export const indexNearestPoint = <T>(points: readonly Sample<T, Point3>[]) =>
  indexPoints(points, (p, target) =>
    Math.hypot(p[0] - target[0], p[1] - target[1], p[2] - target[2]),
  );

// Keep the two-argument rounding used by planar distance tests, including exact ties.
export const indexNearestPoint2d = <T>(points: readonly Sample<T, Point2>[]) =>
  indexPoints(points, (p, target) => Math.hypot(p[0] - target[0], p[1] - target[1]));
