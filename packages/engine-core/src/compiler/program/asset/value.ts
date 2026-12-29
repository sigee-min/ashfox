import {
  compareDesignNums,
  evalDesignBuiltin,
  exactNumber,
  exactQuotient,
  exactScalarBinary,
  isExactWithinBudget,
  mulUnit,
  type DesignValue,
  type ExactErrorCode,
} from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { AssetValueType as ContractAssetValueType } from '../../../project/program/asset/contract';
import type {
  ProgramBinaryOperator,
  ProgramExpr,
  ProgramUnit,
} from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';

// ── Value ABI & canonical scalar/vector types ────────────────────────────────────────────────

export type AssetScalarUnit = ProgramUnit;
export type AssetScalarValueType = Extract<
  ContractAssetValueType,
  'unit' | 'texel' | 'degree' | 'second' | 'ratio' | 'integer'
>;
type VecCompType = Extract<ContractAssetValueType, 'unit' | 'texel' | 'degree' | 'ratio'>;
type ScalarExprType = AssetScalarValueType | 'plain';
export type AssetVectorValueType = (typeof ASSET_VECTOR_SHAPES)[number]['type'];
export type AssetExpressionType = ContractAssetValueType | 'plain';
export type AssetExpectedType = ContractAssetValueType;

export interface AssetExactNumber {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly unit: AssetScalarUnit;
}

export class AssetValueNumericLimitError extends Error {
  constructor() {
    super('Exact numeric value exceeds the asset arithmetic budget.');
    this.name = 'AssetValueNumericLimitError';
  }
}

export type AssetNumberValue = Readonly<{
  kind: 'number';
  type: AssetScalarValueType;
  value: AssetExactNumber;
}>;
export type AssetBooleanValue = Readonly<{ kind: 'boolean'; type: 'bool'; value: boolean }>;
export type AssetColorValue = Readonly<{ kind: 'color'; type: 'color'; value: string }>;
export type AssetStringValue = Readonly<{ kind: 'string'; type: 'string'; value: string }>;
export type AssetVectorValue = Readonly<{
  kind: 'vector';
  type: AssetVectorValueType;
  values: readonly AssetNumberValue[];
}>;
export type AssetValue =
  AssetNumberValue | AssetBooleanValue | AssetColorValue | AssetStringValue | AssetVectorValue;

export type AssetExpressionTypeEnvironment = ReadonlyMap<string, AssetExpressionType>;
type ValueEnv = ReadonlyMap<string, AssetValue>;

export type AssetValueDiagnosticCode =
  | 'asset.value.invalid-number'
  | 'asset.value.invalid-vector'
  | 'asset.value.invalid-type'
  | 'asset.value.type-mismatch'
  | 'asset.value.unit-mismatch'
  | 'asset.value.unknown-name'
  | 'asset.value.unknown-call'
  | 'asset.value.invalid-call'
  | 'asset.value.invalid-operator'
  | 'asset.value.invalid-member'
  | 'asset.value.division-by-zero'
  | 'asset.value.unsafe-number'
  | 'asset.value.expression-limit'
  | 'asset.value.expression-cycle'
  | 'asset.value.invalid-environment'
  | 'asset.value.invalid-boundary'
  | 'asset.value.out-of-range'
  | 'asset.value.rational-limit'
  | 'asset.value.non-finite';

export type AssetValueDiagnostic = Readonly<{
  code: AssetValueDiagnosticCode;
  message: string;
  span: SourceSpan;
}>;
export type AssetValueResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; diagnostics: readonly AssetValueDiagnostic[] }>;
export type AssetExpressionEvaluationResult = AssetValueResult<AssetValue>;
export type CanonicalBoundary = Readonly<{ minimum: number; maximum: number; integral: boolean }>;

type ScalarInfo = Readonly<{ unit: AssetScalarUnit; integral: boolean; type: ScalarExprType }>;
type VectorInfo = (typeof ASSET_VECTOR_SHAPES)[number];

export const MAX_SAFE = Number.MAX_SAFE_INTEGER;
export const NUMBER_BOUNDARY: CanonicalBoundary = freeze({
  minimum: -MAX_SAFE,
  maximum: MAX_SAFE,
  integral: false,
});
export const INTEGER_BOUNDARY: CanonicalBoundary = freeze({
  minimum: -MAX_SAFE,
  maximum: MAX_SAFE,
  integral: true,
});
const MAX_SAFE_BIG = BigInt(MAX_SAFE);

const ASSET_VECTOR_SHAPES = freeze([
  { kind: 'vector', arity: 2, component: 'unit', type: 'vec2<unit>' },
  { kind: 'vector', arity: 2, component: 'ratio', type: 'vec2<ratio>' },
  { kind: 'vector', arity: 2, component: 'texel', type: 'vec2<texel>' },
  { kind: 'vector', arity: 3, component: 'unit', type: 'vec3<unit>' },
  { kind: 'vector', arity: 3, component: 'degree', type: 'vec3<degree>' },
  { kind: 'vector', arity: 3, component: 'ratio', type: 'vec3<ratio>' },
  { kind: 'vector', arity: 4, component: 'texel', type: 'texel_rect' },
] as const);

const VECTOR_SHAPES_BY_TYPE: ReadonlyMap<AssetExpressionType, VectorInfo> = new Map(
  ASSET_VECTOR_SHAPES.map((s) => [s.type, s]),
);

const SCALAR_INFOS: Readonly<Record<ScalarExprType, ScalarInfo>> = freeze({
  integer: { unit: 'plain', integral: true, type: 'integer' },
  plain: { unit: 'plain', integral: false, type: 'plain' },
  unit: { unit: 'unit', integral: false, type: 'unit' },
  texel: { unit: 'texel', integral: false, type: 'texel' },
  degree: { unit: 'degree', integral: false, type: 'degree' },
  second: { unit: 'second', integral: false, type: 'second' },
  ratio: { unit: 'ratio', integral: false, type: 'ratio' },
});

export const assetVectorDescriptor = (type: AssetExpressionType): VectorInfo | null =>
  VECTOR_SHAPES_BY_TYPE.get(type) ?? null;

const scalarInfo = (type: AssetExpressionType): ScalarInfo | null =>
  Object.hasOwn(SCALAR_INFOS, type) ? SCALAR_INFOS[type as ScalarExprType] : null;

const isClosedType = (type: AssetExpressionType): boolean =>
  type === 'bool' ||
  type === 'color' ||
  type === 'string' ||
  VECTOR_SHAPES_BY_TYPE.has(type) ||
  Object.hasOwn(SCALAR_INFOS, type);

const vectorType = (arity: number, component: VecCompType): AssetVectorValueType | null =>
  ASSET_VECTOR_SHAPES.find((s) => s.arity === arity && s.component === component)?.type ?? null;

const typeCompatible = (actual: AssetExpressionType, expected: AssetExpressionType): boolean =>
  actual === expected || (expected === 'plain' && actual === 'integer');

const vecCompUnit = (unit: AssetScalarUnit): VecCompType | null =>
  unit === 'unit' || unit === 'texel' || unit === 'degree' || unit === 'ratio' ? unit : null;

const sharedVecComp = (values: readonly ScalarExprType[]): VecCompType | null => {
  const first = values.length ? scalarInfo(values[0]!) : null;
  const comp = first ? vecCompUnit(first.unit) : null;
  if (!comp) return null;
  return values.every((v) => {
    const info = scalarInfo(v);
    return info !== null && info.unit === comp && info.type !== 'integer' && info.type !== 'plain';
  })
    ? comp
    : null;
};

export const safeExactQuotient = ({ numerator, denominator }: AssetExactNumber): number | null =>
  denominator > 0n &&
  denominator <= MAX_SAFE_BIG &&
  numerator >= -MAX_SAFE_BIG &&
  numerator <= MAX_SAFE_BIG
    ? Number(numerator) / Number(denominator)
    : null;

const isScalarUnit = (unit: unknown): unit is AssetScalarUnit =>
  typeof unit === 'string' && unit !== 'integer' && Object.hasOwn(SCALAR_INFOS, unit);

const isExactShape = (v: AssetExactNumber | undefined): v is AssetExactNumber =>
  Boolean(v) &&
  typeof v === 'object' &&
  typeof v.numerator === 'bigint' &&
  typeof v.denominator === 'bigint' &&
  isScalarUnit(v.unit);

export const assetExactNumber = (
  numerator: bigint,
  denominator: bigint,
  unit: AssetScalarUnit,
): AssetExactNumber => {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint' || !isScalarUnit(unit))
    throw new Error('Exact number has an invalid numeric shape or unit.');
  if (denominator === 0n) throw new Error('Exact number denominator cannot be zero.');
  const res = exactNumber(numerator, denominator, unit);
  if (!res.ok) {
    if (res.error === 'rational-limit') throw new AssetValueNumericLimitError();
    throw new Error('Exact number has an invalid numeric shape or unit.');
  }
  return freeze({ numerator: res.value.numerator, denominator: res.value.denominator, unit });
};

export const addExact = (l: AssetExactNumber, r: AssetExactNumber): AssetExactNumber =>
  assetExactNumber(
    l.numerator * r.denominator + r.numerator * l.denominator,
    l.denominator * r.denominator,
    l.unit,
  );

export const assetNumberValue = (value: AssetExactNumber): AssetNumberValue => {
  if (
    !isExactShape(value) ||
    value.denominator <= 0n ||
    !isExactWithinBudget(value.numerator, value.denominator)
  )
    throw new Error('Number value has an invalid exact numeric shape.');
  if (value.unit === 'plain' && value.denominator !== 1n)
    throw new Error('Non-integral plain numbers are expression-only values.');
  return freeze({
    kind: 'number',
    type: value.unit === 'plain' ? 'integer' : value.unit,
    value: freeze({ numerator: value.numerator, denominator: value.denominator, unit: value.unit }),
  });
};

export const assetBooleanValue = (value: boolean): AssetBooleanValue =>
  freeze({ kind: 'boolean', type: 'bool', value });

export const assetVectorValue = (
  values: readonly AssetNumberValue[],
  type: AssetVectorValueType,
): AssetVectorValue => {
  const info = assetVectorDescriptor(type);
  if (!info || values.length !== info.arity) throw new Error('Vector value has an invalid shape.');
  const entries = values.map((e) => {
    if (e.type !== info.component) throw new Error('Vector value has an invalid component.');
    return assetNumberValue(assetExactNumber(e.value.numerator, e.value.denominator, e.value.unit));
  });
  return freeze({ kind: 'vector', type, values: freeze(entries) });
};

export const toAssetCanonicalNumber = (
  value: AssetExactNumber,
  boundary: CanonicalBoundary,
  span: SourceSpan,
): AssetValueResult<number> => {
  const fail = (code: AssetValueDiagnosticCode, message: string): AssetValueResult<number> =>
    freeze({ ok: false, diagnostics: freeze([freeze({ code, message, span })]) });
  if (
    !boundary ||
    !Number.isFinite(boundary.minimum) ||
    !Number.isFinite(boundary.maximum) ||
    boundary.minimum > boundary.maximum
  )
    return fail(
      'asset.value.invalid-boundary',
      'Canonical numeric range must be finite and ordered.',
    );
  if (!isExactShape(value))
    return fail('asset.value.invalid-number', 'Exact number has an invalid shape or unit.');
  if (value.denominator <= 0n || (boundary.integral && value.denominator !== 1n))
    return fail('asset.value.unsafe-number', 'Exact number is not a valid canonical value.');
  if (!isExactWithinBudget(value.numerator, value.denominator))
    return fail('asset.value.rational-limit', 'Exact number exceeds the arithmetic budget.');
  const result = safeExactQuotient(value);
  if (result === null)
    return fail(
      'asset.value.unsafe-number',
      'Exact number exceeds the canonical safe numeric range.',
    );
  if (result < boundary.minimum || result > boundary.maximum)
    return fail('asset.value.out-of-range', 'Canonical number is outside the permitted range.');
  return freeze({ ok: true, value: result });
};

export const readExactScalar = (
  value: AssetValue | undefined,
  unit: AssetScalarUnit,
  boundary: CanonicalBoundary,
  span: SourceSpan,
  invalidCode: string,
  invalidMsg: string,
  onError: (code: string, message: string) => void,
): number | null => {
  const expectedType = unit === 'plain' ? 'integer' : unit;
  if (
    !value ||
    typeof value !== 'object' ||
    value.kind !== 'number' ||
    value.value.unit !== unit ||
    value.type !== expectedType
  ) {
    onError(invalidCode, invalidMsg);
    return null;
  }
  const res = toAssetCanonicalNumber(value.value, boundary, span);
  if (!res.ok) {
    for (const d of res.diagnostics) onError(d.code, d.message);
    return null;
  }
  return res.value === 0 ? 0 : res.value;
};

type ExprValue = AssetValue | Readonly<{ kind: 'exact'; value: AssetExactNumber }>;
type OpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AssetValueDiagnosticCode; readonly message: string };
type TypedSummary = Readonly<{ type: AssetExpressionType; literal?: AssetExactNumber }>;
type NodeSummary = Readonly<{
  type: AssetExpressionType;
  literal?: AssetExactNumber;
  value?: ExprValue;
}>;
type Expected = AssetExpressionType | undefined;
type Expectations = Expected | readonly Expected[];
type FailFn = (code: AssetValueDiagnosticCode, message: string) => null;
interface ScalarOpArgs {
  readonly op: ProgramBinaryOperator;
  readonly left: NodeSummary;
  readonly right: NodeSummary;
  readonly l: ScalarInfo;
  readonly r: ScalarInfo;
  readonly fail: FailFn;
}
type ScalarOpResolver = (a: ScalarOpArgs) => TypedSummary | null;

const MAX_EXPRESSION_NODES = 16384;
const COMPARISON_OPS = new Set<ProgramBinaryOperator>(['==', '!=', '<', '<=', '>', '>=']);
const MEMBER_INDEX: ReadonlyMap<string, 0 | 1 | 2> = new Map([
  ['x', 0],
  ['y', 1],
  ['z', 2],
]);
const VECTOR_CALL_ARITY: ReadonlyMap<string, 2 | 3> = new Map([
  ['vec2', 2],
  ['vec3', 3],
]);
const NUMERIC_CALL_BOUNDS: Readonly<
  Record<'abs' | 'clamp' | 'min' | 'max', readonly [number, number]>
> = {
  abs: [1, 1],
  clamp: [3, 3],
  min: [1, Infinity],
  max: [1, Infinity],
};
const mirrorSig = {
  inputs: ['vec3<unit>', 'unit'] as const,
  type: 'vec3<unit>' as const,
  contextual: true,
};
const DESIGN_SIGNATURES: Readonly<
  Record<
    string,
    Readonly<{
      inputs: readonly AssetExpressionType[];
      ratioInputs?: readonly Expected[];
      type: AssetExpressionType;
      contextual: boolean;
    }>
  >
> = {
  texels: {
    inputs: ['unit', 'integer'],
    ratioInputs: [undefined, 'integer'],
    type: 'texel',
    contextual: false,
  },
  mirror_x: mirrorSig,
  mirror_y: mirrorSig,
  mirror_z: mirrorSig,
  box_origin: {
    inputs: ['vec3<unit>', 'vec3<unit>', 'vec3<ratio>'],
    type: 'vec3<unit>',
    contextual: true,
  },
};

const opErr = (code: AssetValueDiagnosticCode, message: string): OpResult<never> => ({
  ok: false,
  code,
  message,
});
const exactErr = (error: ExactErrorCode, message: string): OpResult<never> =>
  opErr(`asset.value.${error}`, message);
const pushDiag = (
  out: AssetValueDiagnostic[],
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): null => {
  out.push(freeze({ code, message, span }));
  return null;
};
const fitsExpected = (
  actual: AssetExpressionType,
  expected: Expected,
  span: SourceSpan,
  out: AssetValueDiagnostic[],
): boolean =>
  expected === undefined || typeCompatible(actual, expected)
    ? true
    : (pushDiag(
        out,
        'asset.value.type-mismatch',
        `Expression type "${actual}" does not satisfy expected type "${expected}".`,
        span,
      ),
      false);

// ── Exact arithmetic & runtime evaluation ────────────────────────────────────────────────────

const asExact = (v: ExprValue): AssetExactNumber | null =>
  v.kind === 'number' || v.kind === 'exact' ? v.value : null;

const exactFromDesign = (v: {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly unit: string;
}): AssetExactNumber | null =>
  isScalarUnit(v.unit)
    ? freeze({ numerator: v.numerator, denominator: v.denominator, unit: v.unit })
    : null;

const toDesignNumber = (
  n: AssetExactNumber,
): Extract<DesignValue, { readonly kind: 'number' }> => ({
  kind: 'number',
  numerator: n.numerator,
  denominator: n.denominator,
  unit: n.unit,
});

const toDesignValue = (v: ExprValue): DesignValue =>
  v.kind === 'number' || v.kind === 'exact'
    ? toDesignNumber(v.value)
    : v.kind === 'boolean'
      ? { kind: 'bool', value: v.value }
      : v.kind === 'vector'
        ? { kind: 'tuple', items: v.values.map(toDesignValue) }
        : v;

const exactToExprValue = (exact: AssetExactNumber, invalidMsg: string): OpResult<ExprValue> => {
  if (exact.unit === 'plain' && exact.denominator !== 1n)
    return { ok: true, value: { kind: 'exact', value: exact } };
  try {
    return { ok: true, value: assetNumberValue(exact) };
  } catch {
    return opErr('asset.value.invalid-type', invalidMsg);
  }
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

const exactUnary = (op: '+' | '-', exact: AssetExactNumber): OpResult<AssetExactNumber> => {
  try {
    return {
      ok: true,
      value: op === '+' ? exact : assetExactNumber(-exact.numerator, exact.denominator, exact.unit),
    };
  } catch {
    return opErr(
      'asset.value.rational-limit',
      'Unary arithmetic exceeds the exact numeric budget.',
    );
  }
};

const exactBinary = (
  op: ProgramBinaryOperator,
  left: AssetExactNumber,
  right: AssetExactNumber,
): OpResult<AssetExactNumber> => {
  const res = exactScalarBinary(op, left, right);
  if (!res.ok) return exactErr(res.error, res.message);
  if (res.value.kind !== 'number')
    return opErr(
      'asset.value.invalid-operator',
      'Operator is not valid for exact scalar operands.',
    );
  const exact = exactFromDesign(res.value);
  return exact
    ? { ok: true, value: exact }
    : opErr('asset.value.invalid-type', 'Numeric result is outside the closed value ABI.');
};

const evalScalarOp = (
  op: ProgramBinaryOperator,
  left: AssetExactNumber,
  right: AssetExactNumber,
  plainMsg: string,
): OpResult<ExprValue> => {
  const res = exactBinary(op, left, right);
  return res.ok ? exactToExprValue(res.value, plainMsg) : res;
};

const evalUnary = (op: '+' | '-', operand: ExprValue): OpResult<ExprValue> => {
  const exactIn = asExact(operand);
  if (!exactIn)
    return opErr('asset.value.invalid-operator', 'Unary operators require a numeric operand.');
  const res = exactUnary(op, exactIn);
  return res.ok
    ? exactToExprValue(res.value, 'Unary result is outside the closed value ABI.')
    : res;
};

const evalComparison = (
  op: ProgramBinaryOperator,
  left: ExprValue,
  right: ExprValue,
  ln: AssetExactNumber | null,
  rn: AssetExactNumber | null,
): OpResult<ExprValue> => {
  if (ln && rn) {
    const res = exactScalarBinary(op, ln, rn);
    if (!res.ok) return exactErr(res.error, res.message);
    return res.value.kind === 'bool'
      ? { ok: true, value: assetBooleanValue(res.value.value) }
      : opErr('asset.value.invalid-operator', 'Comparison must produce a boolean.');
  }
  const same = equalValues(left, right);
  return { ok: true, value: assetBooleanValue(op === '==' ? same : !same) };
};

const evalVectorBinary = (
  op: ProgramBinaryOperator,
  left: ExprValue,
  right: ExprValue,
  ln: AssetExactNumber | null,
  rn: AssetExactNumber | null,
): OpResult<ExprValue> => {
  const msg = 'Vector arithmetic must remain in the closed value ABI.';
  const vec = left.kind === 'vector' ? left : (right as AssetVectorValue);
  const lAt = left.kind === 'vector' ? (i: number) => left.values[i]!.value : () => ln!;
  const rAt = right.kind === 'vector' ? (i: number) => right.values[i]!.value : () => rn!;
  const values: AssetNumberValue[] = [];
  for (let i = 0; i < vec.values.length; i += 1) {
    const c = evalScalarOp(op, lAt(i), rAt(i), msg);
    if (!c.ok) return c;
    if (c.value.kind !== 'number') return opErr('asset.value.invalid-type', msg);
    values.push(c.value);
  }
  return { ok: true, value: assetVectorValue(values, vec.type) };
};

const evalBinary = (
  op: ProgramBinaryOperator,
  left: ExprValue,
  right: ExprValue,
): OpResult<ExprValue> => {
  const [ln, rn] = [asExact(left), asExact(right)];
  if (COMPARISON_OPS.has(op)) return evalComparison(op, left, right, ln, rn);
  if (ln && rn)
    return evalScalarOp(
      op,
      ln,
      rn,
      op === '/'
        ? 'A plain division result must be an exact integer.'
        : 'Plain arithmetic must produce an exact integer.',
    );
  return evalVectorBinary(op, left, right, ln, rn);
};

const fromDesignNumber = (
  v: Extract<DesignValue, { readonly kind: 'number' }>,
): OpResult<ExprValue> => {
  const exact = exactFromDesign(v);
  return exact
    ? exactToExprValue(exact, 'Plain arithmetic must produce an exact integer.')
    : opErr('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');
};

const evalCall = (name: string, args: readonly ExprValue[]): OpResult<ExprValue> => {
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

// ── Expression shape & child expectations ────────────────────────────────────────────────────

export const exprChildren = (expr: ProgramExpr): readonly ProgramExpr[] => {
  if (expr.kind === 'unary') return [expr.operand];
  if (expr.kind === 'binary') return [expr.left, expr.right];
  if (expr.kind === 'member') return [expr.object];
  if (expr.kind === 'vector') return Array.isArray(expr.values) ? expr.values : [];
  if (expr.kind === 'call') return Array.isArray(expr.args) ? expr.args : [];
  return [];
};

export const dottedExprName = (expr: ProgramExpr): string | null => {
  if (expr.kind === 'name') return expr.value;
  if (expr.kind !== 'member') return null;
  const obj = dottedExprName(expr.object);
  return obj === null ? null : `${obj}.${expr.member}`;
};

const vectorArity = (expr: ProgramExpr): number | null =>
  expr.kind === 'vector'
    ? expr.values.length
    : expr.kind === 'call'
      ? (VECTOR_CALL_ARITY.get(expr.name) ?? null)
      : null;

const expectedComponent = (expected: Expected, arity: number): ScalarExprType | undefined => {
  const info = expected ? assetVectorDescriptor(expected) : null;
  return info?.arity === arity ? info.component : undefined;
};

const expectedScalar = (expected: Expected): Expected =>
  expected && scalarInfo(expected) ? expected : undefined;

const expectedBinaryChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (literalUnit === 'ratio' && (expr.operator === '%' || expected === 'integer'))
    return 'integer';
  if (expr.operator === '+' || expr.operator === '-') return expected;
  if (expr.operator === '/' && expected && (scalarInfo(expected)?.unit ?? 'plain') !== 'plain')
    return [expected, undefined];
  if (
    !expected ||
    !assetVectorDescriptor(expected) ||
    (expr.operator !== '*' && expr.operator !== '/')
  )
    return undefined;
  const [la, ra] = [vectorArity(expr.left), vectorArity(expr.right)];
  return la !== null && ra === null
    ? [expected, undefined]
    : ra !== null && la === null
      ? [undefined, expected]
      : undefined;
};

const expectedCallChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (Object.hasOwn(DESIGN_SIGNATURES, expr.name)) {
    const sig = DESIGN_SIGNATURES[expr.name]!;
    return sig.contextual ? sig.inputs : literalUnit === 'ratio' ? sig.ratioInputs : undefined;
  }
  const vecArity = VECTOR_CALL_ARITY.get(expr.name);
  return vecArity !== undefined ? expectedComponent(expected, vecArity) : expectedScalar(expected);
};

const expectedMemberChild = (
  expr: Extract<ProgramExpr, { readonly kind: 'member' }>,
  expected: Expected,
): Expected => {
  const arity = vectorArity(expr.object);
  const comp = expected ? vecCompUnit(scalarInfo(expected)?.unit ?? 'plain') : null;
  return arity !== null && comp !== null ? (vectorType(arity, comp) ?? undefined) : undefined;
};

const expectedChildren = (
  expr: ProgramExpr,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  switch (expr.kind) {
    case 'unary':
      return expectedScalar(expected);
    case 'vector':
      return expectedComponent(expected, expr.values.length);
    case 'binary':
      return expectedBinaryChildren(expr, expected, literalUnit);
    case 'call':
      return expectedCallChildren(expr, expected, literalUnit);
    case 'member':
      return expectedMemberChild(expr, expected);
    default:
      return undefined;
  }
};

// ── Type resolution ──────────────────────────────────────────────────────────────────────────

const scalarTypeFromExact = (exact: AssetExactNumber): ScalarExprType =>
  exact.unit === 'plain' ? (exact.denominator === 1n ? 'integer' : 'plain') : exact.unit;

const toExactSummary = (
  value: { readonly numerator: bigint; readonly denominator: bigint; readonly unit: string },
  fail: FailFn,
): TypedSummary | null => {
  const literal = exactFromDesign(value);
  return literal
    ? { type: scalarTypeFromExact(literal), literal }
    : fail('asset.value.invalid-type', 'Numeric result is outside the closed value ABI.');
};

const resolveNumberNode = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
  evalMode: boolean,
  out: AssetValueDiagnostic[],
): NodeSummary | null => {
  const fail: FailFn = (code, message) => pushDiag(out, code, message, expr.span);
  let initial: AssetExactNumber;
  try {
    initial = assetExactNumber(expr.numerator, expr.denominator, expr.unit);
  } catch (err) {
    return err instanceof AssetValueNumericLimitError
      ? fail('asset.value.rational-limit', 'Numeric literal exceeds the exact arithmetic budget.')
      : fail('asset.value.invalid-number', 'Numeric literal has an invalid exact shape or unit.');
  }
  const effExpected =
    literalUnit === 'ratio' && expected === 'integer' && expr.unit !== 'plain'
      ? undefined
      : expected === undefined && expr.unit === 'plain' && literalUnit === 'ratio'
        ? 'ratio'
        : expected;
  let exact = initial;
  let type: ScalarExprType;
  if (effExpected === undefined) {
    type = scalarTypeFromExact(initial);
  } else {
    const info = scalarInfo(effExpected);
    if (!info)
      return fail(
        'asset.value.type-mismatch',
        'A scalar literal cannot satisfy a vector or aggregate type.',
      );
    if (initial.unit === 'plain' && expr.rawUnit === '' && info.unit !== 'plain') {
      exact = freeze({
        numerator: initial.numerator,
        denominator: initial.denominator,
        unit: info.unit,
      });
      type = info.type;
    } else if (initial.unit === info.unit && (!info.integral || initial.denominator === 1n)) {
      type = info.type;
    } else
      return fail(
        'asset.value.unit-mismatch',
        `Numeric literal unit does not satisfy expected type "${effExpected}".`,
      );
  }
  if (!evalMode) return { type, literal: exact };
  const converted = exactToExprValue(exact, 'Numeric node is outside the closed value ABI.');
  return converted.ok
    ? { type, literal: exact, value: converted.value }
    : fail(converted.code, converted.message);
};

const resolveExactBinary = (
  op: ProgramBinaryOperator,
  left: AssetExactNumber,
  right: AssetExactNumber,
  fail: FailFn,
): TypedSummary | null => {
  const res = exactBinary(op, left, right);
  return res.ok
    ? { type: scalarTypeFromExact(res.value), literal: res.value }
    : fail(res.code, res.message);
};

const resolveAddSubType: ScalarOpResolver = ({ op, left, right, l, r, fail }) => {
  if (l.unit !== r.unit)
    return fail('asset.value.unit-mismatch', 'Arithmetic operands must use compatible units.');
  return left.literal && right.literal
    ? resolveExactBinary(op, left.literal, right.literal, fail)
    : { type: l.unit === 'plain' && l.integral && r.integral ? 'integer' : l.unit };
};

const resolveMulType: ScalarOpResolver = ({ left, right, l, r, fail }) => {
  const unit = mulUnit(l.unit, r.unit);
  if (!unit)
    return fail(
      'asset.value.invalid-operator',
      'Multiplication may have at most one dimensional operand.',
    );
  if (left.literal && right.literal)
    return resolveExactBinary('*', left.literal, right.literal, fail);
  return { type: unit === 'plain' ? (l.integral && r.integral ? 'integer' : 'plain') : unit };
};

const resolveDivisionType: ScalarOpResolver = ({ left, right, l, r, fail }) => {
  if (r.unit !== 'plain' && r.unit !== 'ratio' && l.unit !== r.unit)
    return fail(
      'asset.value.unit-mismatch',
      'Division requires a plain divisor or matching units.',
    );
  if (l.unit === 'plain' && r.unit === 'ratio') return { type: 'ratio' };
  const hasDivisor =
    left.literal !== undefined && right.literal !== undefined && right.literal.numerator !== 0n;
  if (r.unit !== l.unit || l.unit === 'ratio') {
    if (!hasDivisor || l.unit === 'ratio') return { type: l.type };
    const exact = exactQuotient(left.literal!, right.literal!, l.unit);
    return exact.ok
      ? toExactSummary(exact.value, fail)
      : fail(`asset.value.${exact.error}`, exact.message);
  }
  if (!hasDivisor)
    return fail(
      'asset.value.invalid-type',
      'A plain division result requires an exact integral result or dimensional context.',
    );
  const exact = exactQuotient(left.literal!, right.literal!, 'plain');
  if (!exact.ok) return fail(`asset.value.${exact.error}`, exact.message);
  return exact.value.denominator === 1n
    ? toExactSummary(exact.value, fail)
    : fail('asset.value.invalid-type', 'A plain division result must be an exact integer.');
};

const resolveRemType: ScalarOpResolver = ({ left, right, l, r, fail }) => {
  if (l.unit !== 'plain' || r.unit !== 'plain' || !l.integral || !r.integral)
    return fail('asset.value.invalid-operator', 'Remainder requires exact integer plain operands.');
  return left.literal && right.literal && right.literal.numerator !== 0n
    ? resolveExactBinary('%', left.literal, right.literal, fail)
    : { type: 'integer' };
};

const SCALAR_OP_TYPE: Readonly<Record<string, ScalarOpResolver>> = {
  '+': resolveAddSubType,
  '-': resolveAddSubType,
  '*': resolveMulType,
  '/': resolveDivisionType,
  '%': resolveRemType,
};

const resolveComparisonType = (
  op: ProgramBinaryOperator,
  left: AssetExpressionType,
  right: AssetExpressionType,
  l: ScalarInfo | null,
  r: ScalarInfo | null,
  fail: FailFn,
): TypedSummary | null => {
  const eq = op === '==' || op === '!=';
  const ok =
    l && r ? l.unit === r.unit : eq && (typeCompatible(left, right) || typeCompatible(right, left));
  return ok
    ? { type: 'bool' }
    : fail(
        'asset.value.type-mismatch',
        'Comparison operands must have compatible numeric or equality types.',
      );
};

const resolveVectorBinaryType = (
  op: ProgramBinaryOperator,
  left: AssetExpressionType,
  right: AssetExpressionType,
  l: ScalarInfo | null,
  r: ScalarInfo | null,
  fail: FailFn,
): TypedSummary | null | undefined => {
  const [lv, rv] = [assetVectorDescriptor(left), assetVectorDescriptor(right)];
  if ((op === '+' || op === '-') && lv && rv)
    return lv.arity === rv.arity && lv.component === rv.component
      ? { type: lv.type }
      : fail('asset.value.unit-mismatch', 'Vector operands must have the same shape and unit.');
  if ((op === '*' || op === '/') && (lv || rv)) {
    const scalar = lv ? r : l;
    return scalar && (scalar.unit === 'plain' || scalar.unit === 'ratio') && (op !== '/' || lv)
      ? { type: (lv ?? rv)!.type }
      : fail(
          'asset.value.invalid-operator',
          'Vector scaling requires a plain or ratio scalar operand.',
        );
  }
  return undefined;
};

const resolveBinaryType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  out: AssetValueDiagnostic[],
): TypedSummary | null => {
  const fail: FailFn = (code, message) => pushDiag(out, code, message, span);
  const [l, r] = [scalarInfo(left.type), scalarInfo(right.type)];
  if (COMPARISON_OPS.has(op)) return resolveComparisonType(op, left.type, right.type, l, r, fail);
  const vector = resolveVectorBinaryType(op, left.type, right.type, l, r, fail);
  if (vector !== undefined) return vector;
  const scalarOp = Object.hasOwn(SCALAR_OP_TYPE, op) ? SCALAR_OP_TYPE[op] : undefined;
  return l && r && scalarOp
    ? scalarOp({ op, left, right, l, r, fail })
    : fail(
        'asset.value.invalid-operator',
        `Operator "${op}" is not valid for these operand types.`,
      );
};

const resolveVectorExprType = (
  children: readonly NodeSummary[],
  message: string,
  span: SourceSpan,
  out: AssetValueDiagnostic[],
): AssetVectorValueType | null => {
  const comps = children.map((c) => scalarInfo(c.type)?.type ?? null);
  const comp =
    (children.length === 2 || children.length === 3 || children.length === 4) &&
    !comps.includes(null)
      ? sharedVecComp(comps as ScalarExprType[])
      : null;
  return (
    (comp ? vectorType(children.length, comp) : null) ??
    pushDiag(out, 'asset.value.invalid-vector', message, span)
  );
};

const resolveCallType = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  children: readonly NodeSummary[],
  out: AssetValueDiagnostic[],
): TypedSummary | null => {
  const fail: FailFn = (code, message) => pushDiag(out, code, message, expr.span);
  if (Object.hasOwn(DESIGN_SIGNATURES, expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name]!;
    return children.length === inputs.length && children.every((c, i) => c.type === inputs[i])
      ? { type }
      : fail('asset.value.invalid-call', `${expr.name} requires (${inputs.join(', ')}).`);
  }
  const vecArity = VECTOR_CALL_ARITY.get(expr.name);
  if (vecArity !== undefined) {
    if (children.length !== vecArity)
      return fail(
        'asset.value.invalid-call',
        `${expr.name} requires exactly ${vecArity} arguments.`,
      );
    const type = resolveVectorExprType(
      children,
      'Vector arguments must be numeric with one shared unit.',
      expr.span,
      out,
    );
    return type ? { type } : null;
  }
  if (!Object.hasOwn(NUMERIC_CALL_BOUNDS, expr.name))
    return fail('asset.value.unknown-call', `Unknown expression function "${expr.name}".`);
  const [min, max] = NUMERIC_CALL_BOUNDS[expr.name as keyof typeof NUMERIC_CALL_BOUNDS];
  if (children.length < min || children.length > max)
    return fail('asset.value.invalid-call', `${expr.name} received an invalid argument count.`);
  const first = scalarInfo(children[0]!.type);
  if (!first || children.some((c) => scalarInfo(c.type)?.unit !== first.unit))
    return fail(
      'asset.value.unit-mismatch',
      `${expr.name} arguments must use one shared numeric unit.`,
    );
  if (first.unit !== 'plain') return { type: first.type };
  if (children.every((c) => c.literal !== undefined)) {
    const res = evalDesignBuiltin(
      expr.name,
      children.map((c) => toDesignNumber(c.literal!)),
    );
    if (!res.ok) return fail(`asset.value.${res.error}`, res.message);
    if (res.value.kind === 'number') return toExactSummary(res.value, fail);
  }
  return { type: children.every((c) => scalarInfo(c.type)?.integral) ? 'integer' : 'plain' };
};

// ── Unified single-pass walker ───────────────────────────────────────────────────────────────

interface WalkContext {
  readonly typeEnv?: AssetExpressionTypeEnvironment;
  readonly valueEnv?: ValueEnv;
  readonly literalUnit: 'plain' | 'ratio';
  readonly diagnostics: AssetValueDiagnostic[];
  readonly results: Map<ProgramExpr, Map<string, NodeSummary>>;
  readonly failed: Map<ProgramExpr, Set<string>>;
  readonly active: Map<ProgramExpr, Set<string>>;
}

interface WalkFrame {
  readonly expression: ProgramExpr;
  readonly expected: Expected;
  readonly children: readonly ProgramExpr[];
  readonly expectations: Expectations;
  next: number;
}

const resolveNameLeaf = (
  c: WalkContext,
  cur: Extract<ProgramExpr, { readonly kind: 'name' }>,
  expected: Expected,
): NodeSummary | null => {
  if (!(c.valueEnv ?? c.typeEnv!).has(cur.value))
    return pushDiag(
      c.diagnostics,
      'asset.value.unknown-name',
      `Unknown expression name "${cur.value}".`,
      cur.span,
    );
  const value = c.valueEnv?.get(cur.value);
  const type = value ? value.type : c.typeEnv!.get(cur.value);
  if (type === undefined || (!value && !isClosedType(type)))
    return pushDiag(
      c.diagnostics,
      'asset.value.invalid-environment',
      `Expression name "${cur.value}" has an invalid closed type.`,
      cur.span,
    );
  if (!fitsExpected(type, expected, cur.span, c.diagnostics)) return null;
  return value ? { type, value } : { type };
};

const resolveLeaf = (
  c: WalkContext,
  cur: ProgramExpr,
  expected: Expected,
): NodeSummary | null | undefined => {
  if (cur.kind === 'number')
    return resolveNumberNode(cur, expected, c.literalUnit, c.valueEnv !== undefined, c.diagnostics);
  if (cur.kind === 'name') return resolveNameLeaf(c, cur, expected);
  if (cur.kind !== 'boolean' && cur.kind !== 'color' && cur.kind !== 'string') return undefined;
  if (
    cur.kind === 'color' &&
    (typeof cur.value !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(cur.value))
  )
    return pushDiag(
      c.diagnostics,
      'asset.value.invalid-type',
      'Color literal must be a six-digit hexadecimal value.',
      cur.span,
    );
  const type = cur.kind === 'boolean' ? 'bool' : cur.kind;
  if (!fitsExpected(type, expected, cur.span, c.diagnostics)) return null;
  if (c.valueEnv === undefined) return { type };
  return {
    type,
    value:
      cur.kind === 'boolean'
        ? assetBooleanValue(cur.value)
        : cur.kind === 'color'
          ? freeze({ kind: 'color', type: 'color', value: cur.value })
          : freeze({ kind: 'string', type: 'string', value: cur.value }),
  };
};

const resolveCompoundType = (
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  out: AssetValueDiagnostic[],
): TypedSummary | null => {
  if (expr.kind === 'binary')
    return resolveBinaryType(expr.operator, expr.span, children[0]!, children[1]!, out);
  if (expr.kind === 'unary') {
    const info = scalarInfo(children[0]!.type);
    if (!info)
      return pushDiag(
        out,
        'asset.value.invalid-operator',
        'Unary operators require a numeric operand.',
        expr.span,
      );
    if (!children[0]!.literal) return { type: info.type };
    const res = exactUnary(expr.operator, children[0]!.literal);
    return res.ok
      ? { type: info.type, literal: res.value }
      : pushDiag(out, res.code, res.message, expr.span);
  }
  if (expr.kind === 'member') {
    const info = assetVectorDescriptor(children[0]!.type);
    const index = MEMBER_INDEX.get(expr.member);
    return info && index !== undefined && index < info.arity
      ? { type: info.component }
      : pushDiag(
          out,
          'asset.value.invalid-member',
          'Vector member access requires a valid vector component.',
          expr.span,
        );
  }
  if (expr.kind === 'vector') {
    const type = resolveVectorExprType(
      children,
      'Vector components must be numeric with one shared unit.',
      expr.span,
      out,
    );
    return type ? { type } : null;
  }
  return expr.kind === 'call' ? resolveCallType(expr, children, out) : null;
};

const evalCompoundNode = (
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  type: AssetExpressionType,
): OpResult<ExprValue> => {
  switch (expr.kind) {
    case 'unary':
      return evalUnary(expr.operator, children[0]!.value!);
    case 'binary':
      return evalBinary(expr.operator, children[0]!.value!, children[1]!.value!);
    case 'call':
      return evalCall(
        expr.name,
        children.map((ch) => ch.value!),
      );
    case 'member':
      return {
        ok: true,
        value: (children[0]!.value as AssetVectorValue).values[MEMBER_INDEX.get(expr.member)!]!,
      };
    default:
      return {
        ok: true,
        value: assetVectorValue(
          children.map((ch) => ch.value as AssetNumberValue),
          type as AssetVectorValueType,
        ),
      };
  }
};

const resolveCompound = (
  c: WalkContext,
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  expected: Expected,
): NodeSummary | null => {
  const resolved = resolveCompoundType(expr, children, c.diagnostics);
  if (!resolved || !fitsExpected(resolved.type, expected, expr.span, c.diagnostics)) return null;
  const { type, literal } = resolved;
  const promote = c.literalUnit === 'ratio' && expected === undefined && type === 'integer';
  const promotedLiteral =
    promote && literal
      ? assetExactNumber(literal.numerator, literal.denominator, 'ratio')
      : literal;
  const exactMeta = promotedLiteral ? { literal: promotedLiteral } : {};
  if (c.valueEnv === undefined) return { type: promote ? 'ratio' : type, ...exactMeta };
  const evaluated = evalCompoundNode(expr, children, type);
  if (!evaluated.ok) return pushDiag(c.diagnostics, evaluated.code, evaluated.message, expr.span);
  const val = evaluated.value;
  if (promote && val.kind === 'number')
    return {
      type: 'ratio',
      ...exactMeta,
      value: assetNumberValue(
        assetExactNumber(val.value.numerator, val.value.denominator, 'ratio'),
      ),
    };
  return { type, ...exactMeta, value: val };
};

const recordResult = (
  c: WalkContext,
  node: ProgramExpr,
  key: string,
  value: NodeSummary | null,
): void => {
  if (value === null) {
    let s = c.failed.get(node);
    if (!s) c.failed.set(node, (s = new Set()));
    s.add(key);
    return;
  }
  let m = c.results.get(node);
  if (!m) c.results.set(node, (m = new Map()));
  m.set(key, value);
};

const enterNode = (
  c: WalkContext,
  expression: ProgramExpr,
  expected: Expected,
): WalkFrame | null => {
  const key = expected ?? '';
  if (c.results.get(expression)?.has(key) || c.failed.get(expression)?.has(key)) return null;
  let activeKeys = c.active.get(expression);
  if (activeKeys?.has(key)) {
    pushDiag(
      c.diagnostics,
      'asset.value.expression-cycle',
      'Expression graph contains a cycle.',
      expression.span,
    );
    recordResult(c, expression, key, null);
    return null;
  }
  const leaf = resolveLeaf(c, expression, expected);
  if (leaf !== undefined) {
    recordResult(c, expression, key, leaf);
    return null;
  }
  if (!activeKeys) c.active.set(expression, (activeKeys = new Set()));
  activeKeys.add(key);
  return {
    expression,
    expected,
    children: exprChildren(expression),
    expectations: expectedChildren(expression, expected, c.literalUnit),
    next: 0,
  };
};

const expectedAt = (ex: Expectations, i: number): Expected => (typeof ex === 'object' ? ex[i] : ex);

const finishFrame = (c: WalkContext, p: WalkFrame): void => {
  const key = p.expected ?? '';
  if (c.failed.get(p.expression)?.has(key)) return;
  c.active.get(p.expression)?.delete(key);
  const summaries = p.children.map((ch, i) =>
    c.results.get(ch)?.get(expectedAt(p.expectations, i) ?? ''),
  );
  if (summaries.includes(undefined)) return recordResult(c, p.expression, key, null);
  recordResult(
    c,
    p.expression,
    key,
    resolveCompound(c, p.expression, summaries as NodeSummary[], p.expected),
  );
};

const runAssetExpression = <T>(
  root: ProgramExpr,
  context: Pick<WalkContext, 'typeEnv' | 'valueEnv' | 'literalUnit'>,
  rootExpected: AssetExpectedType | undefined,
  extract: (summary: NodeSummary | undefined) => T | undefined,
  fallbackMessage: string,
): AssetValueResult<T> => {
  const c: WalkContext = {
    ...context,
    diagnostics: [],
    results: new Map(),
    failed: new Map(),
    active: new Map(),
  };
  const pending: WalkFrame[] = [];
  let [expression, expected, visited]: [ProgramExpr, Expected, number] = [root, rootExpected, 0];
  let summary: NodeSummary | undefined;
  while (true) {
    if (++visited > MAX_EXPRESSION_NODES) {
      pushDiag(
        c.diagnostics,
        'asset.value.expression-limit',
        'Expression exceeds the compiler node budget.',
        expression.span,
      );
      break;
    }
    const frame = enterNode(c, expression, expected);
    if (frame !== null) pending.push(frame);
    while (pending.length > 0) {
      const parent = pending[pending.length - 1]!;
      if (parent.next < parent.children.length) {
        expression = parent.children[parent.next]!;
        expected = expectedAt(parent.expectations, parent.next++);
        break;
      }
      finishFrame(c, pending.pop()!);
    }
    if (pending.length === 0) {
      summary = c.results.get(root)?.get(rootExpected ?? '');
      break;
    }
  }
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  const value = extract(summary);
  return value === undefined
    ? freeze({
        ok: false,
        diagnostics: freeze([
          freeze({ code: 'asset.value.invalid-type', message: fallbackMessage, span: root.span }),
        ]),
      })
    : freeze({ ok: true, value });
};

export const checkAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionTypeEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetValueResult<AssetExpressionType> =>
  runAssetExpression(
    expression,
    { typeEnv: environment, literalUnit },
    expected,
    (s) => s?.type,
    'Expression could not be typed.',
  );

export const evaluateAssetExpression = (
  expression: ProgramExpr,
  environment: ValueEnv,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetExpressionEvaluationResult =>
  runAssetExpression(
    expression,
    { valueEnv: environment, literalUnit },
    expected,
    (s) => (s && s.type !== 'plain' && s.value && s.value.kind !== 'exact' ? s.value : undefined),
    'Expression could not be evaluated.',
  );
