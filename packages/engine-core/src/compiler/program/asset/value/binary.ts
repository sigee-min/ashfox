import {
  compareDesignNums,
  exactScalarBinary,
  type ExactErrorCode,
} from '@ashfox/internal-contracts';
import { freeze } from '../../../../immutable';
import type { ProgramBinaryOperator } from '../../../../project/program/syntax/contract';
import {
  assetBooleanValue,
  assetVectorValue,
  isAssetExactNumberInput,
  isAssetExactNumberWithinBudget,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetScalarUnit,
  type AssetValue,
  type AssetValueDiagnosticCode,
  type AssetVectorValue,
} from './contract';
import { valueFromExact } from './runtime';

export type AssetOperationResult<T> =
  | Readonly<{ readonly ok: true; readonly value: T }>
  | Readonly<{
      readonly ok: false;
      readonly code: AssetValueDiagnosticCode;
      readonly message: string;
    }>;

export const succeed = <T>(value: T): AssetOperationResult<T> => freeze({ ok: true, value });

export const fail = (
  code: AssetValueDiagnosticCode,
  message: string,
): AssetOperationResult<never> => freeze({ ok: false, code, message });

export const exactFailure = (error: ExactErrorCode, message: string): AssetOperationResult<never> =>
  fail(`asset.value.${error}`, message);

const validExact = (value: AssetExactNumber): AssetOperationResult<never> | null => {
  if (
    value === null ||
    typeof value !== 'object' ||
    !isAssetExactNumberInput(value.numerator, value.denominator, value.unit) ||
    value.denominator <= 0n ||
    (value.unit === 'plain' && value.denominator !== 1n)
  ) {
    return fail('asset.value.invalid-number', 'Arithmetic operand has an invalid exact shape.');
  }
  return isAssetExactNumberWithinBudget(value.numerator, value.denominator)
    ? null
    : fail('asset.value.rational-limit', 'Exact arithmetic exceeds the numeric budget.');
};

const equalEntry = (
  a: AssetValue,
  b: AssetValue,
  pending: Array<readonly [AssetValue, AssetValue]>,
): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'number') {
    const right = b as AssetNumberValue;
    return a.value.unit === right.value.unit && compareDesignNums(a.value, right.value) === 0;
  }
  if (a.kind !== 'vector') return a.value === (b as typeof a).value;
  const right = b as AssetVectorValue;
  if (a.type !== right.type || a.values.length !== right.values.length) return false;
  for (let index = 0; index < a.values.length; index += 1) {
    pending.push([a.values[index]!, right.values[index]!]);
  }
  return true;
};

const equalValue = (left: AssetValue, right: AssetValue): boolean => {
  const pending: Array<readonly [AssetValue, AssetValue]> = [[left, right]];
  while (pending.length > 0) {
    const [a, b] = pending.pop()!;
    if (!equalEntry(a, b, pending)) return false;
  }
  return true;
};

const evaluateRelation = (
  operator: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): AssetOperationResult<AssetValue> => {
  const equality = operator === '==' || operator === '!=';
  if (left.kind === 'number' && right.kind === 'number') {
    const res = exactScalarBinary(operator, left.value, right.value);
    if (!res.ok) return exactFailure(res.error, res.message);
    return res.value.kind === 'bool'
      ? succeed(assetBooleanValue(res.value.value))
      : fail('asset.value.invalid-operator', 'Comparison must produce a boolean.');
  }
  if (!equality)
    return fail('asset.value.invalid-operator', 'Ordered comparisons require numbers.');
  const same = equalValue(left, right);
  return succeed(assetBooleanValue(operator === '==' ? same : !same));
};

const evaluateScalar = (
  operator: ProgramBinaryOperator,
  left: AssetExactNumber,
  right: AssetExactNumber,
  plainMessage: string,
): AssetOperationResult<AssetNumberValue> => {
  const bad = validExact(left) ?? validExact(right);
  if (bad !== null) return bad;
  const res = exactScalarBinary(operator, left, right);
  if (!res.ok) return exactFailure(res.error, res.message);
  if (res.value.kind !== 'number') {
    return fail('asset.value.invalid-operator', 'Operator is not valid for exact scalar operands.');
  }
  const value = valueFromExact({
    numerator: res.value.numerator,
    denominator: res.value.denominator,
    unit: res.value.unit as AssetScalarUnit,
  });
  return value === null ? fail('asset.value.invalid-type', plainMessage) : succeed(value);
};

const evaluateVectorPair = (
  operator: ProgramBinaryOperator,
  left: AssetVectorValue,
  right: AssetVectorValue,
): AssetOperationResult<AssetValue> => {
  if ((operator !== '+' && operator !== '-') || left.type !== right.type) {
    return fail('asset.value.unit-mismatch', 'Vector operands must have the same shape and unit.');
  }
  const values: AssetNumberValue[] = [];
  for (let index = 0; index < left.values.length; index += 1) {
    const component = evaluateScalar(
      operator,
      left.values[index]!.value,
      right.values[index]!.value,
      'Vector arithmetic must remain in the closed value ABI.',
    );
    if (!component.ok) return component;
    values.push(component.value);
  }
  return succeed(assetVectorValue(values, left.type));
};

const evaluateVectorScale = (
  operator: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): AssetOperationResult<AssetValue> => {
  const vector = left.kind === 'vector' ? left : (right as AssetVectorValue);
  const scalar = left.kind === 'vector' ? right : left;
  if (
    scalar.kind !== 'number' ||
    (scalar.value.unit !== 'plain' && scalar.value.unit !== 'ratio') ||
    (left.kind !== 'vector' && operator !== '*')
  ) {
    return fail(
      'asset.value.invalid-operator',
      'Vector scaling requires a plain or ratio scalar operand.',
    );
  }
  const values: AssetNumberValue[] = [];
  for (const entry of vector.values) {
    const component = evaluateScalar(
      operator,
      left.kind === 'vector' ? entry.value : scalar.value,
      left.kind === 'vector' ? scalar.value : entry.value,
      'Vector arithmetic must remain in the closed value ABI.',
    );
    if (!component.ok) return component;
    values.push(component.value);
  }
  return succeed(assetVectorValue(values, vector.type));
};

const RELATIONS = new Set<ProgramBinaryOperator>(['==', '!=', '<', '<=', '>', '>=']);

export const evaluateAssetBinary = (
  operator: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): AssetOperationResult<AssetValue> => {
  if (RELATIONS.has(operator)) return evaluateRelation(operator, left, right);
  if (left.kind === 'number' && right.kind === 'number') {
    const msg =
      operator === '/'
        ? 'A plain division result must be an exact integer.'
        : 'Plain arithmetic must produce an exact integer.';
    return evaluateScalar(operator, left.value, right.value, msg);
  }
  if (left.kind === 'vector' && right.kind === 'vector') {
    return evaluateVectorPair(operator, left, right);
  }
  if (left.kind === 'vector' || right.kind === 'vector') {
    return evaluateVectorScale(operator, left, right);
  }
  return fail('asset.value.invalid-operator', 'Operator requires numeric or vector operands.');
};
