import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src';
import { span } from './chartfixture';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';
import { createTextureReporter } from '../../../src/compiler/program/asset/texture/report';
import { createTextureExpressionContext } from '../../../src/compiler/program/asset/texture/expressions';
import {
  applyAoPattern,
  computeBentAoForChart,
} from '../../../src/compiler/program/asset/texture/ao';
import type { SceneObb } from '../../../src/compiler/program/asset/texture/contract';
import {
  createPaintGridFactory,
  type TextureRegion,
  type TextureSceneContext,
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

const makeScene = (
  count: number,
  target: SceneObb = owner,
  neighbor: SceneObb = owner,
): TextureSceneContext => {
  const neighbors = Array.from({ length: count }, (_, i) => ({
    ...neighbor,
    id: `neighbor-${i}`,
    chartKey: null,
  }));
  return {
    obbs: [target, distant, ...neighbors],
    byChart: new Map([[chartKey, [target]]]),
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

const plane: SceneObb = {
  ...owner,
  planeBasis: { u: owner.ax, v: owner.ay, normal: owner.az },
};
// Leave a positive gap so every probe visits every candidate.
const below: SceneObb = {
  ...owner,
  center: [25, 10, -1.25],
  aabbMin: [0, 0, -2.25],
  aabbMax: [50, 20, -0.25],
};
const pattern = { kind: 'pattern', algorithm: 'ao', properties: [], span: span(7) } as const;

const checkContact = (
  target: SceneObb,
  count: number,
  areas: readonly TextureRegion[],
  accepted: boolean,
) => {
  const grid = createPaintGridFactory(new Map())(101, 20);
  grid.ao[100] = 1;
  const before = {
    ...grid,
    values: grid.values.slice(),
    tones: grid.tones.slice(),
    fixed: grid.fixed.slice(),
    ao: grid.ao.slice(),
  };
  const codes: string[] = [];
  const report = createTextureReporter('veil.ashfox', span(), (_, location, code) => {
    assert.deepEqual(location, pattern.span);
    codes.push(code);
  });
  const context = createTextureExpressionContext(report.path, report.owner, report.issue);
  const scene = makeScene(count, target, below);
  assert.equal(applyAoPattern(pattern, chartKey, areas, context, grid, scene, report), accepted);
  assert.deepEqual(codes, accepted ? [] : ['asset.texture-budget']);
  if (!accepted) {
    assert.deepEqual(grid, before);
    return;
  }
  assert.equal(grid.ao[0], 2);
  assert.equal(grid.ao[99], 2);
  assert.equal(grid.ao[100], 1);
};

// The same 1,994 probes fit 1,994 boxes or 997 two-sided plane neighbors per texel.
for (const [target, count] of [
  [owner, 1_994],
  [plane, 997],
] as const) {
  checkContact(target, count, regions, true);
  checkContact(target, count + 1, regions, false);
  checkContact(target, count, [...regions, oneMoreTexel], false);
}

const customSource = VALID_ASSET_SOURCE.replace('cube torso', 'cube mistveil').replace(
  'fill = body;',
  'fill = body; pattern ao { radius = 1u; }',
);
const custom = compileAssetWorkspaceEntry(validAssetWorkspace(customSource), {
  packageName: 'wolf',
  entryName: 'wolf',
});
assert.equal(custom.ok, true, custom.ok ? '' : JSON.stringify(custom.diagnostics));
