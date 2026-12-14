import { lookSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import { createLookDesignReader } from '../../src/compiler/look/design';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { WorldInputError } from '../../src/project/world';
import { STD_LOOK_LIBRARY } from '../support/look';

const readLook = createLookDesignReader();
const file = virtualLibraryLogicalPath(lookSpec);
const source = STD_LOOK_LIBRARY.get(lookSpec)!;

const coverage = (literal: string): number => {
  const moduleSource = source.replace('cloud_coverage = 0.32;', `cloud_coverage = ${literal};`);
  assert.notEqual(moduleSource, source);
  return readLook(moduleSource, file, 'SunlitVoxel', (expected, actual) =>
    assert.fail(`Expected ${expected}, got ${actual}`),
  ).num('cloud_coverage');
};

const zeros = '0'.repeat(308);
assert.equal(coverage(`0.1${zeros}`), coverage('0.1'));
assert.equal(coverage(`0.9${zeros}`), 0.9);
assert.equal(coverage(`0.9${zeros}1`), 0.9);
assert.equal(coverage(`10.${zeros}00%`), 0.1);
assert.equal(coverage(`1.${zeros}0`), 1);
assert.equal(coverage(`0.${'0'.repeat(323)}5`), Number.MIN_VALUE);
assert.equal(coverage(`0.${'0'.repeat(323)}2`), 0);

// Exact halfway cases at 0.5 round to the even significand on either side.
assert.equal(coverage('0.500000000000000055511151231257827021181583404541015625'), 0.5);
assert.equal(
  coverage('0.500000000000000166533453693773481063544750213623046875'),
  0.5000000000000002,
);

const rejectCoverage = (literal: string, expected: string, actual: string): void => {
  assert.throws(
    () => coverage(literal),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.file, file);
      assert.equal(error.detail.expected, `SunlitVoxel.cloud_coverage ${expected}`);
      assert.equal(error.detail.actual, actual);
      return true;
    },
  );
};

rejectCoverage(`-0.1${zeros}`, 'in [0, 1]', '-0.1');
rejectCoverage(`1.1${zeros}`, 'in [0, 1]', '1.1');
rejectCoverage(String((1n << 1024n) - (1n << 971n)), 'in [0, 1]', String(Number.MAX_VALUE));
rejectCoverage(String((1n << 1024n) - (1n << 970n)), 'finite number', 'Infinity');
rejectCoverage(`1${zeros}0`, 'finite number', 'Infinity');
