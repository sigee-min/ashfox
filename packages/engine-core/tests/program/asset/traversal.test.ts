import assert from 'node:assert/strict';
import { childrenOf } from '../../../src/compiler/program/asset/value/children';
import { compileAssetExpression } from '../../../src/compiler/program/asset/value/compile';
import type { AssetTypedExpression } from '../../../src/compiler/program/asset/value/contract';
import { evaluateAssetExpression } from '../../../src/compiler/program/asset/value/evaluate';
import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import { sourceSpan } from '../../../src/project/source/lexer';

const span = sourceSpan('x', 0, 1);
const literal = (n: bigint): ProgramExpr => ({
  kind: 'number',
  numerator: n,
  denominator: 1n,
  unit: 'unit',
  rawUnit: 'u',
  text: String(n),
  span,
});
const subtract: ProgramExpr = {
  kind: 'binary',
  operator: '-',
  left: literal(11n),
  right: literal(4n),
  span,
};
const pair: ProgramExpr = {
  kind: 'vector',
  values: [{ kind: 'unary', operator: '-', operand: literal(3n), span }, subtract],
  span,
};
const member: ProgramExpr = { kind: 'member', object: pair, member: 'y', span };
const clamp: ProgramExpr = {
  kind: 'call',
  name: 'clamp',
  args: [member, literal(2n), literal(6n)],
  span,
};

const compareChildren = (source: ProgramExpr, typed: AssetTypedExpression): void => {
  assert.equal(typed.kind, source.kind);
  const inputs: readonly ProgramExpr[] = childrenOf(source);
  const outputs: readonly AssetTypedExpression[] = childrenOf(typed);
  assert.equal(outputs.length, inputs.length);
  if (source.kind === 'number' && typed.kind === 'number') {
    assert.equal(typed.value.numerator, source.numerator);
    assert.equal(inputs.length, 0);
  }
  inputs.forEach((input, i) => compareChildren(input, outputs[i]!));
};

const compiled = compileAssetExpression(clamp, new Map());
assert.ok(compiled.ok);
compareChildren(clamp, compiled.value);
assert.deepEqual(childrenOf(subtract), [subtract.left, subtract.right]);
assert.deepEqual(childrenOf(clamp), [member, literal(2n), literal(6n)]);
const evaluated = evaluateAssetExpression(compiled.value, new Map());
assert.ok(evaluated.ok);
assert.equal(evaluated.value.kind, 'number');
assert.equal(evaluated.value.value.numerator, 6n);

const invalid = compileAssetExpression({ ...clamp, args: [member, literal(1n)] }, new Map());
assert.equal(invalid.ok, false);
assert.equal(invalid.diagnostics[0]!.code, 'asset.value.invalid-call');

for (const leaf of [
  { kind: 'boolean', value: true, span },
  { kind: 'string', value: 'oak', span },
  { kind: 'color', value: '#abcdef', span },
  { kind: 'name', value: 'width', span },
] as const) {
  const typed = compileAssetExpression(leaf, new Map([['width', 'unit']]));
  assert.ok(typed.ok, leaf.kind);
  assert.deepEqual(childrenOf(leaf), []);
  assert.deepEqual(childrenOf(typed.value), []);
}
