'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { exceedances, functionMetrics } = require('./complexity');
const { readDevelopmentManifest } = require('./manifest');

const metricsFor = (source) => functionMetrics('fixture.ts', source);
const byKey = (source) => new Map(metricsFor(source).map((metric) => [metric.key, metric]));

// Sonar reference cases: nesting increments, else-if, logical sequences.
const sample = byKey(
  [
    'export const sum = (items: number[], flag: boolean): number => {',
    '  let total = 0;',
    '  for (const item of items) {', // +1
    '    if (item > 0 && flag) {', // +2 (nesting 1), && +1
    '      total += item;',
    '    } else if (item < 0 || !flag || item === 2) {', // +1, || +1
    '      total -= item;',
    '    } else {', // +1
    '      total += flag ? 1 : 0;', // +3 (nesting 2)
    '    }',
    '  }',
    '  return total;',
    '};',
    '',
  ].join('\n'),
).get('fixture.ts::sum');
assert.equal(sample.cognitive, 10);
assert.equal(sample.nesting, 2);
assert.equal(sample.lines, 13);

// Mixed logical operators count one increment per operator change.
assert.equal(
  byKey('const f = (a: boolean, b: boolean, c: boolean) => a && b || c && a;\n').get(
    'fixture.ts::f',
  ).cognitive,
  3,
);

// Nested callbacks add nesting to their enclosing function and are not scored twice.
const nested = byKey(
  [
    'class Walker {',
    '  run(values: number[]): void {',
    '    values.forEach((value) => {',
    '      if (value) console.log(value);', // +2 (nesting 1 from callback)
    '    });',
    '  }',
    '}',
    '',
  ].join('\n'),
);
assert.equal(nested.get('fixture.ts::Walker/run').cognitive, 2);
assert.equal(nested.get('fixture.ts::Walker/run/<forEach callback>').cognitive, 0);
assert.equal(nested.get('fixture.ts::Walker/run/<forEach callback>').nesting, 1);

// Duplicate names get stable ordinals.
assert.deepEqual(
  metricsFor('[1].map(() => 1);\n[2].map(() => 2);\n').map((metric) => metric.key),
  ['fixture.ts::<map callback>', 'fixture.ts::<map callback>#2'],
);

const policy = { maxNestingDepth: 1, maxCognitiveComplexity: 2 };
const current = exceedances(
  [
    { key: 'a', lines: 109, nesting: 1, cognitive: 1 },
    { key: 'b', lines: 2, nesting: 3, cognitive: 4 },
    { key: 'c', lines: 1, nesting: 0, cognitive: 0 },
  ],
  policy,
);
assert.deepEqual(current, { b: { nesting: 3, cognitive: 4 } });

const {
  baselineRegressionViolations,
  compareMetricsToBaseline,
  validateBaseline,
} = require('./ratchet');

// Manifest policy limits and boundary checks (25/26 cognitive, 5/6 nesting, 200 lines).
const manifest = readDevelopmentManifest(path.resolve(__dirname, '../..'));
const manifestPolicy = manifest.quality.complexity;
assert.equal(manifest.quality.maxFunctionLines, 200);
assert.equal(manifestPolicy.maxCognitiveComplexity, 25);
assert.equal(manifestPolicy.maxNestingDepth, 5);
for (const root of [
  'packages/library/sdk/shader-core/',
  'packages/library/sdk/spec/',
  'packages/library/sdk/three/',
]) {
  assert.ok(manifestPolicy.scopes.includes(root), `missing complexity scope: ${root}`);
}

const flatBranches = (count) =>
  `export const f = (x: boolean): void => { ${'if (x) {} '.repeat(count)}};\n`;
const nestedBranches = (depth) =>
  `export const f = (x: boolean): void => { ${'if (x) { '.repeat(depth)}${'} '.repeat(depth)}};\n`;

assert.deepEqual(exceedances(metricsFor(flatBranches(25)), manifestPolicy), {});
assert.deepEqual(exceedances(metricsFor(flatBranches(26)), manifestPolicy), {
  'fixture.ts::f': { cognitive: 26 },
});
assert.deepEqual(exceedances(metricsFor(nestedBranches(5)), manifestPolicy), {});
assert.deepEqual(exceedances(metricsFor(nestedBranches(6)), manifestPolicy), {
  'fixture.ts::f': { nesting: 6 },
});

// Ratchet: exact ceilings, stale entry detection, and base regression blocking.
const limits = { lines: 200, cognitive: 25, nesting: 5 };
const base = validateBaseline(
  {
    version: 1,
    functionMetrics: { 'a.ts::fn': { lines: 205, cognitive: 30 } },
    cycles: { runtime: [], all: [] },
  },
  limits,
);
assert.deepEqual(
  compareMetricsToBaseline({
    metrics: [{ key: 'a.ts::fn', lines: 205, cognitive: 30, nesting: 5 }],
    baseline: base,
    metricNames: ['lines', 'cognitive', 'nesting'],
    limits,
  }),
  [],
);
assert.equal(
  compareMetricsToBaseline({
    metrics: [{ key: 'a.ts::fn', lines: 206, cognitive: 31, nesting: 6 }],
    baseline: base,
    metricNames: ['lines', 'cognitive', 'nesting'],
    limits,
  }).length,
  3,
);
const staleReductions = compareMetricsToBaseline({
  metrics: [{ key: 'a.ts::fn', lines: 200, cognitive: 29, nesting: 0 }],
  baseline: base,
  metricNames: ['lines', 'cognitive', 'nesting'],
  limits,
});
assert.equal(staleReductions.length, 2);
assert.ok(staleReductions.every((msg) => msg.startsWith('stale baseline ')));
assert.equal(
  compareMetricsToBaseline({
    metrics: [],
    baseline: base,
    metricNames: ['cognitive'],
    limits,
  }).length,
  1,
);
assert.throws(() =>
  validateBaseline(
    {
      version: 1,
      functionMetrics: { 'a.ts::fn': { cognitive: 25 } },
      cycles: { runtime: [], all: [] },
    },
    limits,
  ),
);
assert.equal(
  baselineRegressionViolations(base, {
    version: 1,
    functionMetrics: {
      'a.ts::fn': { lines: 205, cognitive: 31 },
      'b.ts::newFn': { cognitive: 26 },
    },
    cycles: { runtime: [], all: [] },
  }).length,
  2,
);

console.log('ashfox complexity gate tests ok');
