import {
  compareDesignNums,
  evalDesignBuiltin,
  exactScalarBinary,
  isExactWithinBudget,
  type DesignValue,
  type ExactErrorCode,
} from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { ProgramBinaryOperator } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';

import {
  AssetScalarUnit,
  AssetExactNumber,
  AssetNumberValue,
  AssetVectorValue,
  AssetValue,
  AssetExpressionValueEnvironment,
  AssetValueDiagnostic,
  AssetExpressionEvaluationResult,
  AssetCanonicalNumberResult,
  AssetCanonicalNumberBoundary,
  AssetTypedExpression,
  OpResult,
  COMPARISON_OPS,
  isAssetScalarUnit,
  isValidExactInput,
  assetVectorInfo,
  assetVectorType,
  assetTypeCompatible,
  sharedVectorComponent,
  safeExactQuotient,
  assetExactNumber,
  assetBooleanValue,
  assetColorValue,
  assetVectorValue,
  valueFromExact,
  diag,
  childrenOf,
  walkExpression,
} from './value';

// --- Expression evaluation (evaluateAssetExpression) ---

const exactErr = (error: ExactErrorCode, message: string): OpResult<never> => ({
  ok: false,
  code: `asset.value.${error}`,
  message,
});

const equalValues = (a: AssetValue, b: AssetValue): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'number') {
    const r = b as AssetNumberValue;
    return a.value.unit === r.value.unit && compareDesignNums(a.value, r.value) === 0;
  }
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
  if (res.value.kind !== 'number') {
    return {
      ok: false,
      code: 'asset.value.invalid-operator',
      message: 'Operator is not valid for exact scalar operands.',
    };
  }
  const value = valueFromExact({
    numerator: res.value.numerator,
    denominator: res.value.denominator,
    unit: res.value.unit as AssetScalarUnit,
  });
  return value
    ? { ok: true, value }
    : { ok: false, code: 'asset.value.invalid-type', message: plainMsg };
};

const evalRelationOp = (
  op: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
  if (left.kind === 'number' && right.kind === 'number') {
    const res = exactScalarBinary(op, left.value, right.value);
    if (!res.ok) return exactErr(res.error, res.message);
    return res.value.kind === 'bool'
      ? { ok: true, value: assetBooleanValue(res.value.value) }
      : {
          ok: false,
          code: 'asset.value.invalid-operator',
          message: 'Comparison must produce a boolean.',
        };
  }
  if (op !== '==' && op !== '!=') {
    return {
      ok: false,
      code: 'asset.value.invalid-operator',
      message: 'Ordered comparisons require numbers.',
    };
  }
  const same = equalValues(left, right);
  return { ok: true, value: assetBooleanValue(op === '==' ? same : !same) };
};

const evalVectorPairOp = (
  op: ProgramBinaryOperator,
  left: AssetVectorValue,
  right: AssetVectorValue,
): OpResult<AssetValue> => {
  if ((op !== '+' && op !== '-') || left.type !== right.type) {
    return {
      ok: false,
      code: 'asset.value.unit-mismatch',
      message: 'Vector operands must have the same shape and unit.',
    };
  }
  const values: AssetNumberValue[] = [];
  for (let i = 0; i < left.values.length; i += 1) {
    const c = evalScalarOp(
      op,
      left.values[i]!.value,
      right.values[i]!.value,
      'Vector arithmetic must remain in the closed value ABI.',
    );
    if (!c.ok) return c;
    values.push(c.value);
  }
  return { ok: true, value: assetVectorValue(values, left.type) };
};

const evalVectorScaleOp = (
  op: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
  const vec = left.kind === 'vector' ? left : (right as AssetVectorValue);
  const scalar = left.kind === 'vector' ? right : left;
  if (
    scalar.kind !== 'number' ||
    (scalar.value.unit !== 'plain' && scalar.value.unit !== 'ratio') ||
    (left.kind !== 'vector' && op !== '*')
  ) {
    return {
      ok: false,
      code: 'asset.value.invalid-operator',
      message: 'Vector scaling requires a plain or ratio scalar operand.',
    };
  }
  const values: AssetNumberValue[] = [];
  for (const entry of vec.values) {
    const c = evalScalarOp(
      op,
      left.kind === 'vector' ? entry.value : scalar.value,
      left.kind === 'vector' ? scalar.value : entry.value,
      'Vector arithmetic must remain in the closed value ABI.',
    );
    if (!c.ok) return c;
    values.push(c.value);
  }
  return { ok: true, value: assetVectorValue(values, vec.type) };
};

const evalBinary = (
  op: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
  if (COMPARISON_OPS.has(op)) return evalRelationOp(op, left, right);
  if (left.kind === 'number' && right.kind === 'number') {
    return evalScalarOp(
      op,
      left.value,
      right.value,
      op === '/'
        ? 'A plain division result must be an exact integer.'
        : 'Plain arithmetic must produce an exact integer.',
    );
  }
  if (left.kind === 'vector' && right.kind === 'vector') return evalVectorPairOp(op, left, right);
  if (left.kind === 'vector' || right.kind === 'vector') return evalVectorScaleOp(op, left, right);
  return {
    ok: false,
    code: 'asset.value.invalid-operator',
    message: 'Operator requires numeric or vector operands.',
  };
};

const toDesignValue = (value: AssetValue): DesignValue => {
  if (value.kind === 'number') {
    return {
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
    };
  }
  if (value.kind === 'boolean') return { kind: 'bool', value: value.value };
  if (value.kind === 'vector') return { kind: 'tuple', items: value.values.map(toDesignValue) };
  return value;
};

const fromDesignNumber = (
  value: Extract<DesignValue, { readonly kind: 'number' }>,
): OpResult<AssetNumberValue> => {
  const unit = value.unit as AssetScalarUnit;
  if (!isAssetScalarUnit(unit)) {
    return {
      ok: false,
      code: 'asset.value.invalid-type',
      message: 'Call result unit is outside the closed value ABI.',
    };
  }
  const num = valueFromExact({
    numerator: value.numerator,
    denominator: value.denominator,
    unit,
  });
  return num
    ? { ok: true, value: num }
    : {
        ok: false,
        code: 'asset.value.invalid-type',
        message: 'Plain arithmetic must produce an exact integer.',
      };
};

const evalCall = (
  name: Extract<AssetTypedExpression, { kind: 'call' }>['name'],
  args: readonly AssetValue[],
): OpResult<AssetValue> => {
  const res = evalDesignBuiltin(name, args.map(toDesignValue));
  if (!res.ok) return exactErr(res.error, res.message);
  if (res.value.kind === 'number') return fromDesignNumber(res.value);
  if (res.value.kind !== 'tuple') {
    return {
      ok: false,
      code: 'asset.value.invalid-type',
      message: 'Call result is outside the closed value ABI.',
    };
  }
  const nums: AssetNumberValue[] = [];
  for (const item of res.value.items) {
    if (item.kind !== 'number') {
      return {
        ok: false,
        code: 'asset.value.invalid-vector',
        message: 'Vector components must be numeric.',
      };
    }
    const conv = fromDesignNumber(item);
    if (!conv.ok) return conv;
    nums.push(conv.value);
  }
  const comp = sharedVectorComponent(nums.map((e) => e.type));
  const type = comp ? assetVectorType(nums.length, comp) : null;
  return type
    ? { ok: true, value: assetVectorValue(nums, type) }
    : {
        ok: false,
        code: 'asset.value.invalid-vector',
        message: 'Vector arguments must use one supported shared unit.',
      };
};

const evalNameLeaf = (
  current: Extract<AssetTypedExpression, { readonly kind: 'name' }>,
  environment: AssetExpressionValueEnvironment,
  diagnostics: AssetValueDiagnostic[],
): AssetValue | null => {
  if (!environment?.has?.(current.name)) {
    diagnostics.push(
      diag('asset.value.unknown-name', `Unknown expression name "${current.name}".`, current.span),
    );
    return null;
  }
  const val = environment.get(current.name);
  if (!val || !assetTypeCompatible(val.type, current.type)) {
    diagnostics.push(
      diag(
        'asset.value.invalid-environment',
        `Bound value for "${current.name}" does not satisfy its typed name.`,
        current.span,
      ),
    );
    return null;
  }
  return val;
};

const evalLeaf = (
  current: AssetTypedExpression,
  environment: AssetExpressionValueEnvironment,
  diagnostics: AssetValueDiagnostic[],
): AssetValue | null | undefined => {
  if (current.kind === 'number') {
    const val = valueFromExact(current.value);
    if (!val || !assetTypeCompatible(val.type, current.type)) {
      const limited = !isExactWithinBudget(current.value.numerator, current.value.denominator);
      diagnostics.push(
        diag(
          limited ? 'asset.value.rational-limit' : 'asset.value.invalid-type',
          limited
            ? 'Numeric node exceeds the exact arithmetic budget.'
            : 'Numeric node is outside the closed value ABI.',
          current.span,
        ),
      );
      return null;
    }
    return val;
  }
  if (current.kind === 'boolean') return assetBooleanValue(current.value);
  if (current.kind === 'color') return assetColorValue(current.value);
  if (current.kind === 'string')
    return freeze({ kind: 'string', type: 'string', value: current.value });
  if (current.kind === 'name') return evalNameLeaf(current, environment, diagnostics);
  return undefined;
};

const evalUnary = (
  current: Extract<AssetTypedExpression, { readonly kind: 'unary' }>,
  op: AssetValue,
): OpResult<AssetValue> => {
  if (op.kind !== 'number') {
    return {
      ok: false,
      code: 'asset.value.invalid-operator',
      message: 'Unary operators require a number.',
    };
  }
  try {
    const exact =
      current.operator === '+'
        ? op.value
        : assetExactNumber(-op.value.numerator, op.value.denominator, op.value.unit);
    const val = valueFromExact(exact);
    return val
      ? { ok: true, value: val }
      : {
          ok: false,
          code: 'asset.value.invalid-type',
          message: 'Unary result is outside the closed value ABI.',
        };
  } catch {
    return {
      ok: false,
      code: 'asset.value.rational-limit',
      message: 'Unary arithmetic exceeds the exact numeric budget.',
    };
  }
};

const evalMember = (
  current: Extract<AssetTypedExpression, { readonly kind: 'member' }>,
  obj: AssetValue,
): OpResult<AssetValue> => {
  const idx = current.member === 'x' ? 0 : current.member === 'y' ? 1 : 2;
  if (obj.kind !== 'vector' || obj.values[idx] === undefined) {
    return {
      ok: false,
      code: 'asset.value.invalid-member',
      message: 'Vector member access requires a valid vector component.',
    };
  }
  return { ok: true, value: obj.values[idx]! };
};

const evalCompound = (
  current: AssetTypedExpression,
  childValues: readonly AssetValue[],
): OpResult<AssetValue> => {
  if (current.kind === 'unary') return evalUnary(current, childValues[0]!);
  if (current.kind === 'vector') {
    const info = assetVectorInfo(current.type);
    if (
      !info ||
      childValues.length !== info.arity ||
      childValues.some((v) => v.kind !== 'number' || v.type !== info.component)
    ) {
      return {
        ok: false,
        code: 'asset.value.invalid-vector',
        message: 'Vector node has an unsupported type.',
      };
    }
    return {
      ok: true,
      value: assetVectorValue(childValues as AssetNumberValue[], info.type),
    };
  }
  if (current.kind === 'call') return evalCall(current.name, childValues);
  if (current.kind === 'member') return evalMember(current, childValues[0]!);
  if (current.kind === 'binary')
    return evalBinary(current.operator, childValues[0]!, childValues[1]!);
  return {
    ok: false,
    code: 'asset.value.invalid-type',
    message: 'Expression node cannot be evaluated.',
  };
};

interface EvalCtx {
  readonly environment: AssetExpressionValueEnvironment;
  readonly values: Map<AssetTypedExpression, AssetValue>;
  readonly active: Set<AssetTypedExpression>;
  readonly diagnostics: AssetValueDiagnostic[];
}

const enterEval = (c: EvalCtx, current: AssetTypedExpression) => {
  if (c.values.has(current)) return 'done' as const;
  if (c.active.has(current)) {
    c.diagnostics.push(
      diag('asset.value.expression-cycle', 'Expression graph contains a cycle.', current.span),
    );
    return 'stop' as const;
  }
  const leaf = evalLeaf(current, c.environment, c.diagnostics);
  if (leaf !== undefined) {
    if (leaf !== null) c.values.set(current, leaf);
    return 'done' as const;
  }
  c.active.add(current);
  return { children: childrenOf(current), expectations: undefined };
};

const exitEval = (
  c: EvalCtx,
  current: AssetTypedExpression,
  { children }: { readonly children: readonly AssetTypedExpression[] },
) => {
  c.active.delete(current);
  const childValues = children.map((ch) => c.values.get(ch));
  if (childValues.some((v) => v === undefined)) return;
  const res = evalCompound(current, childValues as AssetValue[]);
  if (!res.ok) return void c.diagnostics.push(diag(res.code, res.message, current.span));
  if (!assetTypeCompatible(res.value.type, current.type)) {
    return void c.diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'Evaluation result does not satisfy the typed expression.',
        current.span,
      ),
    );
  }
  c.values.set(current, res.value);
};

export const evaluateAssetExpression = (
  expression: AssetTypedExpression,
  environment: AssetExpressionValueEnvironment,
): AssetExpressionEvaluationResult => {
  const c: EvalCtx = {
    environment,
    values: new Map(),
    active: new Set(),
    diagnostics: [],
  };
  walkExpression<AssetTypedExpression>(
    expression,
    undefined,
    c.diagnostics,
    (cur) => enterEval(c, cur),
    (cur, _exp, branch) => exitEval(c, cur, branch),
  );
  const result = c.values.get(expression);
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  if (!result) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.invalid-type', 'Expression could not be evaluated.', expression.span),
      ]),
    });
  }
  return freeze({ ok: true, value: result });
};

export const toAssetCanonicalNumber = (
  value: AssetExactNumber,
  boundary: AssetCanonicalNumberBoundary,
  span: SourceSpan,
): AssetCanonicalNumberResult => {
  if (
    !boundary ||
    !Number.isFinite(boundary.minimum) ||
    !Number.isFinite(boundary.maximum) ||
    boundary.minimum > boundary.maximum
  ) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag(
          'asset.value.invalid-boundary',
          'Canonical numeric range must be finite and ordered.',
          span,
        ),
      ]),
    });
  }
  if (!value || !isValidExactInput(value.numerator, value.denominator, value.unit)) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.invalid-number', 'Exact number has an invalid shape or unit.', span),
      ]),
    });
  }
  if (value.denominator <= 0n || (boundary.integral && value.denominator !== 1n)) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.unsafe-number', 'Exact number is not a valid canonical value.', span),
      ]),
    });
  }
  if (!isExactWithinBudget(value.numerator, value.denominator)) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.rational-limit', 'Exact number exceeds the arithmetic budget.', span),
      ]),
    });
  }
  const result = safeExactQuotient(value);
  if (result === null) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag(
          'asset.value.unsafe-number',
          'Exact number exceeds the canonical safe numeric range.',
          span,
        ),
      ]),
    });
  }
  if (result < boundary.minimum || result > boundary.maximum) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.out-of-range', 'Canonical number is outside the permitted range.', span),
      ]),
    });
  }
  return freeze({ ok: true, value: result });
};
