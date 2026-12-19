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

// Manifest policy limits and boundary checks (35/36 cognitive, 6/7 nesting).
const manifestPolicy = readDevelopmentManifest(path.resolve(__dirname, '../..')).quality.complexity;
assert.equal(manifestPolicy.maxCognitiveComplexity, 35);
assert.equal(manifestPolicy.maxNestingDepth, 6);

const flatBranches = (count) =>
  `export const f = (x: boolean): void => { ${'if (x) {} '.repeat(count)}};\n`;
const nestedBranches = (depth) =>
  `export const f = (x: boolean): void => { ${'if (x) { '.repeat(depth)}${'} '.repeat(depth)}};\n`;

assert.deepEqual(exceedances(metricsFor(flatBranches(35)), manifestPolicy), {});
assert.deepEqual(exceedances(metricsFor(flatBranches(36)), manifestPolicy), {
  'fixture.ts::f': { cognitive: 36 },
});
assert.deepEqual(exceedances(metricsFor(nestedBranches(6)), manifestPolicy), {});
assert.deepEqual(exceedances(metricsFor(nestedBranches(7)), manifestPolicy), {
  'fixture.ts::f': { nesting: 7 },
});

console.log('ashfox complexity gate tests ok');
