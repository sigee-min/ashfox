import {
  compareDesignNums,
  evalDesignBuiltin,
  exactScalarBinary,
  type DesignValue,
  type ExactErrorCode,
} from '@ashfox/internal-contracts';
import type { ProgramBinaryOperator } from '../../../project/program/syntax/contract';
import {
  assetBooleanValue,
  assetExactNumber,
  assetVectorValue,
  isScalarUnit,
  sharedVecComp,
  valueFromExact,
  vectorType,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetScalarUnit,
  type AssetValue,
  type AssetValueDiagnosticCode,
  type AssetVectorValue,
} from './valueTypes';

export const COMPARISON_OPS = new Set<ProgramBinaryOperator>(['==', '!=', '<', '<=', '>', '>=']);
export const ARITHMETIC_OPS = new Set<ProgramBinaryOperator>(['+', '-', '*', '/', '%']);
export const MEMBER_INDEX: Readonly<Record<string, 0 | 1 | 2>> = { x: 0, y: 1, z: 2 };

type OpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AssetValueDiagnosticCode; readonly message: string };

const opErr = (code: AssetValueDiagnosticCode, message: string): OpResult<never> => ({
  ok: false,
  code,
  message,
});

const exactErr = (error: ExactErrorCode, message: string): OpResult<never> =>
  opErr(`asset.value.${error}`, message);

const equalValues = (a: AssetValue, b: AssetValue): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'number')
    return (
      a.value.unit === (b as AssetNumberValue).value.unit &&
      compareDesignNums(a.value, (b as AssetNumberValue).value) === 0
    );
  if (a.kind !== 'vector') return a.value === (b as typeof a).value;
  const r = b as AssetVectorValue;
  return (
    a.type === r.type &&
    a.values.length === r.values.length &&
    a.values.every((v, i) => equalValues(v, r.values[i]!))
  );
};

const evalScalarOp = (
  op: ProgramBinaryOperator,
  left: AssetExactNumber,
  right: AssetExactNumber,
  plainMsg: string,
): OpResult<AssetNumberValue> => {
  const res = exactScalarBinary(op, left, right);
  if (!res.ok) return exactErr(res.error, res.message);
  if (res.value.kind !== 'number')
    return opErr(
      'asset.value.invalid-operator',
      'Operator is not valid for exact scalar operands.',
    );
  const value = valueFromExact({
    numerator: res.value.numerator,
    denominator: res.value.denominator,
    unit: res.value.unit as AssetScalarUnit,
  });
  return value ? { ok: true, value } : opErr('asset.value.invalid-type', plainMsg);
};

export const evalUnary = (op: '+' | '-', operand: AssetNumberValue): OpResult<AssetValue> => {
  try {
    const exact =
      op === '+'
        ? operand.value
        : assetExactNumber(-operand.value.numerator, operand.value.denominator, operand.value.unit);
    const val = valueFromExact(exact);
    return val
      ? { ok: true, value: val }
      : opErr('asset.value.invalid-type', 'Unary result is outside the closed value ABI.');
  } catch {
    return opErr(
      'asset.value.rational-limit',
      'Unary arithmetic exceeds the exact numeric budget.',
    );
  }
};

export const evalBinary = (
  op: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
  if (COMPARISON_OPS.has(op)) {
    if (left.kind === 'number' && right.kind === 'number') {
      const res = exactScalarBinary(op, left.value, right.value);
      if (!res.ok) return exactErr(res.error, res.message);
      return res.value.kind === 'bool'
        ? { ok: true, value: assetBooleanValue(res.value.value) }
        : opErr('asset.value.invalid-operator', 'Comparison must produce a boolean.');
    }
    const same = equalValues(left, right);
    return { ok: true, value: assetBooleanValue(op === '==' ? same : !same) };
  }
  if (left.kind === 'number' && right.kind === 'number')
    return evalScalarOp(
      op,
      left.value,
      right.value,
      op === '/'
        ? 'A plain division result must be an exact integer.'
        : 'Plain arithmetic must produce an exact integer.',
    );
  const vec = left.kind === 'vector' ? left : (right as AssetVectorValue);
  const values: AssetNumberValue[] = [];
  for (let i = 0; i < vec.values.length; i += 1) {
    const c = evalScalarOp(
      op,
      left.kind === 'vector' ? left.values[i]!.value : (left as AssetNumberValue).value,
      right.kind === 'vector' ? right.values[i]!.value : (right as AssetNumberValue).value,
      'Vector arithmetic must remain in the closed value ABI.',
    );
    if (!c.ok) return c;
    values.push(c.value);
  }
  return { ok: true, value: assetVectorValue(values, vec.type) };
};

const toDesignValue = (v: AssetValue): DesignValue =>
  v.kind === 'number'
    ? {
        kind: 'number',
        numerator: v.value.numerator,
        denominator: v.value.denominator,
        unit: v.value.unit,
      }
    : v.kind === 'boolean'
      ? { kind: 'bool', value: v.value }
      : v.kind === 'vector'
        ? { kind: 'tuple', items: v.values.map(toDesignValue) }
        : v;

const fromDesignNumber = (
  v: Extract<DesignValue, { readonly kind: 'number' }>,
): OpResult<AssetNumberValue> => {
  if (!isScalarUnit(v.unit))
    return opErr('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');
  const num = valueFromExact({ numerator: v.numerator, denominator: v.denominator, unit: v.unit });
  return num
    ? { ok: true, value: num }
    : opErr('asset.value.invalid-type', 'Plain arithmetic must produce an exact integer.');
};

export const evalCall = (name: string, args: readonly AssetValue[]): OpResult<AssetValue> => {
  const res = evalDesignBuiltin(name, args.map(toDesignValue));
  if (!res.ok) return exactErr(res.error, res.message);
  if (res.value.kind === 'number') return fromDesignNumber(res.value);
  if (res.value.kind !== 'tuple')
    return opErr('asset.value.invalid-type', 'Call result is outside the closed value ABI.');
  const nums: AssetNumberValue[] = [];
  for (const item of res.value.items) {
    if (item.kind !== 'number')
      return opErr('asset.value.invalid-vector', 'Vector components must be numeric.');
    const conv = fromDesignNumber(item);
    if (!conv.ok) return conv;
    nums.push(conv.value);
  }
  const comp = sharedVecComp(nums.map((e) => e.type));
  const type = comp ? vectorType(nums.length, comp) : null;
  return type
    ? { ok: true, value: assetVectorValue(nums, type) }
    : opErr('asset.value.invalid-vector', 'Vector arguments must use one shared unit.');
};
