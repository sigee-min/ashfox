import assert from 'node:assert/strict';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import {
  buildStructureGlbBytes,
  evaluateGlbPerformance,
  modelPerformanceKind,
} from '../../src/index';
import { BuildFailure } from '../../../asset-build/src/bundle/contract';
import { evaluateGlbBudget } from '../../../asset-build/src/bundle/delivery/contract';

// The same GLB exceeds the prop budget but fits the structure budget.
const [hall] = sliceShowcaseWorkspaceCached({
  structures: ['kiln_hall'],
}).products;
assert.ok(hall && hall.kind === 'structure');
const heavy = buildStructureGlbBytes(hall.structure);
for (const [profile, expected] of [
  ['creature', 'creature'],
  ['prop', 'prop'],
  ['block', 'prop'],
  [undefined, 'prop'],
] as const) {
  assert.equal(modelPerformanceKind(profile), expected);
}
assert.equal(evaluateGlbPerformance(heavy, 'prop').passed, false, 'fixture must exceed budget');
const heavyFiles = [{ path: 'heavy.glb', bytes: heavy }];

// 1. Every GLB target enforces the strict performance budget and fails the build when over budget.
assert.throws(
  () =>
    evaluateGlbBudget(
      { name: 'heavy', format: 'glb' },
      modelPerformanceKind('block'),
      heavyFiles,
      'assets/heavy.ashfox',
    ),
  (error: unknown) =>
    error instanceof BuildFailure &&
    error.code === 'quality.gate' &&
    /GLB "heavy" exceeded prop performance budget/.test(error.message),
);

// 2. Output inside budget, non-GLB formats and unbudgeted products report nothing.
const light = evaluateGlbPerformance(heavy, 'structure');
assert.equal(light.passed, true);
assert.deepEqual(
  evaluateGlbBudget({ name: 'heavy', format: 'glb' }, 'structure', heavyFiles).warnings,
  [],
);
assert.deepEqual(evaluateGlbBudget({ name: 'heavy', format: 'java_block' }, 'prop', heavyFiles), {
  warnings: [],
});
assert.deepEqual(evaluateGlbBudget({ name: 'heavy', format: 'glb' }, undefined, heavyFiles), {
  warnings: [],
});

console.log('glb budget gate tests ok');
