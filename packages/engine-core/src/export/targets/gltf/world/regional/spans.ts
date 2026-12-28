import {
  solidColumns,
  cellIndices,
  type BrickField,
} from '../../../../../compiler/structure/bricks';
/**
 * What stands over the ground of a column: spans from bottom to top that do not overlap, with free
 * air between them. A parent mesh does not draw what stands, but its light is sampled around it.
 *
 * A span says which share of the blocks of its column is filled over its height, of 255. A finest
 * column is one block, filled or not; a parent column takes the mean of its four children, so the
 * share stays that of the finest blocks over any number of levels.
 */

export interface Span {
  /** Ticks in a column, cell layers in a grid. */
  readonly low: number;
  readonly high: number;
  readonly share: number;
}

export type Stack = readonly Span[];

export const NO_SPANS: Stack = [];
export const FULL = 255;
/** The share from which a span stands: two of four blocks. */
const STANDING = 128;

const push = (stack: Span[], span: Span): void => {
  const last = stack[stack.length - 1];
  if (last && last.high === span.low && last.share === span.share) {
    stack[stack.length - 1] = { ...last, high: span.high };
  } else stack.push(span);
};

/** One stack out of several: at each height the share is the sum of theirs over `parts`. */
export const combine = (stacks: readonly Stack[], parts: number): Stack => {
  const cuts = [...new Set(stacks.flatMap((s) => s.flatMap(({ low, high }) => [low, high])))];
  cuts.sort((a, b) => a - b);
  const out: Span[] = [];
  for (let at = 1; at < cuts.length; at += 1) {
    const [low, high] = [cuts[at - 1]!, cuts[at]!];
    let sum = 0;
    for (const stack of stacks) {
      sum += stack.find((span) => span.low <= low && span.high >= high)?.share ?? 0;
    }
    if (sum > 0) push(out, { low, high, share: Math.min(FULL, Math.round(sum / parts)) });
  }
  return out;
};

export const standing = (stack: Stack): Stack => stack.filter(({ share }) => share >= STANDING);

interface Grid {
  readonly size: readonly [number, number, number];
  /** Layers below it are under the ground. */
  readonly ground: number;
  readonly voxels: BrickField;
}

/** By layer and line along one axis, the first and the last filled cell. */
const reachOf = ({ size: [width, height, depth], voxels }: Grid) => {
  const rows = Array.from({ length: height * depth }, () => [width, -1] as [number, number]);
  const lanes = Array.from({ length: height * width }, () => [depth, -1] as [number, number]);
  for (const index of cellIndices(voxels, 1)) {
    const [x, z] = [index % width, Math.floor(index / width) % depth];
    const y = Math.floor(index / (width * depth));
    for (const [range, at] of [
      [rows[y * depth + z]!, x],
      [lanes[y * width + x]!, z],
    ] as const) {
      range[0] = Math.min(range[0], at);
      range[1] = Math.max(range[1], at);
    }
  }
  const between = ([first, last]: [number, number], at: number) => first < at && at < last;
  return (x: number, y: number, z: number) =>
    between(rows[y * depth + z]!, x) && between(lanes[y * width + x]!, z);
};

/**
 * The spans of each grid column, by `sz * sizeX + sx`, in cell layers. Air with something over it
 * and on all four sides is inside and counts as filled; air under a crown, an eave or a deck does
 * not.
 */
export const gridStacks = (
  grid: Grid,
  original?: readonly Stack[],
  changes?: ReadonlyMap<number, number>,
): Stack[] => {
  const [width, , depth] = grid.size;
  const columns = solidColumns(grid.voxels);
  // Enclosure can change anywhere along a patched row or lane, never beyond it.
  const rows = new Set<number>(),
    lanes = new Set<number>();
  if (changes)
    for (const at of changes.keys()) {
      rows.add(Math.floor(at / width) % depth);
      lanes.add(at % width);
    }
  const inside = reachOf(grid);
  return Array.from({ length: width * depth }, (_, column) => {
    const [x, z] = [column % width, Math.floor(column / width)];
    if (original && !rows.has(z) && !lanes.has(x)) return original[column]!;
    const found: Span[] = [];
    const runs = columns.get(column) ?? [];
    for (let k = runs.length - 1; k >= 0; k--) {
      const run = runs[k]!;
      if (run.high <= grid.ground) break;
      const floor = Math.max(grid.ground, runs[k - 1]?.high ?? 0);
      let low = Math.max(run.low, grid.ground);
      while (low > floor && inside(x, low - 1, z)) low--;
      const last = found[found.length - 1];
      if (last && last.low === run.high) found[found.length - 1] = { ...last, low };
      else found.push({ low, high: run.high, share: FULL });
    }
    return found.reverse();
  });
};
