import assert from 'node:assert/strict';

import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import { evaluateAssetCall } from '../../../src/compiler/program/asset/value/call';
import { childrenOf, walkExpression } from '../../../src/compiler/program/asset/value/children';
import { compileAssetExpression } from '../../../src/compiler/program/asset/value/compile';
import {
  assetExactNumber,
  assetNumberValue,
  AssetValueNumericLimitError,
  isAssetExactNumberWithinBudget,
  type AssetTypedExpression,
  type AssetValueDiagnostic,
} from '../../../src/compiler/program/asset/value/contract';
import { evaluateAssetExpression } from '../../../src/compiler/program/asset/value/evaluate';
import { sourceSpan } from '../../../src/project/source/lexer';

const point = { offset: 0, line: 1, column: 1 };
const span = { start: point, end: point };
const literal: ProgramExpr = {
  kind: 'number',
  numerator: 7n,
  denominator: 1n,
  text: '7',
  unit: 'plain',
  rawUnit: '',
  span,
};
const typed: AssetTypedExpression = {
  kind: 'number',
  type: 'unit',
  value: assetExactNumber(7n, 1n, 'unit'),
  span,
};
const limit = 16_384;

const repeated = <T>(child: T, width: number, onRead: () => void): T[] =>
  new Proxy(Array<T>(width).fill(child), {
    get(args, key, receiver) {
      if (typeof key === 'string' && Number.isInteger(Number(key))) onRead();
      return Reflect.get(args, key, receiver);
    },
  });

const checkWorklist = (width: number): void => {
  let pending = 0;
  let peak = 0;
  const args = repeated<ProgramExpr>(literal, width, () => {
    peak = Math.max(peak, ++pending);
  });
  const diagnostics: AssetValueDiagnostic[] = [];
  walkExpression<ProgramExpr>({ kind: 'call', name: 'min', args, span }, 'unit', {
    diagnostics,
    enter(current) {
      if (current.kind === 'call') return { children: current.args, expectations: 'unit' };
      pending--;
      return 'done';
    },
    exit() {
      assert.equal(pending, 0);
    },
  });
  assert.equal(peak, 1);
  assert.equal(diagnostics.length, width >= limit ? 1 : 0);
};

for (const width of [limit - 1, limit, 1_000_000]) {
  checkWorklist(width);
  let compileReads = 0;
  let evaluateReads = 0;
  const compiled = compileAssetExpression(
    {
      kind: 'call',
      name: 'min',
      args: repeated(literal, width, () => compileReads++),
      span,
    },
    new Map(),
    'unit',
  );
  const evaluated = evaluateAssetExpression(
    {
      kind: 'call',
      name: 'min',
      args: repeated(typed, width, () => evaluateReads++),
      type: 'unit',
      span,
    },
    new Map(),
  );

  if (width < limit) {
    assert.ok(compiled.ok && compiled.value.type === 'unit');
    assert.ok(evaluated.ok && evaluated.value.kind === 'number');
    assert.deepEqual(evaluated.value.value, typed.value);
  } else {
    for (const result of [compiled, evaluated]) {
      assert.ok(!result.ok);
      assert.deepEqual(
        result.diagnostics.map(({ code }) => code),
        ['asset.value.expression-limit'],
      );
    }
    assert.equal(compileReads, limit);
    assert.equal(evaluateReads, limit);
  }
}

{
  // The shared literal must be compiled under distinct numerator and divisor contexts.
  const division: ProgramExpr = {
    kind: 'binary',
    operator: '/',
    left: literal,
    right: literal,
    span,
  };
  const compiled = compileAssetExpression(
    { kind: 'call', name: 'min', args: [literal, division, literal], span },
    new Map(),
    'unit',
  );
  assert.ok(compiled.ok);
  const evaluated = evaluateAssetExpression(compiled.value, new Map());
  assert.ok(evaluated.ok && evaluated.value.kind === 'number');
  assert.deepEqual(evaluated.value.value, assetExactNumber(1n, 1n, 'unit'));
}

// String leaf evaluation and malformed leaf rejection.
{
  const s = { start: { offset: 7, line: 1, column: 8 }, end: { offset: 9, line: 1, column: 10 } };
  const leaf = { kind: 'string', type: 'string', value: '', span: s } as const;
  for (const value of ['', 'iron']) {
    assert.deepEqual(evaluateAssetExpression({ ...leaf, value }, new Map()), {
      ok: true,
      value: { kind: 'string', type: 'string', value },
    });
  }
  for (const override of [{ value: 42 }, { type: 'bool' }, { value: null }]) {
    const malformed = { ...leaf };
    Object.assign(malformed, override);
    const result = evaluateAssetExpression(malformed, new Map());
    assert.ok(!result.ok);
    assert.deepEqual(
      result.diagnostics.map((item) => [item.code, item.span]),
      [['asset.value.invalid-type', s]],
    );
  }
}

// Expression children traversal parity between untyped and typed trees.
{
  const s = sourceSpan('x', 0, 1);
  const num = (n: bigint): ProgramExpr => ({
    kind: 'number',
    numerator: n,
    denominator: 1n,
    unit: 'unit',
    rawUnit: 'u',
    text: String(n),
    span: s,
  });
  const sub: ProgramExpr = {
    kind: 'binary',
    operator: '-',
    left: num(11n),
    right: num(4n),
    span: s,
  };
  const pair: ProgramExpr = {
    kind: 'vector',
    values: [{ kind: 'unary', operator: '-', operand: num(3n), span: s }, sub],
    span: s,
  };
  const member: ProgramExpr = { kind: 'member', object: pair, member: 'y', span: s };
  const clamp: ProgramExpr = {
    kind: 'call',
    name: 'clamp',
    args: [member, num(2n), num(6n)],
    span: s,
  };
  const compareChildren = (source: ProgramExpr, node: AssetTypedExpression): void => {
    assert.equal(node.kind, source.kind);
    const inputs: readonly ProgramExpr[] = childrenOf(source);
    const outputs: readonly AssetTypedExpression[] = childrenOf(node);
    assert.equal(outputs.length, inputs.length);
    if (source.kind === 'number' && node.kind === 'number') {
      assert.equal(node.value.numerator, source.numerator);
      assert.equal(inputs.length, 0);
    }
    inputs.forEach((input, i) => compareChildren(input, outputs[i]!));
  };
  const compiled = compileAssetExpression(clamp, new Map());
  assert.ok(compiled.ok);
  compareChildren(clamp, compiled.value);
  assert.deepEqual(childrenOf(sub), [sub.left, sub.right]);
  assert.deepEqual(childrenOf(clamp), [member, num(2n), num(6n)]);
  const evaluated = evaluateAssetExpression(compiled.value, new Map());
  assert.ok(evaluated.ok && evaluated.value.kind === 'number');
  assert.equal(evaluated.value.value.numerator, 6n);
  const invalid = compileAssetExpression({ ...clamp, args: [member, num(1n)] }, new Map());
  assert.equal(invalid.ok, false);
  assert.equal(invalid.diagnostics[0]!.code, 'asset.value.invalid-call');
  for (const leaf of [
    { kind: 'boolean', value: true, span: s },
    { kind: 'string', value: 'oak', span: s },
    { kind: 'color', value: '#abcdef', span: s },
    { kind: 'name', value: 'width', span: s },
  ] as const) {
    const t = compileAssetExpression(leaf, new Map([['width', 'unit']]));
    assert.ok(t.ok, leaf.kind);
    assert.deepEqual(childrenOf(leaf), []);
    assert.deepEqual(childrenOf(t.value), []);
  }
}

// Exact numeric boundaries, normalization and numeric call arity.
{
  const maxBig = BigInt('0x1' + '0'.repeat(128));
  const within = (n: bigint, d: bigint): boolean => [n, d].every((v) => (v < 0n ? -v : v) < maxBig);
  for (let bit = 0; bit <= 514; bit++) {
    for (const delta of [-1n, 0n, 1n]) {
      for (const sign of [-1n, 1n]) {
        const value = ((1n << BigInt(bit)) + delta) * sign;
        assert.equal(isAssetExactNumberWithinBudget(value, 1n), within(value, 1n));
        assert.equal(isAssetExactNumberWithinBudget(1n, value), within(1n, value));
      }
    }
  }
  for (const invalid of [0, '1', null, undefined, {}, Object(1n)]) {
    assert.equal(Reflect.apply(isAssetExactNumberWithinBudget, null, [invalid, 1n]), false);
    assert.equal(Reflect.apply(isAssetExactNumberWithinBudget, null, [1n, invalid]), false);
  }
  assert.equal(isAssetExactNumberWithinBudget(0n, 0n), true);
  assert.throws(() => assetExactNumber(0n, 0n, 'unit'), /denominator cannot be zero/);
  for (const oversized of [maxBig, -maxBig, maxBig + 1n, 1n << 10000n]) {
    assert.throws(() => assetExactNumber(oversized, 1n, 'unit'), AssetValueNumericLimitError);
    assert.throws(() => assetExactNumber(1n, oversized, 'unit'), AssetValueNumericLimitError);
    assert.throws(
      () => assetExactNumber(oversized, oversized, 'unit'),
      AssetValueNumericLimitError,
    );
  }
  for (const n of [0n, 1n, -1n, 42n, -42n, maxBig - 1n, 1n - maxBig]) {
    for (const d of [1n, -1n]) {
      const value = assetExactNumber(n, d, 'unit');
      assert.deepEqual(value, { numerator: n * d, denominator: 1n, unit: 'unit' });
      assert.ok(Object.isFrozen(value));
    }
  }
  assert.deepEqual(assetExactNumber(6n, -8n, 'unit'), {
    numerator: -3n,
    denominator: 4n,
    unit: 'unit',
  });
  assert.deepEqual(assetExactNumber(0n, -8n, 'unit'), {
    numerator: 0n,
    denominator: 1n,
    unit: 'unit',
  });
  const s = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 6, line: 1, column: 7 } };
  const lit = {
    kind: 'number',
    numerator: 2n,
    denominator: 1n,
    unit: 'unit',
    rawUnit: 'u',
    text: '2',
    span: s,
  } as const;
  const arg = assetNumberValue(assetExactNumber(2n, 1n, 'unit'));
  for (const [name, accepted] of [
    ['abs', [1]],
    ['clamp', [3]],
    ['min', [1, 2, 3, 4]],
    ['max', [1, 2, 3, 4]],
  ] as const) {
    for (let count = 0; count <= 4; count++) {
      const args = Array.from({ length: count }, () => lit);
      const compiled = compileAssetExpression({ kind: 'call', name, args, span: s }, new Map());
      const evaluated = evaluateAssetCall(
        name,
        args.map(() => arg),
      );
      const valid = accepted.some((size) => size === count);
      assert.equal(compiled.ok, valid, `${name}/${count}`);
      assert.equal(evaluated.ok, valid, `${name}/${count}`);
      if (!compiled.ok) {
        assert.deepEqual(compiled.diagnostics, [
          {
            code: 'asset.value.invalid-call',
            message: `${name} received an invalid argument count.`,
            span: s,
          },
        ]);
      }
      if (!evaluated.ok) {
        assert.deepEqual(evaluated, {
          ok: false,
          code: 'asset.value.invalid-call',
          message: 'Function received an invalid argument count.',
        });
      }
    }
  }
}
