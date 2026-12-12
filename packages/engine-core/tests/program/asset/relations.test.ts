import assert from 'node:assert/strict';
import { compileAssetExpression } from '../../../src/compiler/program/asset/value/compile';
import { evaluateAssetExpression } from '../../../src/compiler/program/asset/value/evaluate';
import type { DesignCallName } from '../../../src/compiler/program/asset/value/signatures';
import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import type { AssetValueType } from '../../../src/project/program/asset/contract';

const span = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } };
const number = (
  n: bigint,
  unit: 'unit' | 'ratio' | 'plain' | 'texel' = 'unit',
  d = 1n,
): ProgramExpr => ({
  kind: 'number',
  numerator: n,
  denominator: d,
  unit,
  rawUnit: unit === 'plain' ? '' : unit,
  text: String(n),
  span,
});
const vector = (...values: ProgramExpr[]): ProgramExpr => ({ kind: 'vector', values, span });
const call = (name: string, ...args: ProgramExpr[]): ProgramExpr => ({
  kind: 'call',
  name,
  args,
  span,
});
const evaluate = (expression: ProgramExpr, expected: AssetValueType) => {
  const typed = compileAssetExpression(expression, new Map(), expected);
  assert.equal(
    typed.ok,
    true,
    JSON.stringify(typed, (_, value) => (typeof value === 'bigint' ? String(value) : value)),
  );
  if (!typed.ok) throw new Error('Compilation failed');
  return evaluateAssetExpression(typed.value, new Map());
};

const plainVector = (...values: bigint[]): ProgramExpr =>
  vector(...values.map((value) => number(value, 'plain')));

const point = plainVector(1n, 2n, 3n);
const fixtures = {
  texels: {
    args: [number(3n, 'unit', 2n), number(4n, 'plain')],
    expected: [6n],
    unit: 'texel',
  },
  mirror_x: {
    args: [point, number(5n, 'plain')],
    expected: [9n, 2n, 3n],
    unit: 'unit',
  },
  mirror_y: {
    args: [point, number(5n, 'plain')],
    expected: [1n, 8n, 3n],
    unit: 'unit',
  },
  mirror_z: {
    args: [point, number(5n, 'plain')],
    expected: [1n, 2n, 7n],
    unit: 'unit',
  },
  box_origin: {
    args: [point, plainVector(5n, 6n, 7n), plainVector(1n, 0n, 1n)],
    expected: [-4n, 2n, -4n],
    unit: 'unit',
  },
} satisfies Record<
  DesignCallName,
  { args: ProgramExpr[]; expected: bigint[]; unit: 'unit' | 'texel' }
>;

for (const [name, { args, expected, unit }] of Object.entries(fixtures)) {
  const typed = compileAssetExpression(call(name, ...args), new Map());
  assert(typed.ok, name + ' should infer its result type');
  const result = evaluateAssetExpression(typed.value, new Map());
  assert(result.ok, name + ' should evaluate');
  const values = result.value.kind === 'vector' ? result.value.values : [result.value];
  assert.deepEqual(
    values.map((value) => value.value),
    expected.map((numerator) => ({ numerator, denominator: 1n, unit })),
    name,
  );
  const missing = compileAssetExpression(call(name, ...args.slice(0, -1)), new Map());
  assert(!missing.ok);
  assert.equal(missing.diagnostics[0]?.code, 'asset.value.invalid-call');
}

for (const name of ['constructor', 'toString', '__proto__']) {
  const result = compileAssetExpression(call(name), new Map());
  assert(!result.ok);
  assert.equal(result.diagnostics[0]?.code, 'asset.value.unknown-call');
}

{
  const result = evaluate(call('texels', number(3n, 'unit', 2n), number(2n, 'plain')), 'texel');
  assert.equal(result.ok, true);
  if (result.ok && result.value.kind === 'number')
    assert.deepEqual(result.value.value, { numerator: 3n, denominator: 1n, unit: 'texel' });
  for (const density of [0n, -1n]) {
    assert.equal(evaluate(call('texels', number(2n), number(density, 'plain')), 'texel').ok, false);
  }
  assert.equal(
    evaluate(call('texels', number(3n, 'unit', 2n), number(1n, 'plain')), 'texel').ok,
    false,
  );
  assert.equal(
    compileAssetExpression(
      call('texels', number(2n, 'texel'), number(1n, 'plain')),
      new Map(),
      'texel',
    ).ok,
    false,
  );
  assert.equal(
    compileAssetExpression(
      call('texels', number(2n, 'plain'), number(1n, 'plain')),
      new Map(),
      'texel',
    ).ok,
    false,
  );
}

{
  const point = vector(number(-3n, 'unit', 2n), number(2n), number(4n));
  for (const axis of ['x', 'y', 'z']) {
    const reflected = call('mirror_' + axis, point, number(1n));
    const restored = evaluate(call('mirror_' + axis, reflected, number(1n)), 'vec3<unit>');
    const original = evaluate(point, 'vec3<unit>');
    assert.equal(restored.ok, true);
    assert.deepEqual(restored, original);
  }
}

{
  const anchor = vector(number(0n), number(0n), number(0n));
  const size = vector(number(5n), number(4n), number(6n));
  const align = vector(number(1n, 'ratio', 2n), number(0n, 'ratio'), number(1n, 'ratio'));
  const result = evaluate(call('box_origin', anchor, size, align), 'vec3<unit>');
  assert.equal(result.ok, true);
  if (result.ok && result.value.kind === 'vector')
    assert.deepEqual(
      result.value.values.map((v) => v.value),
      [
        { numerator: -5n, denominator: 2n, unit: 'unit' },
        { numerator: 0n, denominator: 1n, unit: 'unit' },
        { numerator: -6n, denominator: 1n, unit: 'unit' },
      ],
    );
  const badAlign = vector(number(2n, 'ratio'), number(0n, 'ratio'), number(0n, 'ratio'));
  assert.equal(evaluate(call('box_origin', anchor, size, badAlign), 'vec3<unit>').ok, false);
  const badSize = vector(number(0n), number(4n), number(6n));
  assert.equal(evaluate(call('box_origin', anchor, badSize, align), 'vec3<unit>').ok, false);
}

{
  const d = 1n << 300n;
  const tiny = number(1n, 'unit', d);
  const repeat = (value: ProgramExpr) => vector(value, value, value);
  const anchor = repeat(tiny);
  const max = number((1n << 512n) - 1n);
  const half = repeat(number(1n, 'ratio', 2n));
  const adjacent = repeat(number(1n, 'unit', d + 1n));
  const alignment = repeat(number(d, 'ratio', d + 1n));
  const cases = [
    [call('box_origin', adjacent, anchor, alignment), repeat(number(0n))],
    [call('mirror_x', anchor, tiny), anchor],
    [call('mirror_y', repeat(max), max), repeat(max)],
    [call('box_origin', anchor, anchor, half), repeat(number(1n, 'unit', 2n * d))],
    [call('box_origin', anchor, anchor, repeat(number(1n, 'ratio'))), repeat(number(0n))],
  ] as const;
  for (const [expression, expected] of cases) {
    const result = evaluate(expression, 'vec3<unit>');
    assert.ok(result.ok);
    assert.deepEqual(result, evaluate(expected, 'vec3<unit>'));
  }
  for (const expression of [
    call('mirror_z', repeat(number(0n)), max),
    call('box_origin', anchor, anchor, repeat(number(1n, 'ratio', d))),
  ]) {
    const result = evaluate(expression, 'vec3<unit>');
    assert.ok(!result.ok);
    assert.equal(result.diagnostics[0]?.code, 'asset.value.rational-limit');
  }
}
