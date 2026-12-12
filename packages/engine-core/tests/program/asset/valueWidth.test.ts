import assert from 'node:assert/strict';

import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import { walkExpression } from '../../../src/compiler/program/asset/value/children';
import { compileAssetExpression } from '../../../src/compiler/program/asset/value/compile';
import {
  assetExactNumber,
  type AssetTypedExpression,
  type AssetValueDiagnostic,
} from '../../../src/compiler/program/asset/value/contract';
import { evaluateAssetExpression } from '../../../src/compiler/program/asset/value/evaluate';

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
