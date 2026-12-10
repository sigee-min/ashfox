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
const SIDES = ['min', 'max'] as const;
const FILL_TIE_EPSILON = 1e-9;

type Axis = (typeof AXES)[number];
type Side = (typeof SIDES)[number];

interface BoxSummary {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
  readonly highestMin: [number, number, number];
  readonly lowestMax: [number, number, number];
  readonly sumExtent: [number, number, number];
}

interface SplitCandidate<Entry extends AxisBox> {
  readonly ordering: readonly Entry[];
  readonly crossOverlap: number;
  readonly fill: number;
  readonly spreadRatio: number;
}

const summarize = (boxes: readonly AxisBox[]): BoxSummary => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const highestMin: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const lowestMax: [number, number, number] = [Infinity, Infinity, Infinity];
  const sumExtent: [number, number, number] = [0, 0, 0];
  for (const box of boxes) {
    for (const axis of AXES) {
      min[axis] = Math.min(min[axis], box.min[axis]);
      max[axis] = Math.max(max[axis], box.max[axis]);
      highestMin[axis] = Math.max(highestMin[axis], box.min[axis]);
      lowestMax[axis] = Math.min(lowestMax[axis], box.max[axis]);
      sumExtent[axis] += box.max[axis] - box.min[axis];
    }
  }
  return { min, max, highestMin, lowestMax, sumExtent };
};

const axisBounds = (
  boxes: readonly AxisBox[],
  start: number,
  end: number,
  axis: Axis,
): readonly [number, number] => {
  let min = Infinity;
  let max = -Infinity;
  for (let index = start; index < end; index += 1) {
    const box = boxes[index]!;
    min = Math.min(min, box.min[axis]);
    max = Math.max(max, box.max[axis]);
  }
  return [min, max];
};

const countOverlaps = (
  boxes: readonly AxisBox[],
  start: number,
  end: number,
  axis: Axis,
  min: number,
  max: number,
): number => {
  let count = 0;
  for (let index = start; index < end; index += 1) {
    const box = boxes[index]!;
    if (box.max[axis] >= min && box.min[axis] <= max) count += 1;
  }
  return count;
};

const evaluateSplit = <Entry extends AxisBox>(
  boxes: readonly Entry[],
  axis: Axis,
  side: Side,
  fill: number,
  spreadRatio: number,
): SplitCandidate<Entry> => {
  const sorted = [...boxes].sort((left, right) => left[side][axis] - right[side][axis]);
  const middle = Math.floor(sorted.length / 2);
  const [leftMin, leftMax] = axisBounds(sorted, 0, middle, axis);
  const [rightMin, rightMax] = axisBounds(sorted, middle, sorted.length, axis);
  const crossOverlap =
    countOverlaps(sorted, 0, middle, axis, rightMin, rightMax) +
    countOverlaps(sorted, middle, sorted.length, axis, leftMin, leftMax);
  return { ordering: sorted, crossOverlap, fill, spreadRatio };
};

const isBetterSplit = <Entry extends AxisBox>(
  candidate: SplitCandidate<Entry>,
  best: SplitCandidate<Entry> | null,
): boolean => {
  if (best === null) return true;
  if (candidate.crossOverlap !== best.crossOverlap)
    return candidate.crossOverlap < best.crossOverlap;
  if (Math.abs(candidate.fill - best.fill) > FILL_TIE_EPSILON) return candidate.fill < best.fill;
  return candidate.spreadRatio > best.spreadRatio;
};

const bestAxisSplit = <Entry extends AxisBox>(
  boxes: readonly Entry[],
  summary: BoxSummary,
  axis: Axis,
): SplitCandidate<Entry> | null => {
  const span = summary.max[axis] - summary.min[axis];
  if (!(span > 0)) return null;
  const fill = summary.sumExtent[axis] / (boxes.length * span);
  let best: SplitCandidate<Entry> | null = null;
  for (const side of SIDES) {
    const spread =
      side === 'min'
        ? summary.highestMin[axis] - summary.min[axis]
        : summary.max[axis] - summary.lowestMax[axis];
    if (!(spread > 0)) continue;
    const candidate = evaluateSplit(boxes, axis, side, fill, spread / span);
    if (isBetterSplit(candidate, best)) best = candidate;
    if (candidate.crossOverlap === 0) break;
  }
  return best;
};

const chooseSplit = <Entry extends AxisBox>(
  boxes: readonly Entry[],
  summary: BoxSummary,
): { readonly left: readonly Entry[]; readonly right: readonly Entry[] } => {
  let best: SplitCandidate<Entry> | null = null;
  for (const axis of AXES) {
    const candidate = bestAxisSplit(boxes, summary, axis);
    if (candidate !== null && isBetterSplit(candidate, best)) best = candidate;
  }
  const ordering = best?.ordering ?? boxes;
  const middle = Math.floor(ordering.length / 2);
  return { left: ordering.slice(0, middle), right: ordering.slice(middle) };
};

/** Splits on the box side that minimizes cross-child overlap, breaking ties by
 * scale-invariant axis fill and normalized endpoint spread. */
export const buildBoxTree = <Entry extends AxisBox>(boxes: readonly Entry[]): BoxTree<Entry> => {
  const summary = summarize(boxes);
  const { min, max } = summary;
  if (boxes.length <= LEAF_SIZE) return { min, max, entries: boxes };
  const { left, right } = chooseSplit(boxes, summary);
  return {
    min,
    max,
    left: buildBoxTree(left),
    right: buildBoxTree(right),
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
