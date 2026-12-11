import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';

const fixture = (chunkQuads: number): WorldProduct => {
  const source = parseWorldSource(
    `ashfox 1
world height_integrity {
  terrain { size = 64u; chunk_size = 32u; chunk_quads = ${chunkQuads}; seed = 42; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 40; elevation = 24; climate = temperate; }
}`,
    'height_integrity.ashfox',
  );
  return compileWithStdLook(source);
};

const assertIntegrity = (
  product: WorldProduct,
  heights: Float32Array,
  nonFinite: number,
  spikes: number,
  context: string,
): void => {
  const report = evaluateWorldAudit({
    ...product,
    heightfield: { ...product.heightfield, heights },
  });
  const gate = report.hardGates.find((g) => g.id === 'height_integrity')!;
  const passed = nonFinite === 0 && spikes === 0;
  assert.equal(report.metrics.nonFiniteHeights, nonFinite, context);
  assert.equal(report.metrics.spikeCount, spikes, context);
  assert.equal(gate.passed, passed, context);
  assert.deepEqual(gate.targets, passed ? [] : ['heightfield'], context);
  if (!passed) assert.equal(report.passed, false, context);
};

const perimeterProbes = (n: number): readonly number[] => {
  const last = n - 1;
  const middle = last / 2;
  return [0, middle, last, middle * n, middle * n + last, last * n, last * n + middle, n * n - 1];
};

const testInvalidSamples = (product: WorldProduct): void => {
  const { gridSize: n } = product.heightfield;
  const probes = [...perimeterProbes(n), ((n - 1) / 2) * (n + 1)];
  const heights = new Float32Array(n * n).fill(10);
  for (const index of probes) {
    for (const invalid of [NaN, Infinity, -Infinity]) {
      heights[index] = invalid;
      assertIntegrity(product, heights, 1, 0, `grid ${n}, sample ${index}: ${invalid}`);
      heights[index] = 10;
    }
  }
  heights.fill(NaN);
  assertIntegrity(product, heights, n * n, 0, 'every grid sample is non-finite');
  heights[0] = 100;
  assertIntegrity(product, heights, n * n - 1, 0, 'no finite neighbors to measure a spike');
};

const testFiniteBoundaries = (product: WorldProduct): void => {
  const { gridSize: n } = product.heightfield;
  const heights = Float32Array.from(
    { length: n * n },
    (_, i) => 10 + 8 * (i % n) + 2 * Math.floor(i / n),
  );
  // A smooth ramp remains spike-free even where adjacent rows in storage differ sharply.
  assertIntegrity(product, heights, 0, 0, 'smooth ramp without row-wrap neighbors');
  heights.fill(10);
  for (const index of perimeterProbes(n)) {
    heights[index] = 55;
    assertIntegrity(product, heights, 0, 0, `threshold at perimeter ${index}`);
    heights[index] = 56;
    assertIntegrity(product, heights, 0, 1, `one-sided spike at perimeter ${index}`);
    heights[index] = 10;
  }
};

const testFiniteNeighborRule = (product: WorldProduct): void => {
  const { gridSize: n } = product.heightfield;
  const center = ((n - 1) / 2) * (n + 1);
  const heights = new Float32Array(n * n).fill(10);
  heights[center] = 56;
  assertIntegrity(product, heights, 0, 1, 'four finite neighbors');
  for (const neighbor of [center - 1, center + 1, center - n, center + n]) {
    for (const invalid of [NaN, Infinity, -Infinity]) {
      heights[neighbor] = invalid;
      assertIntegrity(product, heights, 1, 1, `ignore ${invalid} neighbor ${neighbor}`);
      heights[neighbor] = 10;
    }
  }
  heights[center - 1] = NaN;
  heights[center + 1] = Infinity;
  heights[center - n] = -Infinity;
  heights[center] = 55;
  assertIntegrity(product, heights, 3, 0, 'threshold with one finite neighbor');
  heights[center] = 56;
  assertIntegrity(product, heights, 3, 1, 'spike with one finite neighbor');
  heights[center + n] = NaN;
  assertIntegrity(product, heights, 4, 0, 'interior cell with no finite neighbors');

  const middle = (n - 1) / 2;
  const edgeNeighbors = [
    [middle, middle + n],
    [middle * n, middle * n + 1],
    [middle * n + n - 1, middle * n + n - 2],
    [(n - 1) * n + middle, (n - 2) * n + middle],
  ] as const;
  for (const [edge, interior] of edgeNeighbors) {
    heights.fill(10);
    heights[edge] = NaN;
    heights[interior] = 56;
    assertIntegrity(product, heights, 1, 1, `interior spike beside invalid perimeter ${edge}`);
  }
  heights.fill(10);
  heights[0] = 56;
  heights[1] = NaN;
  assertIntegrity(product, heights, 1, 1, 'corner spike with one finite neighbor');
};

for (const chunkQuads of [16, 32]) {
  const product = fixture(chunkQuads);
  assert.equal(product.heightfield.chunksPerAxis, 2);
  assert.equal(product.heightfield.gridSize, chunkQuads * 2 + 1);
  assertIntegrity(product, product.heightfield.heights, 0, 0, 'compiled finite terrain');
  testInvalidSamples(product);
  testFiniteBoundaries(product);
  testFiniteNeighborRule(product);
}
