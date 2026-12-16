import assert from 'node:assert/strict';
import { ashfoxNumberRatio, exactDecimalParts } from '@ashfox/internal-contracts';
import { parseSoundUnit, resolveCrossModuleSoundDesigns } from '../../src';

// Direct binary64 rounding checks across subnormals, ties-to-even, and MAX_VALUE.
const zeros = '0'.repeat(308);
for (const [text, expected] of [
  [`0.1${zeros}`, 0.1],
  [`0.9${zeros}`, 0.9],
  [`0.9${zeros}1`, 0.9],
  [`0.${'0'.repeat(323)}5`, Number.MIN_VALUE],
  [`0.${'0'.repeat(323)}2`, 0],
  ['0.500000000000000055511151231257827021181583404541015625', 0.5],
  ['0.500000000000000166533453693773481063544750213623046875', 0.5000000000000002],
] as const) {
  const parts = exactDecimalParts(text, 324)!;
  assert.equal(ashfoxNumberRatio(parts), expected, text);
  assert.equal(
    ashfoxNumberRatio({ numerator: -parts.numerator, denominator: parts.denominator }),
    -expected,
    '-' + text,
  );
}
assert.equal(
  ashfoxNumberRatio({ numerator: BigInt(Number.MAX_VALUE) * 3n, denominator: 3n }),
  Number.MAX_VALUE,
);
assert.equal(
  ashfoxNumberRatio({ numerator: BigInt(Number.MAX_VALUE) * 2n, denominator: 1n }),
  Infinity,
);

const designCases: readonly [string, number][] = [
  ['0.1', 0.1],
  ['0.9', 0.9],
  ['-0.9', -0.9],
  ['10.00%', 0.1],
  ['1.0', 1],
  ['0.500000000000000055511151231257827021181583404541015625', 0.5],
  ['-0.500000000000000055511151231257827021181583404541015625', -0.5],
  ['0.500000000000000166533453693773481063544750213623046875', 0.5000000000000002],
  [`(${1n << 300n} * 3) / 3`, 2 ** 300],
  [`(1 / ${1n << 300n}) * ${1n << 300n}`, 1],
];

const base = parseSoundUnit('ashfox 1 module base { export design D { one: ratio = 1; } }');
const imported = (expr: string) => {
  const source = `ashfox 1 module derived {
    import "base.ashfox" as base;
    export design D { result: ratio = ${expr} * base.D.one; }
  }`;
  const unit = parseSoundUnit(source, 'derived.ashfox');
  assert.equal(unit.designs?.D?.result, undefined);
  return resolveCrossModuleSoundDesigns(
    new Map([
      ['base.ashfox', base],
      ['derived.ashfox', unit],
    ]),
    (_, path) => path,
    () => {},
    (file, offset, message) => {
      assert.equal(file, 'derived.ashfox');
      assert.equal(offset, source.indexOf(expr));
      throw new Error(message);
    },
  ).get('derived.ashfox')?.D?.result;
};

const local = (expr: string) =>
  parseSoundUnit(
    `ashfox 1 module local { export design D {
result: ratio = ${expr} + ${expr.endsWith('%') ? '0%' : '0'};
} }`,
    'local.ashfox',
  ).designs?.D?.result;

for (const [expr, value] of designCases) {
  assert.deepEqual(local(expr), { value }, expr);
  assert.deepEqual(imported(expr), { value }, expr);
}

const overflow = `${1n << 300n} * ${1n << 300n}`;
assert.throws(() => local(overflow), /local\.ashfox:2:17: sound\.design-budget/);
assert.throws(() => imported(overflow), /sound\.design-budget/);
