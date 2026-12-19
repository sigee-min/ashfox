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

export type ExprNumber = Readonly<{
  kind: 'exact';
  value: AssetExactNumber;
}>;
export type ExprValue = AssetValue | ExprNumber;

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

const asExact = (v: ExprValue): AssetExactNumber | null =>
  v.kind === 'number' || v.kind === 'exact' ? v.value : null;

const exactToExprValue = (exact: AssetExactNumber, invalidMsg: string): OpResult<ExprValue> => {
  if (exact.unit === 'plain' && exact.denominator !== 1n)
    return { ok: true, value: { kind: 'exact', value: exact } };
  const value = valueFromExact(exact);
  return value ? { ok: true, value } : opErr('asset.value.invalid-type', invalidMsg);
};

const equalValues = (a: ExprValue, b: ExprValue): boolean => {
  const [an, bn] = [asExact(a), asExact(b)];
  if (an && bn) return an.unit === bn.unit && compareDesignNums(an, bn) === 0;
  if (an || bn || a.kind !== b.kind) return false;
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
): OpResult<ExprValue> => {
  const res = exactScalarBinary(op, left, right);
  if (!res.ok) return exactErr(res.error, res.message);
  if (res.value.kind !== 'number')
    return opErr(
      'asset.value.invalid-operator',
      'Operator is not valid for exact scalar operands.',
    );
  return exactToExprValue(
    {
      numerator: res.value.numerator,
      denominator: res.value.denominator,
      unit: res.value.unit as AssetScalarUnit,
    },
    plainMsg,
  );
};

export const evalUnary = (op: '+' | '-', operand: ExprValue): OpResult<ExprValue> => {
  const exactIn = asExact(operand);
  if (!exactIn)
    return opErr('asset.value.invalid-operator', 'Unary operators require a numeric operand.');
  try {
    const exact =
      op === '+'
        ? exactIn
        : assetExactNumber(-exactIn.numerator, exactIn.denominator, exactIn.unit);
    return exactToExprValue(exact, 'Unary result is outside the closed value ABI.');
  } catch {
    return opErr(
      'asset.value.rational-limit',
      'Unary arithmetic exceeds the exact numeric budget.',
    );
  }
};

export const evalBinary = (
  op: ProgramBinaryOperator,
  left: ExprValue,
  right: ExprValue,
): OpResult<ExprValue> => {
  const [ln, rn] = [asExact(left), asExact(right)];
  if (COMPARISON_OPS.has(op)) {
    if (ln && rn) {
      const res = exactScalarBinary(op, ln, rn);
      if (!res.ok) return exactErr(res.error, res.message);
      return res.value.kind === 'bool'
        ? { ok: true, value: assetBooleanValue(res.value.value) }
        : opErr('asset.value.invalid-operator', 'Comparison must produce a boolean.');
    }
    const same = equalValues(left, right);
    return { ok: true, value: assetBooleanValue(op === '==' ? same : !same) };
  }
  if (ln && rn)
    return evalScalarOp(
      op,
      ln,
      rn,
      op === '/'
        ? 'A plain division result must be an exact integer.'
        : 'Plain arithmetic must produce an exact integer.',
    );
  const vec = left.kind === 'vector' ? left : (right as AssetVectorValue);
  const values: AssetNumberValue[] = [];
  for (let i = 0; i < vec.values.length; i += 1) {
    const c = evalScalarOp(
      op,
      left.kind === 'vector' ? left.values[i]!.value : ln!,
      right.kind === 'vector' ? right.values[i]!.value : rn!,
      'Vector arithmetic must remain in the closed value ABI.',
    );
    if (!c.ok) return c;
    if (c.value.kind !== 'number')
      return opErr(
        'asset.value.invalid-type',
        'Vector arithmetic must remain in the closed value ABI.',
      );
    values.push(c.value);
  }
  return { ok: true, value: assetVectorValue(values, vec.type) };
};

const toDesignValue = (v: ExprValue): DesignValue =>
  v.kind === 'number' || v.kind === 'exact'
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
): OpResult<ExprValue> =>
  isScalarUnit(v.unit)
    ? exactToExprValue(
        { numerator: v.numerator, denominator: v.denominator, unit: v.unit },
        'Plain arithmetic must produce an exact integer.',
      )
    : opErr('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');

export const evalCall = (name: string, args: readonly ExprValue[]): OpResult<ExprValue> => {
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
    if (conv.value.kind !== 'number')
      return opErr('asset.value.invalid-vector', 'Vector arguments must use one shared unit.');
    nums.push(conv.value);
  }
  const comp = sharedVecComp(nums.map((e) => e.type));
  const type = comp ? vectorType(nums.length, comp) : null;
  return type
    ? { ok: true, value: assetVectorValue(nums, type) }
    : opErr('asset.value.invalid-vector', 'Vector arguments must use one shared unit.');
};
