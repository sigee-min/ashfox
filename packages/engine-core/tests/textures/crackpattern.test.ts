import assert from 'node:assert/strict';
import { evaluatePattern, preparePattern } from '../../src/compiler/sprite/materialField';
import { surfaceKernels } from '../../src/textures/surface/surfaceField';

const pattern = preparePattern(
  { kind: 'crack', count: 16, seed: 7, crack_material: 'seam' },
  64,
  64,
  true,
);
const field = surfaceKernels.cracks(
  { scale: 4, phase: 0, pattern: 'vertical', octaves: 3, joint_depth: 0.5 },
  7,
  4 / 64,
);
let count = 0;
for (let y = 0; y < 64; y++)
  for (let x = 0; x < 64; x++) {
    const at = (u: number) => evaluatePattern(pattern, u, y, 'stone', x, y, 64, 64);
    const sample = at(x);
    assert.deepEqual(sample, at(x + 64));
    assert.equal(sample.active, field((x + 0.5) / 64, (y + 0.5) / 64) < 0.5);
    assert.equal(sample.material, sample.active ? 'seam' : 'stone');
    if (sample.active) count++;
  }
assert.ok(count > 0 && count < 4096);
