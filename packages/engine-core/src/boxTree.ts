import type { Vec3 } from './model';

export interface AxisBox {
  readonly min: Vec3;
  readonly max: Vec3;
}

export type BoxTree<Entry extends AxisBox> = AxisBox &
  (
    | { readonly entries: readonly Entry[] }
    | { readonly left: BoxTree<Entry>; readonly right: BoxTree<Entry> }
  );

interface BoxSearch<Entry extends AxisBox> {
  /** Must also accept every box that encloses an accepted box, so subtree bounds can prune. */
  readonly accepts: (box: AxisBox) => boolean;
  /** Receives each accepted entry; returning true ends the search. */
  readonly visit: (entry: Entry) => boolean;
  /** Observes every subtree and entry test. */
  readonly onSearchVisit: (() => void) | undefined;
}

const LEAF_SIZE = 8;
const AXES = [0, 1, 2] as const;

const summarize = (boxes: readonly AxisBox[]) => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const highestMin: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const lowestMax: [number, number, number] = [Infinity, Infinity, Infinity];
  for (const box of boxes) {
    for (const axis of AXES) {
      min[axis] = Math.min(min[axis], box.min[axis]);
      max[axis] = Math.max(max[axis], box.max[axis]);
      highestMin[axis] = Math.max(highestMin[axis], box.min[axis]);
      lowestMax[axis] = Math.min(lowestMax[axis], box.max[axis]);
    }
  }
  return { min, max, highestMin, lowestMax };
};

/** Splits on the box side with the widest spread, so boxes that share an axis
 * span or a corner still separate on whichever side tells them apart. */
export const buildBoxTree = <Entry extends AxisBox>(boxes: readonly Entry[]): BoxTree<Entry> => {
  const { min, max, highestMin, lowestMax } = summarize(boxes);
  if (boxes.length <= LEAF_SIZE) return { min, max, entries: boxes };
  let split: { side: 'min' | 'max'; axis: (typeof AXES)[number] } = {
    side: 'min',
    axis: 0,
  };
  let widest = 0;
  for (const axis of AXES) {
    const spreads = {
      min: highestMin[axis] - min[axis],
      max: max[axis] - lowestMax[axis],
    };
    for (const side of ['min', 'max'] as const) {
      if (!(spreads[side] > widest)) continue;
      widest = spreads[side];
      split = { side, axis };
    }
  }
  const { side, axis } = split;
  const sorted = [...boxes].sort((left, right) => left[side][axis] - right[side][axis]);
  const middle = Math.floor(sorted.length / 2);
  return {
    min,
    max,
    left: buildBoxTree(sorted.slice(0, middle)),
    right: buildBoxTree(sorted.slice(middle)),
  };
};

/** Returns true when `visit` ended the search early. */
export const searchBoxTree = <Entry extends AxisBox>(
  tree: BoxTree<Entry>,
  search: BoxSearch<Entry>,
): boolean => {
  search.onSearchVisit?.();
  if (!search.accepts(tree)) return false;
  if ('left' in tree) return searchBoxTree(tree.left, search) || searchBoxTree(tree.right, search);
  return tree.entries.some((entry) => {
    search.onSearchVisit?.();
    return search.accepts(entry) && search.visit(entry);
  });
};
