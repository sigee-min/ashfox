import assert from 'node:assert/strict';

// Median splits stop at eight entries, including the uneven halves of odd-sized nodes.
const partitionBudget = (count: number): { arrays: number; slots: number } => {
  if (count <= 8) return { arrays: 0, slots: 0 };
  const middle = Math.floor(count / 2);
  const left = partitionBudget(middle);
  const right = partitionBudget(count - middle);
  return { arrays: 2 + left.arrays + right.arrays, slots: count + left.slots + right.slots };
};

/** Counts actual box-array slices, excluding unrelated numeric, text and face arrays. */
export const assertBoxPartitions = <T>(count: number, trees: number, run: () => T): T => {
  const slice = Array.prototype.slice;
  let arrays = 0;
  let slots = 0;
  Array.prototype.slice = function (this: readonly unknown[], start?: number, end?: number) {
    const result = slice.call(this, start, end);
    const first = this[0];
    if (typeof first === 'object' && first !== null && 'min' in first && 'max' in first) {
      arrays += 1;
      slots += result.length;
    }
    return result;
  };
  let result: T;
  try {
    result = run();
  } finally {
    Array.prototype.slice = slice;
  }
  const budget = partitionBudget(count);
  assert.equal(arrays, trees * budget.arrays, `${count} boxes: partition array allocations`);
  assert.equal(slots, trees * budget.slots, `${count} boxes: partition reference copies`);
  return result;
};
