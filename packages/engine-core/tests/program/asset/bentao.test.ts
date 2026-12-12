import assert from 'node:assert/strict';
import { computeBentAoForChart } from '../../../src/compiler/program/asset/texture/ao';
import type { SceneObb } from '../../../src/compiler/program/asset/texture/contract';
import type {
  TextureRegion,
  TextureSceneContext,
} from '../../../src/compiler/program/asset/texture/raster';

const chartKey = 'panel';
const zero = [0, 0, 0] as const;
const owner: SceneObb = {
  id: 'owner',
  chartKey,
  origin: zero,
  size: [50, 20, 2],
  pivot: zero,
  position: zero,
  rotation: zero,
  ownerOrigin: zero,
  ancestors: [],
  center: [25, 10, 0],
  half: [25, 10, 1],
  ax: [1, 0, 0],
  ay: [0, 1, 0],
  az: [0, 0, 1],
  aabbMin: [0, 0, -1],
  aabbMax: [50, 20, 1],
};

const distant: SceneObb = {
  ...owner,
  id: 'distant',
  chartKey: null,
  center: [525, 10, 0],
  aabbMin: [500, 0, -1],
  aabbMax: [550, 20, 1],
};

const makeScene = (count: number): TextureSceneContext => {
  const neighbors = Array.from({ length: count }, (_, i) => ({
    ...owner,
    id: `neighbor-${i}`,
    chartKey: null,
  }));
  return {
    obbs: [owner, distant, ...neighbors],
    byChart: new Map([[chartKey, [owner]]]),
    boundsMin: owner.aabbMin,
    boundsMax: distant.aabbMax,
    worldPointFor: () => zero,
  };
};

const region = (x: number): TextureRegion => ({
  x,
  y: 0,
  width: 50,
  height: 20,
  pointAt: () => zero,
});

const regions = [region(0), region(50)];
// 2,000 texels * (6 setup units + 1,994 nearby OBB visits) = 4,000,000.
const boundary = makeScene(1_994);
const atBudget = computeBentAoForChart(chartKey, 101, 20, regions, boundary);
assert.ok(atBudget);
assert.equal(atBudget[0], 1);
assert.equal(atBudget[99], 1);
assert.equal(atBudget[100], 0);

const oneMoreTexel = { ...region(100), width: 1, height: 1 };
assert.equal(
  computeBentAoForChart(chartKey, 101, 20, [...regions, oneMoreTexel], boundary),
  undefined,
);

const oneMoreNeighbor = makeScene(1_995);
assert.ok(computeBentAoForChart(chartKey, 50, 20, [region(0)], oneMoreNeighbor));
assert.equal(computeBentAoForChart(chartKey, 101, 20, regions, oneMoreNeighbor), undefined);

// Rejection must happen before constructing a Float32Array of the requested dimensions.
assert.equal(
  computeBentAoForChart(chartKey, Number.MAX_SAFE_INTEGER, 20, regions, oneMoreNeighbor),
  undefined,
);

const bentAoAcrossGap = (gap: number) => {
  const panel: SceneObb = { ...owner, origin: [0, 0, -1] };
  const left = panel.aabbMax[0] + gap;
  const neighbor: SceneObb = {
    ...panel,
    id: 'parallel',
    chartKey: null,
    origin: [left, 0, -1],
    center: [left + 25, 10, 0],
    aabbMin: [left, 0, -1],
    aabbMax: [left + 50, 20, 1],
  };
  const face: TextureRegion = {
    ...region(0),
    direction: 'east',
    boxSize: panel.size,
    width: 2,
  };
  return computeBentAoForChart(chartKey, 2, 20, [face], {
    ...makeScene(0),
    obbs: [panel, neighbor],
    byChart: new Map([[chartKey, [panel]]]),
    boundsMax: neighbor.aabbMax,
  });
};

// The probe advances 0.2 toward the parallel face before measuring the 1.6 radius.
const aligned = bentAoAcrossGap(1.7);
assert.ok(aligned);
assert.ok(aligned.every((value) => value === 0.0625));
assert.equal(bentAoAcrossGap(1.81), undefined);
