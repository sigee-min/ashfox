type Point = readonly [number, number, number];
interface Entry<T> {
  readonly pos: Point;
  readonly value: T;
  readonly order: number;
}
interface Node<T> {
  readonly entry: Entry<T>;
  readonly axis: number;
  readonly left: Node<T> | undefined;
  readonly right: Node<T> | undefined;
}

// Split the widest extent so even a vertical shaft has useful pruning planes.
const build = <T>(entries: Entry<T>[]): Node<T> | undefined => {
  if (!entries.length) return undefined;
  let axis = 0;
  let widest = -1;
  for (let i = 0; i < 3; i++) {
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

const nearestPoint = <T>(root: Node<T> | undefined, target: Point) => {
  let best: Entry<T> | undefined;
  let distance = Infinity;
  let first = Infinity;
  let competitor = Infinity;
  const visit = (node: Node<T> | undefined): void => {
    if (!node) return;
    const { axis, entry, left, right } = node;
    const p = entry.pos;
    const d = Math.hypot(p[0] - target[0], p[1] - target[1], p[2] - target[2]);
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

export const indexNearestPoint = <T>(
  points: readonly { readonly pos: Point; readonly value: T }[],
) => {
  const root = build(points.map((point, order) => ({ ...point, order })));
  return (target: Point) => nearestPoint(root, target);
};
