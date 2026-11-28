import assert from 'node:assert/strict';
import { align4 } from '@ashfox/internal-contracts';

const cases: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 4],
  [2, 4],
  [3, 4],
  [4, 4],
  [5, 8],
  [8, 8],
  [13, 16],
  [1023, 1024],
  [1024, 1024],
];

for (const [input, expected] of cases) {
  assert.equal(align4(input), expected);
}
