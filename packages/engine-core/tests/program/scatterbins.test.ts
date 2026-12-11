import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createScatterPolicies } from '../../src/compiler/world/scatterPolicy';
import { parseWorldSource } from '../../src/project/world';
import { measureBinWork } from './worldbinwork';

const source = parseWorldSource(
  `ashfox 1
world sparse_street_trees {
  terrain { size = 2048u; chunk_size = 256u; chunk_quads = 16; }
  scatter lamps { asset = modern_streetlight; avoid = []; scale = (1, 1800); }
}`,
  'sparse_street_trees.ashfox',
);
const { size, chunkSize, chunkQuads, seaLevel } = source.terrain;
const cellSize = chunkSize / chunkQuads;
const gridSize = size / cellSize + 1;
const grid = { size, cellSize, gridSize };
const area = gridSize ** 2;
const edge = size / 2 - 3.5;
const rule = source.scatters[0]!;
const policyFor = createScatterPolicies({
  settlements: [],
  roads: [],
  caves: [],
  pois: [-edge, edge].map((at) => ({
    asset: 'urban_street_tree',
    position: [at, 10, at - 1],
    facingDeg: 0,
    scale: 1,
  })),
  landUse: { ...grid, cells: new Uint8Array(area) },
  heightfield: {
    ...grid,
    seaLevel,
    heights: new Float32Array(area).fill(10),
    normals: new Float32Array(area * 3),
    riverMask: new Float32Array(area),
    waterLevel: new Float32Array(area),
    cavePortalMask: new Uint8Array(area),
  },
});
const clearance = 'street crown clearance';
const local = policyFor({ ...rule, scaleRange: [1, 1] });
const wide = policyFor(rule);

// Warm the shared tree index before measuring either query.
assert.equal(local.exclusionAt(-edge, -edge - 1, rule.asset), clearance);
const localBins = measureBinWork(() => {
  assert.equal(local.exclusionAt(-edge, -edge - 1, rule.asset), clearance);
});
assert.equal(localBins, 1, 'a narrow query uses the nearby bin');

let centreChecks = 0;
const floor = Math.floor;
// The exact clearance predicate re-snaps each tree centre. Count only the two tree X coordinates.
const snap = mock.method(Math, 'floor', (value: number) => {
  if (value === edge || value === -edge) centreChecks += 1;
  return floor(value);
});
try {
  const checks: number[] = [];
  const bins = measureBinWork(() => {
    const probes = [
      [0, 0, clearance],
      [edge, edge, clearance],
      [edge, -edge, null],
    ] as const;
    for (const [x, z, expected] of probes) {
      centreChecks = 0;
      assert.equal(wide.exclusionAt(x, z, rule.asset), expected);
      checks.push(centreChecks);
    }
  });
  assert.equal(bins, 0, 'wide queries visit no bins, including when neither tree overlaps');
  assert.deepEqual(checks, [1, 2, 2], 'stop checking the centres at the first overlap');
} finally {
  snap.mock.restore();
}
