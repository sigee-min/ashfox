const ASSET_EXACT_INTEGER_BITS = 512;
import assert from 'node:assert/strict';
import { evaluateAssetCall } from '../../../src/compiler/program/asset/value/call';
import { compileAssetExpression } from '../../../src/compiler/program/asset/value/compile';
import {
  assetNumberValue,
  AssetValueNumericLimitError,
  assetExactNumber,
  isAssetExactNumberWithinBudget,
} from '../../../src/compiler/program/asset/value/contract';

const limit = 1n << BigInt(ASSET_EXACT_INTEGER_BITS);
const previous = (n: bigint, d: bigint): boolean =>
  [n, d].every((value) => {
    const absolute = value < 0n ? -value : value;
    return absolute === 0n || absolute.toString(2).length <= ASSET_EXACT_INTEGER_BITS;
  });
// Exact boundaries around every power of two, for both signs and both fields.
for (let bit = 0; bit <= 514; bit++) {
  for (const delta of [-1n, 0n, 1n]) {
    for (const sign of [-1n, 1n]) {
      const value = ((1n << BigInt(bit)) + delta) * sign;
      assert.equal(isAssetExactNumberWithinBudget(value, 1n), previous(value, 1n));
      assert.equal(isAssetExactNumberWithinBudget(1n, value), previous(1n, value));
    }
  }
}
for (const invalid of [0, '1', null, undefined, {}, Object(1n)]) {
  assert.equal(Reflect.apply(isAssetExactNumberWithinBudget, null, [invalid, 1n]), false);
  assert.equal(Reflect.apply(isAssetExactNumberWithinBudget, null, [1n, invalid]), false);
}
assert.equal(isAssetExactNumberWithinBudget(0n, 0n), true, 'This helper checks magnitude only');
assert.throws(() => assetExactNumber(0n, 0n, 'unit'), /denominator cannot be zero/);
for (const oversized of [limit, -limit, limit + 1n, 1n << 10000n]) {
  assert.throws(() => assetExactNumber(oversized, 1n, 'unit'), AssetValueNumericLimitError);
  assert.throws(() => assetExactNumber(1n, oversized, 'unit'), AssetValueNumericLimitError);
  assert.throws(() => assetExactNumber(oversized, oversized, 'unit'), AssetValueNumericLimitError);
}
for (const n of [0n, 1n, -1n, 42n, -42n, limit - 1n, 1n - limit]) {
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
const span = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 6, line: 1, column: 7 } };
const literal = {
  kind: 'number',
  numerator: 2n,
  denominator: 1n,
  unit: 'unit',
  rawUnit: 'u',
  text: '2',
  span,
} as const;
const argument = assetNumberValue(assetExactNumber(2n, 1n, 'unit'));

for (const [name, accepted] of [
  ['abs', [1]],
  ['clamp', [3]],
  ['min', [1, 2, 3, 4]],
  ['max', [1, 2, 3, 4]],
] as const) {
  for (let count = 0; count <= 4; count++) {
    const label = name + ' with ' + count + ' arguments';
    const args = Array.from({ length: count }, () => literal);
    const compiled = compileAssetExpression({ kind: 'call', name, args, span }, new Map());
    const evaluated = evaluateAssetCall(
      name,
      args.map(() => argument),
    );
    const valid = accepted.some((size) => size === count);
    assert.equal(compiled.ok, valid, label);
    assert.equal(evaluated.ok, valid, label);
    if (!compiled.ok) {
      assert.deepEqual(
        compiled.diagnostics,
        [
          {
            code: 'asset.value.invalid-call',
            message: name + ' received an invalid argument count.',
            span,
          },
        ],
        label,
      );
    }
    if (!evaluated.ok) {
      assert.deepEqual(
        evaluated,
        {
          ok: false,
          code: 'asset.value.invalid-call',
          message: 'Function received an invalid argument count.',
        },
        label,
      );
    }
  }
}

console.log('Exact numeric boundaries, normalization and numeric call arity pass');
