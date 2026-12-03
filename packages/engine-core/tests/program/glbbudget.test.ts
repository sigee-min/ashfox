import assert from 'node:assert/strict';
import { VFX_SHOWCASE_PRESETS } from '../../src/vfx/presets';
import { compileVfxRecipe, emitVfxGlb, evaluateGlbPerformance } from '../../src/index';
import { BuildFailure } from '../../../asset-build/src/bundle/contract';
import { evaluateGlbBudget } from '../../../asset-build/src/bundle/delivery/contract';

// A GLB over the prop budget (many draw calls) and one inside it.
const heavy = emitVfxGlb(compileVfxRecipe(VFX_SHOWCASE_PRESETS.flame_cleave));
assert.equal(evaluateGlbPerformance(heavy, 'prop').passed, false, 'fixture must exceed budget');
const heavyFiles = [{ path: 'heavy.glb', bytes: heavy }];

// 1. Default (no encoding) and portable output report a warning instead of passing silently.
for (const encoding of [undefined, 'portable'] as const) {
  const result = evaluateGlbBudget(
    { name: 'heavy', format: 'glb', ...(encoding ? { encoding } : {}) },
    'prop',
    heavyFiles,
    'assets/heavy.ashfox',
  );
  assert.ok(result.metrics, 'metrics are measured for every encoding');
  assert.equal(result.warnings.length, 1);
  const [warning] = result.warnings;
  assert.equal(warning!.severity, 'warning');
  assert.equal(warning!.code, 'quality.performance');
  assert.equal(warning!.file, 'assets/heavy.ashfox');
  assert.match(warning!.message, /GLB "heavy" exceeded prop performance budget/);
  assert.ok(warning!.hint && warning!.hint.length > 0, 'warning carries the suggested fixes');
}

// 2. An optimized target still fails the build: it opted into budget-checked output.
assert.throws(
  () =>
    evaluateGlbBudget({ name: 'heavy', format: 'glb', encoding: 'optimized' }, 'prop', heavyFiles),
  (error: unknown) => error instanceof BuildFailure && error.code === 'quality.gate',
);

// 3. Output inside budget, non-GLB formats and unbudgeted products report nothing.
const light = evaluateGlbPerformance(heavy, 'compound');
assert.equal(light.passed, true);
assert.deepEqual(
  evaluateGlbBudget({ name: 'heavy', format: 'glb' }, 'compound', heavyFiles).warnings,
  [],
);
assert.deepEqual(evaluateGlbBudget({ name: 'heavy', format: 'gltf' }, 'prop', heavyFiles), {
  warnings: [],
});
assert.deepEqual(evaluateGlbBudget({ name: 'heavy', format: 'glb' }, undefined, heavyFiles), {
  warnings: [],
});

console.log('glb budget gate tests ok');
