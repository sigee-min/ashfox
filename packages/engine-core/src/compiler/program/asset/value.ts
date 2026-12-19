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
type OpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AssetValueDiagnosticCode; readonly message: string };
type NodeSummary = Readonly<{
  type: AssetExpressionType;
  literal?: AssetExactNumber;
  value?: AssetValue;
}>;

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

const MAX_EXPRESSION_NODES = 16384;
const MAX_SAFE_BIG = BigInt(MAX_SAFE);
const SCALAR_UNITS = new Set<ProgramUnit>(['plain', 'unit', 'texel', 'degree', 'second', 'ratio']);
const COMPARISON_OPS = new Set<ProgramBinaryOperator>(['==', '!=', '<', '<=', '>', '>=']);
const ARITHMETIC_OPS = new Set<ProgramBinaryOperator>(['+', '-', '*', '/', '%']);
const NUMERIC_CALL_BOUNDS: Readonly<
  Record<'abs' | 'clamp' | 'min' | 'max', readonly [number, number]>
> = {
  abs: [1, 1],
  clamp: [3, 3],
  min: [1, Infinity],
  max: [1, Infinity],
};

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

const mirrorSig = {
  inputs: ['vec3<unit>', 'unit'] as const,
  type: 'vec3<unit>' as const,
  contextual: true,
};
const DESIGN_SIGNATURES = {
  texels: { inputs: ['unit', 'integer'] as const, type: 'texel' as const, contextual: false },
  mirror_x: mirrorSig,
  mirror_y: mirrorSig,
  mirror_z: mirrorSig,
  box_origin: {
    inputs: ['vec3<unit>', 'vec3<unit>', 'vec3<ratio>'] as const,
    type: 'vec3<unit>' as const,
    contextual: true,
  },
} as const;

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
  for (let i = 1; i < values.length; i += 1) {
    const info = scalarInfo(values[i]!);
    if (!info || info.unit !== comp || info.type === 'integer' || info.type === 'plain')
      return null;
  }
  return comp;
};

export const safeExactQuotient = ({ numerator, denominator }: AssetExactNumber): number | null =>
  denominator > 0n &&
  denominator <= MAX_SAFE_BIG &&
  numerator >= -MAX_SAFE_BIG &&
  numerator <= MAX_SAFE_BIG
    ? Number(numerator) / Number(denominator)
    : null;

const isExactShape = (v: AssetExactNumber | undefined): v is AssetExactNumber =>
  Boolean(v) &&
  typeof v === 'object' &&
  typeof v.numerator === 'bigint' &&
  typeof v.denominator === 'bigint' &&
  SCALAR_UNITS.has(v.unit);

export const assetExactNumber = (
  numerator: bigint,
  denominator: bigint,
  unit: AssetScalarUnit,
): AssetExactNumber => {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint' || !SCALAR_UNITS.has(unit))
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

const valueFromExact = (v: AssetExactNumber): AssetNumberValue | null =>
  isExactShape(v) &&
  v.denominator > 0n &&
  isExactWithinBudget(v.numerator, v.denominator) &&
  (v.unit !== 'plain' || v.denominator === 1n)
    ? assetNumberValue(v)
    : null;

const pushDiag = (
  out: AssetValueDiagnostic[],
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): null => {
  out.push(freeze({ code, message, span }));
  return null;
};

const opErr = (code: AssetValueDiagnosticCode, message: string): OpResult<never> => ({
  ok: false,
  code,
  message,
});

const exactErr = (error: ExactErrorCode, message: string): OpResult<never> =>
  opErr(`asset.value.${error}`, message);

const fitsExpected = (
  actual: AssetExpressionType,
  expected: AssetExpressionType | undefined,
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

type Expected = AssetExpressionType | undefined;
type Expectations = Expected | readonly Expected[];

const vectorArity = (expr: ProgramExpr): number | null =>
  expr.kind === 'vector'
    ? expr.values.length
    : expr.kind === 'call' && (expr.name === 'vec2' || expr.name === 'vec3')
      ? expr.name === 'vec2'
        ? 2
        : 3
      : null;

const expectedComponent = (expected: Expected, arity: number): ScalarExprType | undefined => {
  const info = expected ? assetVectorDescriptor(expected) : null;
  return info?.arity === arity ? info.component : undefined;
};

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
  const la = vectorArity(expr.left);
  const ra = vectorArity(expr.right);
  if (la !== null && ra === null) return [expected, undefined];
  return ra !== null && la === null ? [undefined, expected] : undefined;
};

const expectedCallChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (Object.hasOwn(DESIGN_SIGNATURES, expr.name)) {
    const { contextual, inputs } = DESIGN_SIGNATURES[expr.name as keyof typeof DESIGN_SIGNATURES];
    if (contextual) return inputs;
    return literalUnit === 'ratio'
      ? inputs.map((t) => (t === 'integer' ? t : undefined))
      : undefined;
  }
  if (expr.name === 'vec2' || expr.name === 'vec3')
    return expectedComponent(expected, expr.name === 'vec2' ? 2 : 3);
  return expected && scalarInfo(expected) ? expected : undefined;
};

const expectedChildren = (
  expr: ProgramExpr,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (expr.kind === 'unary') return expected && scalarInfo(expected) ? expected : undefined;
  if (expr.kind === 'vector') return expectedComponent(expected, expr.values.length);
  if (expr.kind === 'binary') return expectedBinaryChildren(expr, expected, literalUnit);
  if (expr.kind === 'call') return expectedCallChildren(expr, expected, literalUnit);
  if (expr.kind !== 'member') return undefined;
  const arity = vectorArity(expr.object);
  const comp = expected ? vecCompUnit(scalarInfo(expected)?.unit ?? 'plain') : null;
  return arity !== null && comp !== null ? (vectorType(arity, comp) ?? undefined) : undefined;
};

// ── Type resolution ──────────────────────────────────────────────────────────────────────────

const validateNumberLiteral = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  out: AssetValueDiagnostic[],
): AssetExactNumber | null => {
  if (!isExactShape(expr) || expr.denominator === 0n)
    return pushDiag(
      out,
      'asset.value.invalid-number',
      'Numeric literal has an invalid exact shape or unit.',
      expr.span,
    );
  if (!isExactWithinBudget(expr.numerator, expr.denominator))
    return pushDiag(
      out,
      'asset.value.rational-limit',
      'Numeric literal exceeds the exact arithmetic budget.',
      expr.span,
    );
  try {
    return assetExactNumber(expr.numerator, expr.denominator, expr.unit);
  } catch (err) {
    return err instanceof AssetValueNumericLimitError
      ? pushDiag(
          out,
          'asset.value.rational-limit',
          'Numeric literal exceeds the exact arithmetic budget.',
          expr.span,
        )
      : pushDiag(
          out,
          'asset.value.invalid-number',
          'Numeric literal has an invalid exact shape or unit.',
          expr.span,
        );
  }
};

const coerceNumberExpected = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  initial: AssetExactNumber,
  effExpected: Expected,
  out: AssetValueDiagnostic[],
): { readonly exact: AssetExactNumber; readonly type: ScalarExprType } | null => {
  if (effExpected === undefined)
    return {
      exact: initial,
      type:
        initial.unit === 'plain'
          ? initial.denominator === 1n
            ? 'integer'
            : 'plain'
          : initial.unit,
    };
  const info = scalarInfo(effExpected);
  if (!info)
    return pushDiag(
      out,
      'asset.value.type-mismatch',
      'A scalar literal cannot satisfy a vector or aggregate type.',
      expr.span,
    );
  if (initial.unit === 'plain' && expr.rawUnit === '' && info.unit !== 'plain')
    return {
      exact: assetExactNumber(initial.numerator, initial.denominator, info.unit),
      type: info.type,
    };
  if (initial.unit === info.unit && (!info.integral || initial.denominator === 1n))
    return { exact: initial, type: info.type };
  return pushDiag(
    out,
    'asset.value.unit-mismatch',
    `Numeric literal unit does not satisfy expected type "${effExpected}".`,
    expr.span,
  );
};

const resolveNumberNode = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
  evalMode: boolean,
  out: AssetValueDiagnostic[],
): NodeSummary | null => {
  const initial = validateNumberLiteral(expr, out);
  if (!initial) return null;
  const effExpected =
    literalUnit === 'ratio' && expected === 'integer' && expr.unit !== 'plain'
      ? undefined
      : expected === undefined && expr.unit === 'plain' && literalUnit === 'ratio'
        ? 'ratio'
        : expected;
  const resolved = coerceNumberExpected(expr, initial, effExpected, out);
  if (!resolved) return null;
  if (!evalMode) return { type: resolved.type, literal: resolved.exact };
  const value = valueFromExact(resolved.exact);
  return value
    ? { type: resolved.type, literal: resolved.exact, value }
    : pushDiag(
        out,
        'asset.value.invalid-type',
        'Numeric node is outside the closed value ABI.',
        expr.span,
      );
};

const resolveScalarDivisionType = (
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  l: ScalarInfo,
  r: ScalarInfo,
  out: AssetValueDiagnostic[],
): ScalarExprType | null => {
  if (r.unit !== 'plain' && r.unit !== 'ratio' && l.unit !== r.unit)
    return pushDiag(
      out,
      'asset.value.unit-mismatch',
      'Division requires a plain divisor or matching units.',
      span,
    );
  if (l.unit === 'plain' && r.unit === 'ratio') return 'ratio';
  if (r.unit !== l.unit || l.unit === 'ratio') return l.type;
  if (!left.literal || !right.literal || right.literal.numerator === 0n)
    return pushDiag(
      out,
      'asset.value.invalid-type',
      'A plain division result requires an exact integral result or dimensional context.',
      span,
    );
  const exact = exactQuotient(left.literal, right.literal, 'plain');
  if (!exact.ok) return pushDiag(out, `asset.value.${exact.error}`, exact.message, span);
  return exact.value.denominator === 1n
    ? 'integer'
    : pushDiag(
        out,
        'asset.value.invalid-type',
        'A plain division result must be an exact integer.',
        span,
      );
};

const resolveScalarOpType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  l: ScalarInfo,
  r: ScalarInfo,
  out: AssetValueDiagnostic[],
): ScalarExprType | null => {
  if (op === '+' || op === '-') {
    if (l.unit !== r.unit)
      return pushDiag(
        out,
        'asset.value.unit-mismatch',
        'Arithmetic operands must use compatible units.',
        span,
      );
    return l.unit === 'plain' && l.integral && r.integral ? 'integer' : l.unit;
  }
  if (op === '*') {
    const unit = mulUnit(l.unit, r.unit);
    if (!unit)
      return pushDiag(
        out,
        'asset.value.invalid-operator',
        'Multiplication may have at most one dimensional operand.',
        span,
      );
    return unit === 'plain' ? r.type : unit;
  }
  if (op === '/') return resolveScalarDivisionType(span, left, right, l, r, out);
  if (l.unit === 'plain' && r.unit === 'plain' && l.integral && r.integral) return 'integer';
  return pushDiag(
    out,
    'asset.value.invalid-operator',
    'Remainder requires exact integer plain operands.',
    span,
  );
};

const resolveComparisonType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  out: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  const [l, r] = [scalarInfo(left.type), scalarInfo(right.type)];
  const eq = op === '==' || op === '!=';
  const ok =
    l && r
      ? l.unit === r.unit
      : eq && (typeCompatible(left.type, right.type) || typeCompatible(right.type, left.type));
  return ok && (eq || (l && r))
    ? 'bool'
    : pushDiag(
        out,
        'asset.value.type-mismatch',
        'Comparison operands must have compatible numeric or equality types.',
        span,
      );
};

const resolveVectorBinaryType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  lv: VectorInfo | null,
  rv: VectorInfo | null,
  out: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  if ((op === '+' || op === '-') && lv && rv) {
    return lv.arity === rv.arity && lv.component === rv.component
      ? lv.type
      : pushDiag(
          out,
          'asset.value.unit-mismatch',
          'Vector operands must have the same shape and unit.',
          span,
        );
  }
  const scalar = lv ? scalarInfo(right.type) : scalarInfo(left.type);
  return scalar && (scalar.unit === 'plain' || scalar.unit === 'ratio') && (op !== '/' || lv)
    ? (lv ?? rv)!.type
    : pushDiag(
        out,
        'asset.value.invalid-operator',
        'Vector scaling requires a plain or ratio scalar operand.',
        span,
      );
};

const resolveBinaryType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  out: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  if (COMPARISON_OPS.has(op)) return resolveComparisonType(op, span, left, right, out);
  const [lv, rv] = [assetVectorDescriptor(left.type), assetVectorDescriptor(right.type)];
  if (((op === '+' || op === '-') && lv && rv) || ((op === '*' || op === '/') && (lv || rv)))
    return resolveVectorBinaryType(op, span, left, right, lv, rv, out);
  const [l, r] = [scalarInfo(left.type), scalarInfo(right.type)];
  if (!l || !r || !ARITHMETIC_OPS.has(op))
    return pushDiag(
      out,
      'asset.value.invalid-operator',
      `Operator "${op}" is not valid for these operand types.`,
      span,
    );
  return resolveScalarOpType(op, span, left, right, l, r, out);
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
): AssetExpressionType | null => {
  if (Object.hasOwn(DESIGN_SIGNATURES, expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name as keyof typeof DESIGN_SIGNATURES];
    return children.length === inputs.length && children.every((c, i) => c.type === inputs[i])
      ? type
      : pushDiag(
          out,
          'asset.value.invalid-call',
          `${expr.name} requires (${inputs.join(', ')}).`,
          expr.span,
        );
  }
  if (expr.name === 'vec2' || expr.name === 'vec3') {
    const arity = expr.name === 'vec2' ? 2 : 3;
    return children.length !== arity
      ? pushDiag(
          out,
          'asset.value.invalid-call',
          `${expr.name} requires exactly ${arity} arguments.`,
          expr.span,
        )
      : resolveVectorExprType(
          children,
          'Vector arguments must be numeric with one shared unit.',
          expr.span,
          out,
        );
  }
  if (!Object.hasOwn(NUMERIC_CALL_BOUNDS, expr.name))
    return pushDiag(
      out,
      'asset.value.unknown-call',
      `Unknown expression function "${expr.name}".`,
      expr.span,
    );
  const [min, max] = NUMERIC_CALL_BOUNDS[expr.name as keyof typeof NUMERIC_CALL_BOUNDS];
  if (children.length < min || children.length > max)
    return pushDiag(
      out,
      'asset.value.invalid-call',
      `${expr.name} received an invalid argument count.`,
      expr.span,
    );
  const first = scalarInfo(children[0]!.type);
  return !first || children.some((c) => scalarInfo(c.type)?.unit !== first.unit)
    ? pushDiag(
        out,
        'asset.value.unit-mismatch',
        `${expr.name} arguments must use one shared numeric unit.`,
        expr.span,
      )
    : first.type;
};

// ── Evaluation ───────────────────────────────────────────────────────────────────────────────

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

const evalComparison = (
  op: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
  if (left.kind === 'number' && right.kind === 'number') {
    const res = exactScalarBinary(op, left.value, right.value);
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
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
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

const evalBinary = (
  op: ProgramBinaryOperator,
  left: AssetValue,
  right: AssetValue,
): OpResult<AssetValue> => {
  if (COMPARISON_OPS.has(op)) return evalComparison(op, left, right);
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
  return evalVectorBinary(op, left, right);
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
  const unit = v.unit as AssetScalarUnit;
  if (!SCALAR_UNITS.has(unit))
    return opErr('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');
  const num = valueFromExact({ numerator: v.numerator, denominator: v.denominator, unit });
  return num
    ? { ok: true, value: num }
    : opErr('asset.value.invalid-type', 'Plain arithmetic must produce an exact integer.');
};

const evalCall = (name: string, args: readonly AssetValue[]): OpResult<AssetValue> => {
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

const evalCompoundValue = (
  expr: ProgramExpr,
  type: AssetExpressionType,
  children: readonly AssetValue[],
): OpResult<AssetValue> => {
  if (expr.kind === 'unary') {
    const op = children[0] as AssetNumberValue;
    try {
      const exact =
        expr.operator === '+'
          ? op.value
          : assetExactNumber(-op.value.numerator, op.value.denominator, op.value.unit);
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
  }
  if (expr.kind === 'binary') return evalBinary(expr.operator, children[0]!, children[1]!);
  if (expr.kind === 'call') return evalCall(expr.name, children);
  if (expr.kind === 'member')
    return {
      ok: true,
      value: (children[0] as AssetVectorValue).values[
        expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2
      ]!,
    };
  return {
    ok: true,
    value: assetVectorValue(children as AssetNumberValue[], type as AssetVectorValueType),
  };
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

const isKnownType = (type: AssetExpressionType): boolean =>
  type === 'bool' ||
  type === 'color' ||
  type === 'string' ||
  VECTOR_SHAPES_BY_TYPE.has(type) ||
  Object.hasOwn(SCALAR_INFOS, type);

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
  if (c.valueEnv !== undefined) {
    const value = c.valueEnv.get(cur.value)!;
    return fitsExpected(value.type, expected, cur.span, c.diagnostics)
      ? { type: value.type, value }
      : null;
  }
  const type = c.typeEnv!.get(cur.value);
  if (type === undefined || !isKnownType(type))
    return pushDiag(
      c.diagnostics,
      'asset.value.invalid-environment',
      `Expression name "${cur.value}" has an invalid closed type.`,
      cur.span,
    );
  return fitsExpected(type, expected, cur.span, c.diagnostics) ? { type } : null;
};

const resolveLeaf = (
  c: WalkContext,
  cur: ProgramExpr,
  expected: Expected,
): NodeSummary | null | undefined => {
  if (cur.kind === 'number')
    return resolveNumberNode(cur, expected, c.literalUnit, c.valueEnv !== undefined, c.diagnostics);
  if (cur.kind === 'name') return resolveNameLeaf(c, cur, expected);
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
  if (cur.kind !== 'boolean' && cur.kind !== 'color' && cur.kind !== 'string') return undefined;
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
): AssetExpressionType | null => {
  if (expr.kind === 'binary')
    return resolveBinaryType(expr.operator, expr.span, children[0]!, children[1]!, out);
  if (expr.kind === 'unary')
    return (
      scalarInfo(children[0]!.type)?.type ??
      pushDiag(
        out,
        'asset.value.invalid-operator',
        'Unary operators require a numeric operand.',
        expr.span,
      )
    );
  if (expr.kind === 'member') {
    const info = assetVectorDescriptor(children[0]!.type);
    const index = expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2;
    return info && index < info.arity
      ? info.component
      : pushDiag(
          out,
          'asset.value.invalid-member',
          'Vector member access requires a valid vector component.',
          expr.span,
        );
  }
  if (expr.kind === 'vector')
    return resolveVectorExprType(
      children,
      'Vector components must be numeric with one shared unit.',
      expr.span,
      out,
    );
  return expr.kind === 'call' ? resolveCallType(expr, children, out) : null;
};

const resolveCompound = (
  c: WalkContext,
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  expected: Expected,
): NodeSummary | null => {
  const type = resolveCompoundType(expr, children, c.diagnostics);
  if (!type || !fitsExpected(type, expected, expr.span, c.diagnostics)) return null;
  const promote = c.literalUnit === 'ratio' && expected === undefined && type === 'integer';
  if (c.valueEnv === undefined) return { type: promote ? 'ratio' : type };
  const evaluated = evalCompoundValue(
    expr,
    type,
    children.map((ch) => ch.value!),
  );
  if (!evaluated.ok) return pushDiag(c.diagnostics, evaluated.code, evaluated.message, expr.span);
  const val = evaluated.value;
  if (promote && val.kind === 'number')
    return {
      type: 'ratio',
      value: assetNumberValue(
        assetExactNumber(val.value.numerator, val.value.denominator, 'ratio'),
      ),
    };
  return { type, value: val };
};

const markFailed = (c: WalkContext, node: ProgramExpr, key: string): void => {
  let s = c.failed.get(node);
  if (!s) c.failed.set(node, (s = new Set()));
  s.add(key);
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
    markFailed(c, expression, key);
    return null;
  }
  const leaf = resolveLeaf(c, expression, expected);
  if (leaf !== undefined) {
    if (leaf === null) markFailed(c, expression, key);
    else {
      let m = c.results.get(expression);
      if (!m) c.results.set(expression, (m = new Map()));
      m.set(key, leaf);
    }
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
  if (summaries.includes(undefined)) return markFailed(c, p.expression, key);
  const out = resolveCompound(c, p.expression, summaries as NodeSummary[], p.expected);
  if (!out) markFailed(c, p.expression, key);
  else {
    let m = c.results.get(p.expression);
    if (!m) c.results.set(p.expression, (m = new Map()));
    m.set(key, out);
  }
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
    (s) => s?.value,
    'Expression could not be evaluated.',
  );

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
