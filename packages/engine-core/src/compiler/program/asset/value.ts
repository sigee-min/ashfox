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
type AssetVectorComponentType = Extract<
  ContractAssetValueType,
  'unit' | 'texel' | 'degree' | 'ratio'
>;
type AssetExpressionScalarType = AssetScalarValueType | 'plain';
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

export interface AssetNumberValue {
  readonly kind: 'number';
  readonly type: AssetScalarValueType;
  readonly value: AssetExactNumber;
}

export interface AssetBooleanValue {
  readonly kind: 'boolean';
  readonly type: 'bool';
  readonly value: boolean;
}

export interface AssetColorValue {
  readonly kind: 'color';
  readonly type: 'color';
  readonly value: string;
}

export interface AssetStringValue {
  readonly kind: 'string';
  readonly type: 'string';
  readonly value: string;
}

export interface AssetVectorValue {
  readonly kind: 'vector';
  readonly type: AssetVectorValueType;
  readonly values: readonly AssetNumberValue[];
}

export type AssetValue =
  AssetNumberValue | AssetBooleanValue | AssetColorValue | AssetStringValue | AssetVectorValue;

export type AssetExpressionTypeEnvironment = ReadonlyMap<string, AssetExpressionType>;
type AssetExpressionValueEnvironment = ReadonlyMap<string, AssetValue>;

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

export interface AssetValueDiagnostic {
  readonly code: AssetValueDiagnosticCode;
  readonly message: string;
  readonly span: SourceSpan;
}

export type AssetValueResult<T> =
  | Readonly<{ readonly ok: true; readonly value: T }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetValueDiagnostic[] }>;

export type AssetExpressionEvaluationResult = AssetValueResult<AssetValue>;

interface AssetCanonicalNumberBoundary {
  readonly minimum: number;
  readonly maximum: number;
  readonly integral: boolean;
}

type DesignCallName = keyof typeof DESIGN_SIGNATURES;
type NumericCallName = 'abs' | 'clamp' | 'min' | 'max';

interface ScalarInfo {
  readonly unit: AssetScalarUnit;
  readonly integral: boolean;
  readonly type: AssetExpressionScalarType;
}
type VectorInfo = (typeof ASSET_VECTOR_SHAPES)[number];
type OpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AssetValueDiagnosticCode; readonly message: string };

interface NodeSummary {
  readonly type: AssetExpressionType;
  readonly literal?: AssetExactNumber;
  readonly value?: AssetValue;
}

const MAX_EXPRESSION_NODES = 16384;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const SCALAR_UNITS: readonly ProgramUnit[] = [
  'plain',
  'unit',
  'texel',
  'degree',
  'second',
  'ratio',
];
const COMPARISON_OPS = new Set<ProgramBinaryOperator>(['==', '!=', '<', '<=', '>', '>=']);
const ARITHMETIC_OPS = new Set<ProgramBinaryOperator>(['+', '-', '*', '/', '%']);

const vectorShape = <
  Type extends Exclude<ContractAssetValueType, AssetScalarValueType | 'bool' | 'color' | 'string'>,
>(
  type: Type,
  arity: 2 | 3 | 4,
  component: AssetVectorComponentType,
) => freeze({ kind: 'vector' as const, arity, component, type });

const ASSET_VECTOR_SHAPES = freeze([
  vectorShape('vec2<unit>', 2, 'unit'),
  vectorShape('vec2<ratio>', 2, 'ratio'),
  vectorShape('vec2<texel>', 2, 'texel'),
  vectorShape('vec3<unit>', 3, 'unit'),
  vectorShape('vec3<degree>', 3, 'degree'),
  vectorShape('vec3<ratio>', 3, 'ratio'),
  vectorShape('texel_rect', 4, 'texel'),
]);

const VECTOR_SHAPES_BY_TYPE: ReadonlyMap<AssetExpressionType, VectorInfo> = new Map(
  ASSET_VECTOR_SHAPES.map((shape) => [shape.type, shape]),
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

const isDesignCall = (name: string): name is DesignCallName =>
  Object.hasOwn(DESIGN_SIGNATURES, name);
const isNumericCall = (name: string): name is NumericCallName =>
  name === 'abs' || name === 'clamp' || name === 'min' || name === 'max';

const isAssetColorLiteral = (value: string): boolean =>
  typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);

const SCALAR_INFOS: Readonly<Record<AssetExpressionScalarType, ScalarInfo>> = freeze({
  integer: freeze({ unit: 'plain', integral: true, type: 'integer' }),
  plain: freeze({ unit: 'plain', integral: false, type: 'plain' }),
  unit: freeze({ unit: 'unit', integral: false, type: 'unit' }),
  texel: freeze({ unit: 'texel', integral: false, type: 'texel' }),
  degree: freeze({ unit: 'degree', integral: false, type: 'degree' }),
  second: freeze({ unit: 'second', integral: false, type: 'second' }),
  ratio: freeze({ unit: 'ratio', integral: false, type: 'ratio' }),
});

export const assetVectorDescriptor = (type: AssetExpressionType): VectorInfo | null =>
  VECTOR_SHAPES_BY_TYPE.get(type) ?? null;

const isKnownAssetType = (type: AssetExpressionType): boolean =>
  type === 'bool' ||
  type === 'color' ||
  type === 'string' ||
  VECTOR_SHAPES_BY_TYPE.has(type) ||
  Object.hasOwn(SCALAR_INFOS, type);

const assetScalarInfo = (type: AssetExpressionType): ScalarInfo | null =>
  Object.hasOwn(SCALAR_INFOS, type) ? SCALAR_INFOS[type as AssetExpressionScalarType] : null;

const assetVectorType = (
  arity: number,
  component: AssetVectorComponentType,
): AssetVectorValueType | null =>
  ASSET_VECTOR_SHAPES.find((s) => s.arity === arity && s.component === component)?.type ?? null;

const assetTypeCompatible = (actual: AssetExpressionType, expected: AssetExpressionType): boolean =>
  actual === expected || (expected === 'plain' && actual === 'integer');

const vectorComponentUnit = (unit: AssetScalarUnit): AssetVectorComponentType | null =>
  unit === 'unit' || unit === 'texel' || unit === 'degree' || unit === 'ratio' ? unit : null;

const sharedVectorComponent = (
  values: readonly AssetExpressionScalarType[],
): AssetVectorComponentType | null => {
  if (values.length === 0) return null;
  const first = assetScalarInfo(values[0]!);
  const comp = first ? vectorComponentUnit(first.unit) : null;
  if (!comp) return null;
  for (let i = 1; i < values.length; i += 1) {
    const info = assetScalarInfo(values[i]!);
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

const isValidExactBudget = (value: AssetExactNumber | undefined): value is AssetExactNumber =>
  Boolean(value) &&
  typeof value === 'object' &&
  typeof value.numerator === 'bigint' &&
  typeof value.denominator === 'bigint' &&
  SCALAR_UNITS.includes(value.unit) &&
  value.denominator > 0n &&
  isExactWithinBudget(value.numerator, value.denominator);

export const assetExactNumber = (
  numerator: bigint,
  denominator: bigint,
  unit: AssetScalarUnit,
): AssetExactNumber => {
  if (
    typeof numerator !== 'bigint' ||
    typeof denominator !== 'bigint' ||
    !SCALAR_UNITS.includes(unit)
  )
    throw new Error('Exact number has an invalid numeric shape or unit.');
  if (denominator === 0n) throw new Error('Exact number denominator cannot be zero.');
  const res = exactNumber(numerator, denominator, unit);
  if (!res.ok) {
    if (res.error === 'rational-limit') throw new AssetValueNumericLimitError();
    throw new Error('Exact number has an invalid numeric shape or unit.');
  }
  return freeze({ numerator: res.value.numerator, denominator: res.value.denominator, unit });
};

export const assetNumberValue = (value: AssetExactNumber): AssetNumberValue => {
  if (!isValidExactBudget(value))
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

const assetColorValue = (value: string): AssetColorValue =>
  freeze({ kind: 'color', type: 'color', value });

export const assetVectorValue = (
  values: readonly AssetNumberValue[],
  type: AssetVectorValueType,
): AssetVectorValue => {
  const info = assetVectorDescriptor(type);
  if (!info || values.length !== info.arity) throw new Error('Vector value has an invalid shape.');
  const entries = values.map((entry) => {
    if (entry.type !== info.component) throw new Error('Vector value has an invalid component.');
    return assetNumberValue(
      assetExactNumber(entry.value.numerator, entry.value.denominator, entry.value.unit),
    );
  });
  return freeze({ kind: 'vector', type, values: freeze(entries) });
};

const valueFromExact = (value: AssetExactNumber): AssetNumberValue | null =>
  isValidExactBudget(value) && (value.unit !== 'plain' || value.denominator === 1n)
    ? assetNumberValue(value)
    : null;

const diag = (
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): AssetValueDiagnostic => freeze({ code, message, span });

const pushDiag = (
  diagnostics: AssetValueDiagnostic[],
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): null => {
  diagnostics.push(diag(code, message, span));
  return null;
};

const failOne = <T>(
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): AssetValueResult<T> => freeze({ ok: false, diagnostics: freeze([diag(code, message, span)]) });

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
  diagnostics: AssetValueDiagnostic[],
): boolean => {
  if (expected === undefined || assetTypeCompatible(actual, expected)) return true;
  pushDiag(
    diagnostics,
    'asset.value.type-mismatch',
    `Expression type "${actual}" does not satisfy expected type "${expected}".`,
    span,
  );
  return false;
};

export const exprChildren = (expression: ProgramExpr): readonly ProgramExpr[] => {
  switch (expression.kind) {
    case 'unary':
      return [expression.operand];
    case 'binary':
      return [expression.left, expression.right];
    case 'member':
      return [expression.object];
    case 'vector':
      return Array.isArray(expression.values) ? expression.values : [];
    case 'call':
      return Array.isArray(expression.args) ? expression.args : [];
    default:
      return [];
  }
};

export const dottedExprName = (expr: ProgramExpr): string | null => {
  if (expr.kind === 'name') return expr.value;
  if (expr.kind !== 'member') return null;
  const obj = dottedExprName(expr.object);
  return obj === null ? null : `${obj}.${expr.member}`;
};

type Expected = AssetExpressionType | undefined;
type Expectations = Expected | readonly Expected[];

const expectedAt = (expectations: Expectations, index: number): Expected =>
  typeof expectations === 'object' ? expectations[index] : expectations;

const vectorArity = (expr: ProgramExpr): number | null => {
  if (expr.kind === 'vector') return expr.values.length;
  if (expr.kind === 'call' && (expr.name === 'vec2' || expr.name === 'vec3'))
    return expr.name === 'vec2' ? 2 : 3;
  return null;
};

const expectedComponent = (
  expected: Expected,
  arity: number,
): AssetExpressionScalarType | undefined => {
  const info = expected ? assetVectorDescriptor(expected) : null;
  return info && info.arity === arity ? info.component : undefined;
};

const expectedVectorScale = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: Expected,
): Expectations => {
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

const expectedBinaryChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (literalUnit === 'ratio' && (expr.operator === '%' || expected === 'integer'))
    return 'integer';
  if (expr.operator === '+' || expr.operator === '-') return expected;
  if (expr.operator === '/' && expected && (assetScalarInfo(expected)?.unit ?? 'plain') !== 'plain')
    return [expected, undefined];
  return expectedVectorScale(expr, expected);
};

const expectedCallChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (isDesignCall(expr.name)) {
    const { contextual, inputs } = DESIGN_SIGNATURES[expr.name];
    if (contextual) return inputs;
    return literalUnit === 'ratio'
      ? inputs.map((t) => (t === 'integer' ? t : undefined))
      : undefined;
  }
  if (expr.name === 'vec2' || expr.name === 'vec3')
    return expectedComponent(expected, expr.name === 'vec2' ? 2 : 3);
  return expected && assetScalarInfo(expected) ? expected : undefined;
};

const expectedMemberChildren = (object: ProgramExpr, expected: Expected): Expectations => {
  const arity = vectorArity(object);
  const comp = expected ? vectorComponentUnit(assetScalarInfo(expected)?.unit ?? 'plain') : null;
  return arity !== null && comp !== null ? (assetVectorType(arity, comp) ?? undefined) : undefined;
};

const expectedChildren = (
  expr: ProgramExpr,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (expr.kind === 'unary') return expected && assetScalarInfo(expected) ? expected : undefined;
  if (expr.kind === 'member') return expectedMemberChildren(expr.object, expected);
  if (expr.kind === 'vector') return expectedComponent(expected, expr.values.length);
  if (expr.kind === 'call') return expectedCallChildren(expr, expected, literalUnit);
  if (expr.kind === 'binary') return expectedBinaryChildren(expr, expected, literalUnit);
  return undefined;
};

// --- Type resolution ---

const validateNumberLiteral = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  diagnostics: AssetValueDiagnostic[],
): AssetExactNumber | null => {
  if (
    typeof expr.numerator !== 'bigint' ||
    typeof expr.denominator !== 'bigint' ||
    !SCALAR_UNITS.includes(expr.unit) ||
    expr.denominator === 0n
  ) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-number',
      'Numeric literal has an invalid exact shape or unit.',
      expr.span,
    );
  }
  if (!isExactWithinBudget(expr.numerator, expr.denominator)) {
    return pushDiag(
      diagnostics,
      'asset.value.rational-limit',
      'Numeric literal exceeds the exact arithmetic budget.',
      expr.span,
    );
  }
  try {
    return assetExactNumber(expr.numerator, expr.denominator, expr.unit);
  } catch (error) {
    const limited = error instanceof AssetValueNumericLimitError;
    return pushDiag(
      diagnostics,
      limited ? 'asset.value.rational-limit' : 'asset.value.invalid-number',
      limited
        ? 'Numeric literal exceeds the exact arithmetic budget.'
        : 'Numeric literal has an invalid exact shape or unit.',
      expr.span,
    );
  }
};

const coerceNumberExpected = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  initial: AssetExactNumber,
  effExpected: Expected,
  diagnostics: AssetValueDiagnostic[],
): { readonly exact: AssetExactNumber; readonly type: AssetExpressionScalarType } | null => {
  if (effExpected === undefined) {
    const type: AssetExpressionScalarType =
      initial.unit === 'plain' ? (initial.denominator === 1n ? 'integer' : 'plain') : initial.unit;
    return { exact: initial, type };
  }
  const info = assetScalarInfo(effExpected);
  if (!info) {
    return pushDiag(
      diagnostics,
      'asset.value.type-mismatch',
      'A scalar literal cannot satisfy a vector or aggregate type.',
      expr.span,
    );
  }
  if (initial.unit === 'plain' && expr.rawUnit === '' && info.unit !== 'plain') {
    return {
      exact: assetExactNumber(initial.numerator, initial.denominator, info.unit),
      type: info.type,
    };
  }
  if (initial.unit === info.unit && (!info.integral || initial.denominator === 1n)) {
    return { exact: initial, type: info.type };
  }
  return pushDiag(
    diagnostics,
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
  diagnostics: AssetValueDiagnostic[],
): NodeSummary | null => {
  const initial = validateNumberLiteral(expr, diagnostics);
  if (!initial) return null;
  let effExpected = expected;
  if (literalUnit === 'ratio' && expected === 'integer' && expr.unit !== 'plain')
    effExpected = undefined;
  else if (expected === undefined && expr.unit === 'plain' && literalUnit === 'ratio')
    effExpected = 'ratio';
  const resolved = coerceNumberExpected(expr, initial, effExpected, diagnostics);
  if (!resolved) return null;
  if (!evalMode) return { type: resolved.type, literal: resolved.exact };
  const value = valueFromExact(resolved.exact);
  if (!value) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-type',
      'Numeric node is outside the closed value ABI.',
      expr.span,
    );
  }
  return { type: resolved.type, literal: resolved.exact, value };
};

const resolveScalarDivisionType = (
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  if (r.unit !== 'plain' && r.unit !== 'ratio' && l.unit !== r.unit) {
    return pushDiag(
      diagnostics,
      'asset.value.unit-mismatch',
      'Division requires a plain divisor or matching units.',
      span,
    );
  }
  if (l.unit === 'plain' && r.unit === 'ratio') return 'ratio';
  if (r.unit !== l.unit || l.unit === 'ratio') return l.type;
  const ln = left.literal;
  const rn = right.literal;
  if (!ln || !rn || rn.numerator === 0n) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-type',
      'A plain division result requires an exact integral result or dimensional context.',
      span,
    );
  }
  const exact = exactQuotient(ln, rn, 'plain');
  if (!exact.ok) return pushDiag(diagnostics, `asset.value.${exact.error}`, exact.message, span);
  if (exact.value.denominator !== 1n) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-type',
      'A plain division result must be an exact integer.',
      span,
    );
  }
  return 'integer';
};

const resolveScalarOpType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  if (op === '+' || op === '-') {
    if (l.unit !== r.unit)
      return pushDiag(
        diagnostics,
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
        diagnostics,
        'asset.value.invalid-operator',
        'Multiplication may have at most one dimensional operand.',
        span,
      );
    return unit === 'plain' ? r.type : unit;
  }
  if (op === '/') return resolveScalarDivisionType(span, left, right, l, r, diagnostics);
  if (l.unit === 'plain' && r.unit === 'plain' && l.integral && r.integral) return 'integer';
  return pushDiag(
    diagnostics,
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
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  const eq = op === '==' || op === '!=';
  const ok =
    l && r
      ? l.unit === r.unit
      : eq &&
        (assetTypeCompatible(left.type, right.type) || assetTypeCompatible(right.type, left.type));
  return ok && (eq || (l && r))
    ? 'bool'
    : pushDiag(
        diagnostics,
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
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  if ((op === '+' || op === '-') && lv && rv) {
    return lv.arity === rv.arity && lv.component === rv.component
      ? lv.type
      : pushDiag(
          diagnostics,
          'asset.value.unit-mismatch',
          'Vector operands must have the same shape and unit.',
          span,
        );
  }
  const vec = (lv ?? rv)!;
  const scalar = lv ? assetScalarInfo(right.type) : assetScalarInfo(left.type);
  return scalar && (scalar.unit === 'plain' || scalar.unit === 'ratio') && (op !== '/' || lv)
    ? vec.type
    : pushDiag(
        diagnostics,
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
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  if (COMPARISON_OPS.has(op)) return resolveComparisonType(op, span, left, right, diagnostics);
  const lv = assetVectorDescriptor(left.type);
  const rv = assetVectorDescriptor(right.type);
  if (((op === '+' || op === '-') && lv && rv) || ((op === '*' || op === '/') && (lv || rv)))
    return resolveVectorBinaryType(op, span, left, right, lv, rv, diagnostics);
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  if (!l || !r || !ARITHMETIC_OPS.has(op))
    return pushDiag(
      diagnostics,
      'asset.value.invalid-operator',
      `Operator "${op}" is not valid for these operand types.`,
      span,
    );
  return resolveScalarOpType(op, span, left, right, l, r, diagnostics);
};

const resolveVectorExprType = (
  children: readonly NodeSummary[],
  message: string,
  span: SourceSpan,
  diagnostics: AssetValueDiagnostic[],
): AssetVectorValueType | null => {
  const comps = children.map((c) => assetScalarInfo(c.type)?.type ?? null);
  const comp =
    (children.length === 2 || children.length === 3 || children.length === 4) &&
    !comps.some((c) => c === null)
      ? sharedVectorComponent(comps as AssetExpressionScalarType[])
      : null;
  const type = comp ? assetVectorType(children.length, comp) : null;
  return type ?? pushDiag(diagnostics, 'asset.value.invalid-vector', message, span);
};

const resolveNumericCallType = (
  name: NumericCallName,
  children: readonly NodeSummary[],
  span: SourceSpan,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  const ok =
    name === 'abs'
      ? children.length === 1
      : name === 'clamp'
        ? children.length === 3
        : children.length >= 1;
  if (!ok)
    return pushDiag(
      diagnostics,
      'asset.value.invalid-call',
      `${name} received an invalid argument count.`,
      span,
    );
  const first = assetScalarInfo(children[0]!.type);
  if (!first || children.some((c) => assetScalarInfo(c.type)?.unit !== first.unit))
    return pushDiag(
      diagnostics,
      'asset.value.unit-mismatch',
      `${name} arguments must use one shared numeric unit.`,
      span,
    );
  return first.type;
};

const resolveCallType = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  children: readonly NodeSummary[],
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  if (isDesignCall(expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name];
    return children.length === inputs.length && children.every((c, i) => c.type === inputs[i])
      ? type
      : pushDiag(
          diagnostics,
          'asset.value.invalid-call',
          `${expr.name} requires (${inputs.join(', ')}).`,
          expr.span,
        );
  }
  if (expr.name === 'vec2' || expr.name === 'vec3') {
    const arity = expr.name === 'vec2' ? 2 : 3;
    if (children.length !== arity)
      return pushDiag(
        diagnostics,
        'asset.value.invalid-call',
        `${expr.name} requires exactly ${arity} arguments.`,
        expr.span,
      );
    return resolveVectorExprType(
      children,
      'Vector arguments must be numeric with one shared unit.',
      expr.span,
      diagnostics,
    );
  }
  if (isNumericCall(expr.name))
    return resolveNumericCallType(expr.name, children, expr.span, diagnostics);
  return pushDiag(
    diagnostics,
    'asset.value.unknown-call',
    `Unknown expression function "${expr.name}".`,
    expr.span,
  );
};

// --- Evaluation ---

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
    const l = left.kind === 'vector' ? left.values[i]!.value : (left as AssetNumberValue).value;
    const r = right.kind === 'vector' ? right.values[i]!.value : (right as AssetNumberValue).value;
    const c = evalScalarOp(op, l, r, 'Vector arithmetic must remain in the closed value ABI.');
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
  if (!SCALAR_UNITS.includes(unit))
    return opErr('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');
  const num = valueFromExact({ numerator: value.numerator, denominator: value.denominator, unit });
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
  const comp = sharedVectorComponent(nums.map((e) => e.type));
  const type = comp ? assetVectorType(nums.length, comp) : null;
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
  if (expr.kind === 'member') {
    const idx = expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2;
    return { ok: true, value: (children[0] as AssetVectorValue).values[idx]! };
  }
  return {
    ok: true,
    value: assetVectorValue(children as AssetNumberValue[], type as AssetVectorValueType),
  };
};

// --- Unified single-pass walker ---

interface WalkContext {
  readonly typeEnv?: AssetExpressionTypeEnvironment;
  readonly valueEnv?: AssetExpressionValueEnvironment;
  readonly literalUnit: 'plain' | 'ratio';
  readonly diagnostics: AssetValueDiagnostic[];
  readonly results: Map<ProgramExpr, Map<string, NodeSummary>>;
  readonly failed: Map<ProgramExpr, Set<string>>;
  readonly active: Map<ProgramExpr, Set<string>>;
}

const markFailed = (c: WalkContext, node: ProgramExpr, key: string): void => {
  const s = c.failed.get(node) ?? new Set<string>();
  s.add(key);
  c.failed.set(node, s);
};

const setResult = (c: WalkContext, node: ProgramExpr, key: string, val: NodeSummary): void => {
  const m = c.results.get(node) ?? new Map<string, NodeSummary>();
  m.set(key, val);
  c.results.set(node, m);
};

const resolveNameLeaf = (
  c: WalkContext,
  current: Extract<ProgramExpr, { readonly kind: 'name' }>,
  expected: Expected,
): NodeSummary | null => {
  if (c.valueEnv !== undefined) {
    if (!c.valueEnv.has(current.value))
      return pushDiag(
        c.diagnostics,
        'asset.value.unknown-name',
        `Unknown expression name "${current.value}".`,
        current.span,
      );
    const val = c.valueEnv.get(current.value)!;
    return fitsExpected(val.type, expected, current.span, c.diagnostics)
      ? { type: val.type, value: val }
      : null;
  }
  if (!c.typeEnv!.has(current.value))
    return pushDiag(
      c.diagnostics,
      'asset.value.unknown-name',
      `Unknown expression name "${current.value}".`,
      current.span,
    );
  const type = c.typeEnv!.get(current.value);
  if (type === undefined || !isKnownAssetType(type))
    return pushDiag(
      c.diagnostics,
      'asset.value.invalid-environment',
      `Expression name "${current.value}" has an invalid closed type.`,
      current.span,
    );
  return fitsExpected(type, expected, current.span, c.diagnostics) ? { type } : null;
};

const resolveLeaf = (
  c: WalkContext,
  current: ProgramExpr,
  expected: Expected,
): NodeSummary | null | undefined => {
  if (current.kind === 'number')
    return resolveNumberNode(
      current,
      expected,
      c.literalUnit,
      c.valueEnv !== undefined,
      c.diagnostics,
    );
  if (current.kind === 'name') return resolveNameLeaf(c, current, expected);
  if (current.kind === 'color' && !isAssetColorLiteral(current.value))
    return pushDiag(
      c.diagnostics,
      'asset.value.invalid-type',
      'Color literal must be a six-digit hexadecimal value.',
      current.span,
    );
  if (current.kind !== 'boolean' && current.kind !== 'color' && current.kind !== 'string')
    return undefined;
  const type = current.kind === 'boolean' ? 'bool' : current.kind;
  if (!fitsExpected(type, expected, current.span, c.diagnostics)) return null;
  if (c.valueEnv === undefined) return { type };
  const value: AssetValue =
    current.kind === 'boolean'
      ? assetBooleanValue(current.value)
      : current.kind === 'color'
        ? assetColorValue(current.value)
        : freeze({ kind: 'string', type: 'string', value: current.value });
  return { type, value };
};

const resolveCompoundType = (
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  if (expr.kind === 'binary')
    return resolveBinaryType(expr.operator, expr.span, children[0]!, children[1]!, diagnostics);
  if (expr.kind === 'unary') {
    const operand = assetScalarInfo(children[0]!.type);
    return operand
      ? operand.type
      : pushDiag(
          diagnostics,
          'asset.value.invalid-operator',
          'Unary operators require a numeric operand.',
          expr.span,
        );
  }
  if (expr.kind === 'member') {
    const info = assetVectorDescriptor(children[0]!.type);
    const index = expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2;
    return info && index < info.arity
      ? info.component
      : pushDiag(
          diagnostics,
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
      diagnostics,
    );
  return expr.kind === 'call' ? resolveCallType(expr, children, diagnostics) : null;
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
  let val = evaluated.value;
  if (promote && val.kind === 'number') {
    val = assetNumberValue(assetExactNumber(val.value.numerator, val.value.denominator, 'ratio'));
    return { type: 'ratio', value: val };
  }
  return { type, value: val };
};

interface WalkFrame {
  readonly expression: ProgramExpr;
  readonly expected: Expected;
  readonly children: readonly ProgramExpr[];
  readonly expectations: Expectations;
  next: number;
}

const enterNode = (
  c: WalkContext,
  expression: ProgramExpr,
  expected: Expected,
): WalkFrame | null => {
  const key = expected ?? '';
  if (c.results.get(expression)?.has(key) || c.failed.get(expression)?.has(key)) return null;
  const activeKeys = c.active.get(expression) ?? new Set<string>();
  if (activeKeys.has(key)) {
    c.diagnostics.push(
      diag('asset.value.expression-cycle', 'Expression graph contains a cycle.', expression.span),
    );
    markFailed(c, expression, key);
    return null;
  }
  const leaf = resolveLeaf(c, expression, expected);
  if (leaf !== undefined) {
    if (leaf === null) markFailed(c, expression, key);
    else setResult(c, expression, key, leaf);
    return null;
  }
  activeKeys.add(key);
  c.active.set(expression, activeKeys);
  return {
    expression,
    expected,
    children: exprChildren(expression),
    expectations: expectedChildren(expression, expected, c.literalUnit),
    next: 0,
  };
};

const finishFrame = (c: WalkContext, parent: WalkFrame): void => {
  const pKey = parent.expected ?? '';
  if (c.failed.get(parent.expression)?.has(pKey)) return;
  c.active.get(parent.expression)?.delete(pKey);
  const childSummaries = parent.children.map((ch, i) =>
    c.results.get(ch)?.get(expectedAt(parent.expectations, i) ?? ''),
  );
  if (childSummaries.some((ch) => ch === undefined)) return markFailed(c, parent.expression, pKey);
  const out = resolveCompound(
    c,
    parent.expression,
    childSummaries as NodeSummary[],
    parent.expected,
  );
  if (!out) markFailed(c, parent.expression, pKey);
  else setResult(c, parent.expression, pKey, out);
};

const runExpression = (
  root: ProgramExpr,
  rootExpected: Expected,
  c: WalkContext,
): NodeSummary | undefined => {
  const pending: WalkFrame[] = [];
  let expression = root;
  let expected = rootExpected;
  let visited = 0;
  while (true) {
    if (++visited > MAX_EXPRESSION_NODES) {
      c.diagnostics.push(
        diag(
          'asset.value.expression-limit',
          'Expression exceeds the compiler node budget.',
          expression.span,
        ),
      );
      return undefined;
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
    if (pending.length === 0) return c.results.get(root)?.get(rootExpected ?? '');
  }
};

export const checkAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionTypeEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetValueResult<AssetExpressionType> => {
  const c: WalkContext = {
    typeEnv: environment,
    literalUnit,
    diagnostics: [],
    results: new Map(),
    failed: new Map(),
    active: new Map(),
  };
  const summary = runExpression(expression, expected, c);
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  return summary === undefined
    ? failOne('asset.value.invalid-type', 'Expression could not be typed.', expression.span)
    : freeze({ ok: true, value: summary.type });
};

export const evaluateAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionValueEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetExpressionEvaluationResult => {
  const c: WalkContext = {
    valueEnv: environment,
    literalUnit,
    diagnostics: [],
    results: new Map(),
    failed: new Map(),
    active: new Map(),
  };
  const summary = runExpression(expression, expected, c);
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  return summary?.value === undefined
    ? failOne('asset.value.invalid-type', 'Expression could not be evaluated.', expression.span)
    : freeze({ ok: true, value: summary.value });
};

export const toAssetCanonicalNumber = (
  value: AssetExactNumber,
  boundary: AssetCanonicalNumberBoundary,
  span: SourceSpan,
): AssetValueResult<number> => {
  if (
    !boundary ||
    !Number.isFinite(boundary.minimum) ||
    !Number.isFinite(boundary.maximum) ||
    boundary.minimum > boundary.maximum
  ) {
    return failOne(
      'asset.value.invalid-boundary',
      'Canonical numeric range must be finite and ordered.',
      span,
    );
  }
  if (
    !value ||
    typeof value.numerator !== 'bigint' ||
    typeof value.denominator !== 'bigint' ||
    !SCALAR_UNITS.includes(value.unit)
  ) {
    return failOne(
      'asset.value.invalid-number',
      'Exact number has an invalid shape or unit.',
      span,
    );
  }
  if (value.denominator <= 0n || (boundary.integral && value.denominator !== 1n)) {
    return failOne(
      'asset.value.unsafe-number',
      'Exact number is not a valid canonical value.',
      span,
    );
  }
  if (!isExactWithinBudget(value.numerator, value.denominator)) {
    return failOne(
      'asset.value.rational-limit',
      'Exact number exceeds the arithmetic budget.',
      span,
    );
  }
  const result = safeExactQuotient(value);
  if (result === null) {
    return failOne(
      'asset.value.unsafe-number',
      'Exact number exceeds the canonical safe numeric range.',
      span,
    );
  }
  if (result < boundary.minimum || result > boundary.maximum) {
    return failOne(
      'asset.value.out-of-range',
      'Canonical number is outside the permitted range.',
      span,
    );
  }
  return freeze({ ok: true, value: result });
};
