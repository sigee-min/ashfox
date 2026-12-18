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
export type AssetExpressionScalarType = AssetScalarValueType | 'plain';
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
export type AssetExpressionValueEnvironment = ReadonlyMap<string, AssetValue>;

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

type AssetExpressionCompileResult = AssetValueResult<AssetTypedExpression>;
export type AssetExpressionEvaluationResult = AssetValueResult<AssetValue>;
type AssetCanonicalNumberResult = AssetValueResult<number>;

interface AssetCanonicalNumberBoundary {
  readonly minimum: number;
  readonly maximum: number;
  readonly integral: boolean;
}

type DesignCallName = keyof typeof DESIGN_SIGNATURES;
type NumericCallName = 'abs' | 'clamp' | 'min' | 'max';

interface AssetTypedExpressionBase {
  readonly span: SourceSpan;
  readonly type: AssetExpressionType;
}

export type AssetTypedExpression =
  | (AssetTypedExpressionBase & {
      readonly kind: 'number';
      readonly type: AssetExpressionScalarType;
      readonly value: AssetExactNumber;
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'boolean';
      readonly type: 'bool';
      readonly value: boolean;
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'color';
      readonly type: 'color';
      readonly value: string;
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'string';
      readonly type: 'string';
      readonly value: string;
    })
  | (AssetTypedExpressionBase & { readonly kind: 'name'; readonly name: string })
  | (AssetTypedExpressionBase & {
      readonly kind: 'unary';
      readonly operator: '+' | '-';
      readonly operand: AssetTypedExpression;
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'binary';
      readonly operator: ProgramBinaryOperator;
      readonly left: AssetTypedExpression;
      readonly right: AssetTypedExpression;
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'vector';
      readonly values: readonly AssetTypedExpression[];
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'call';
      readonly name: 'vec2' | 'vec3' | NumericCallName | DesignCallName;
      readonly args: readonly AssetTypedExpression[];
    })
  | (AssetTypedExpressionBase & {
      readonly kind: 'member';
      readonly object: AssetTypedExpression;
      readonly member: 'x' | 'y' | 'z';
    });

type ScalarInfo = Readonly<{
  readonly kind: 'scalar';
  readonly unit: AssetScalarUnit;
  readonly integral: boolean;
  readonly type: AssetExpressionScalarType;
}>;
type VectorInfo = (typeof ASSET_VECTOR_SHAPES)[number];

type OpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AssetValueDiagnosticCode; readonly message: string };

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
) => Object.freeze({ kind: 'vector' as const, arity, component, type });

const ASSET_VECTOR_SHAPES = Object.freeze([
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

// --- Exact values, constructors and type descriptors ---

const isAssetScalarUnit = (value: AssetScalarUnit): boolean => SCALAR_UNITS.includes(value);
const isAssetColorLiteral = (value: string): boolean =>
  typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);

const isValidExactInput = (n: bigint, d: bigint, unit: AssetScalarUnit): boolean =>
  typeof n === 'bigint' && typeof d === 'bigint' && isAssetScalarUnit(unit);

const scalarInfo = (
  unit: AssetScalarUnit,
  integral: boolean,
  type: AssetExpressionScalarType,
): ScalarInfo => freeze({ kind: 'scalar', unit, integral, type });

const SCALAR_INFOS: Readonly<Record<AssetExpressionScalarType, ScalarInfo>> = Object.freeze({
  integer: scalarInfo('plain', true, 'integer'),
  plain: scalarInfo('plain', false, 'plain'),
  unit: scalarInfo('unit', false, 'unit'),
  texel: scalarInfo('texel', false, 'texel'),
  degree: scalarInfo('degree', false, 'degree'),
  second: scalarInfo('second', false, 'second'),
  ratio: scalarInfo('ratio', false, 'ratio'),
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

export const safeExactQuotient = ({ numerator, denominator }: AssetExactNumber): number | null => {
  if (
    denominator <= 0n ||
    denominator > MAX_SAFE_BIG ||
    numerator < -MAX_SAFE_BIG ||
    numerator > MAX_SAFE_BIG
  ) {
    return null;
  }
  return Number(numerator) / Number(denominator);
};

const isValidExactBudget = (value: AssetExactNumber | undefined): value is AssetExactNumber =>
  Boolean(value) &&
  typeof value === 'object' &&
  isValidExactInput(value.numerator, value.denominator, value.unit) &&
  value.denominator > 0n &&
  isExactWithinBudget(value.numerator, value.denominator);

export const isAssetNumberValueShape = (value: AssetNumberValue): boolean => {
  if (
    !value ||
    typeof value !== 'object' ||
    value.kind !== 'number' ||
    !isValidExactBudget(value.value)
  )
    return false;
  const { unit, denominator } = value.value;
  return (
    value.type === (unit === 'plain' ? 'integer' : unit) && (unit !== 'plain' || denominator === 1n)
  );
};

export const assetExactNumber = (
  numerator: bigint,
  denominator: bigint,
  unit: AssetScalarUnit,
): AssetExactNumber => {
  if (!isValidExactInput(numerator, denominator, unit)) {
    throw new Error('Exact number has an invalid numeric shape or unit.');
  }
  if (denominator === 0n) throw new Error('Exact number denominator cannot be zero.');
  const res = exactNumber(numerator, denominator, unit);
  if (!res.ok) {
    if (res.error === 'rational-limit') throw new AssetValueNumericLimitError();
    throw new Error('Exact number has an invalid numeric shape or unit.');
  }
  return Object.freeze({
    numerator: res.value.numerator,
    denominator: res.value.denominator,
    unit,
  });
};

export const assetNumberValue = (value: AssetExactNumber): AssetNumberValue => {
  if (!isValidExactBudget(value)) {
    throw new Error('Number value has an invalid exact numeric shape.');
  }
  if (value.unit === 'plain' && value.denominator !== 1n) {
    throw new Error('Non-integral plain numbers are expression-only values.');
  }
  return Object.freeze({
    kind: 'number',
    type: value.unit === 'plain' ? 'integer' : value.unit,
    value: Object.freeze({
      numerator: value.numerator,
      denominator: value.denominator,
      unit: value.unit,
    }),
  });
};

export const assetBooleanValue = (value: boolean): AssetBooleanValue => {
  if (typeof value !== 'boolean') throw new Error('Boolean value has an invalid shape.');
  return Object.freeze({ kind: 'boolean', type: 'bool', value });
};

const assetColorValue = (value: string): AssetColorValue => {
  if (!isAssetColorLiteral(value)) throw new Error('Color value has an invalid shape.');
  return Object.freeze({ kind: 'color', type: 'color', value });
};

export const assetVectorValue = (
  values: readonly AssetNumberValue[],
  type: AssetVectorValueType,
): AssetVectorValue => {
  const info = assetVectorDescriptor(type);
  if (!info || !Array.isArray(values) || values.length !== info.arity) {
    throw new Error('Vector value has an invalid shape.');
  }
  const entries = values.map((entry) => {
    if (!isAssetNumberValueShape(entry) || entry.type !== info.component) {
      throw new Error('Vector value has an invalid component.');
    }
    return assetNumberValue(
      assetExactNumber(entry.value.numerator, entry.value.denominator, entry.value.unit),
    );
  });
  return Object.freeze({ kind: 'vector', type, values: Object.freeze(entries) });
};

const valueFromExact = (value: AssetExactNumber): AssetNumberValue | null =>
  isValidExactBudget(value) && (value.unit !== 'plain' || value.denominator === 1n)
    ? assetNumberValue(value)
    : null;

// --- Shared diagnostics and bounded tree walker ---

const immutableSpan = (span: SourceSpan): SourceSpan =>
  freeze({
    start: freeze({ offset: span.start.offset, line: span.start.line, column: span.start.column }),
    end: freeze({ offset: span.end.offset, line: span.end.line, column: span.end.column }),
  });

const diag = (
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): AssetValueDiagnostic => freeze({ code, message, span: immutableSpan(span) });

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

const finishResult = <T>(
  result: T | undefined,
  diagnostics: readonly AssetValueDiagnostic[],
  fallbackMessage: string,
  span: SourceSpan,
): AssetValueResult<T> => {
  if (diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(diagnostics) });
  return result === undefined
    ? failOne('asset.value.invalid-type', fallbackMessage, span)
    : freeze({ ok: true, value: result });
};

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

type AnyExpr = ProgramExpr | AssetTypedExpression;
type Expected = AssetExpressionType | undefined;
type Expectations = Expected | readonly Expected[];

export const exprChildren = <E extends AnyExpr>(expression: E): readonly E[] => {
  switch (expression.kind) {
    case 'unary':
      return [expression.operand as E];
    case 'binary':
      return [expression.left as E, expression.right as E];
    case 'member':
      return [expression.object as E];
    case 'vector':
      return Array.isArray(expression.values) ? (expression.values as readonly E[]) : [];
    case 'call':
      return Array.isArray(expression.args) ? (expression.args as readonly E[]) : [];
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

const expectedAt = (expectations: Expectations, index: number): Expected =>
  typeof expectations === 'object' ? expectations[index] : expectations;

const walkExpression = <E extends AnyExpr>(
  root: E,
  rootExpected: Expected,
  diagnostics: AssetValueDiagnostic[],
  enter: (
    expression: E,
    expected: Expected,
  ) => { readonly children: readonly E[]; readonly expectations: Expectations } | 'done' | 'stop',
  exit: (
    expression: E,
    expected: Expected,
    branch: { readonly children: readonly E[]; readonly expectations: Expectations },
  ) => void,
): void => {
  const pending: {
    expression: E;
    expected: Expected;
    branch: { readonly children: readonly E[]; readonly expectations: Expectations };
    next: number;
  }[] = [];
  let expression = root;
  let expected = rootExpected;
  let visited = 0;
  while (true) {
    if (++visited > MAX_EXPRESSION_NODES) {
      diagnostics.push(
        diag(
          'asset.value.expression-limit',
          'Expression exceeds the compiler node budget.',
          expression.span,
        ),
      );
      return;
    }
    const branch = enter(expression, expected);
    if (branch === 'stop') return;
    if (branch !== 'done') pending.push({ expression, expected, branch, next: 0 });
    while (pending.length > 0) {
      const parent = pending[pending.length - 1]!;
      if (parent.next < parent.branch.children.length) {
        expression = parent.branch.children[parent.next]!;
        expected = expectedAt(parent.branch.expectations, parent.next++);
        break;
      }
      pending.pop();
      exit(parent.expression, parent.expected, parent.branch);
    }
    if (pending.length === 0) return;
  }
};

// --- Expression type-checking (compileAssetExpression) ---

const vectorArity = (expr: ProgramExpr): number | null => {
  if (expr.kind === 'vector') return expr.values.length;
  if (expr.kind === 'call' && (expr.name === 'vec2' || expr.name === 'vec3')) {
    return expr.name === 'vec2' ? 2 : 3;
  }
  return null;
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
  if (expr.operator === '/' && expected) {
    const info = assetScalarInfo(expected);
    if (info && info.unit !== 'plain') return [expected, undefined];
  }
  return expectedVectorScale(expr, expected);
};

const expectedComponent = (
  expected: Expected,
  arity: number,
): AssetExpressionScalarType | undefined => {
  const info = expected ? assetVectorDescriptor(expected) : null;
  return info && info.arity === arity ? info.component : undefined;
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
  const scalar = expected ? assetScalarInfo(expected) : null;
  const comp = scalar ? vectorComponentUnit(scalar.unit) : null;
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

const validateNumberLiteral = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  diagnostics: AssetValueDiagnostic[],
): AssetExactNumber | null => {
  if (!isValidExactInput(expr.numerator, expr.denominator, expr.unit) || expr.denominator === 0n) {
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

const typeNumberNode = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const initial = validateNumberLiteral(expr, diagnostics);
  if (!initial) return null;
  const span = immutableSpan(expr.span);
  if (expected === undefined) {
    const type: AssetExpressionScalarType =
      initial.unit === 'plain' ? (initial.denominator === 1n ? 'integer' : 'plain') : initial.unit;
    return freeze({ kind: 'number', type, value: initial, span });
  }
  const expectedInfo = assetScalarInfo(expected);
  if (!expectedInfo) {
    return pushDiag(
      diagnostics,
      'asset.value.type-mismatch',
      'A scalar literal cannot satisfy a vector or aggregate type.',
      expr.span,
    );
  }
  if (initial.unit === 'plain' && expr.rawUnit === '' && expectedInfo.unit !== 'plain') {
    return freeze({
      kind: 'number',
      type: expectedInfo.type,
      value: assetExactNumber(initial.numerator, initial.denominator, expectedInfo.unit),
      span,
    });
  }
  if (
    initial.unit === expectedInfo.unit &&
    (!expectedInfo.integral || initial.denominator === 1n)
  ) {
    return freeze({ kind: 'number', type: expectedInfo.type, value: initial, span });
  }
  return pushDiag(
    diagnostics,
    'asset.value.unit-mismatch',
    `Numeric literal unit does not satisfy expected type "${expected}".`,
    expr.span,
  );
};

const typedScalarDivision = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  if (r.unit !== 'plain' && r.unit !== 'ratio' && l.unit !== r.unit) {
    return pushDiag(
      diagnostics,
      'asset.value.unit-mismatch',
      'Division requires a plain divisor or matching units.',
      expr.span,
    );
  }
  if (l.unit === 'plain' && r.unit === 'ratio') return 'ratio';
  if (r.unit !== l.unit || l.unit === 'ratio') return l.type;
  const ln = left.kind === 'number' ? left.value : null;
  const rn = right.kind === 'number' ? right.value : null;
  if (!ln || !rn || rn.numerator === 0n) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-type',
      'A plain division result requires an exact integral result or dimensional context.',
      expr.span,
    );
  }
  const exact = exactQuotient(ln, rn, 'plain');
  if (!exact.ok)
    return pushDiag(diagnostics, `asset.value.${exact.error}`, exact.message, expr.span);
  if (exact.value.denominator !== 1n) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-type',
      'A plain division result must be an exact integer.',
      expr.span,
    );
  }
  return 'integer';
};

const resolveScalarMulType = (
  span: SourceSpan,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  const unit = mulUnit(l.unit, r.unit);
  if (!unit) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-operator',
      'Multiplication may have at most one dimensional operand.',
      span,
    );
  }
  return unit === 'plain' ? r.type : unit;
};

const resolveScalarOpType = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  if (expr.operator === '+' || expr.operator === '-') {
    if (l.unit !== r.unit)
      return pushDiag(
        diagnostics,
        'asset.value.unit-mismatch',
        'Arithmetic operands must use compatible units.',
        expr.span,
      );
    return l.unit === 'plain' && l.integral && r.integral ? 'integer' : l.unit;
  }
  if (expr.operator === '*') return resolveScalarMulType(expr.span, l, r, diagnostics);
  if (expr.operator === '/') return typedScalarDivision(expr, left, right, l, r, diagnostics);
  return l.unit === 'plain' && r.unit === 'plain' && l.integral && r.integral
    ? 'integer'
    : pushDiag(
        diagnostics,
        'asset.value.invalid-operator',
        'Remainder requires exact integer plain operands.',
        expr.span,
      );
};

const resolveComparisonType = (
  op: ProgramBinaryOperator,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  span: SourceSpan,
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
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  lv: VectorInfo | null,
  rv: VectorInfo | null,
  span: SourceSpan,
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
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionType | null => {
  const op = expr.operator;
  if (COMPARISON_OPS.has(op)) return resolveComparisonType(op, left, right, expr.span, diagnostics);
  const lv = assetVectorDescriptor(left.type);
  const rv = assetVectorDescriptor(right.type);
  if (((op === '+' || op === '-') && lv && rv) || ((op === '*' || op === '/') && (lv || rv))) {
    return resolveVectorBinaryType(op, left, right, lv, rv, expr.span, diagnostics);
  }
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  if (!l || !r || !ARITHMETIC_OPS.has(op)) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-operator',
      `Operator "${op}" is not valid for these operand types.`,
      expr.span,
    );
  }
  return resolveScalarOpType(expr, left, right, l, r, diagnostics);
};

const typedBinary = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const type = resolveBinaryType(expr, left, right, diagnostics);
  return type && fitsExpected(type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: expr.operator,
        left,
        right,
        type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const resolveVectorExprType = (
  children: readonly AssetTypedExpression[],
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
  children: readonly AssetTypedExpression[],
  span: SourceSpan,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  const arityOk =
    name === 'abs'
      ? children.length === 1
      : name === 'clamp'
        ? children.length === 3
        : children.length >= 1;
  if (!arityOk)
    return pushDiag(
      diagnostics,
      'asset.value.invalid-call',
      `${name} received an invalid argument count.`,
      span,
    );
  const first = assetScalarInfo(children[0]!.type);
  if (!first || children.some((c) => assetScalarInfo(c.type)?.unit !== first.unit)) {
    return pushDiag(
      diagnostics,
      'asset.value.unit-mismatch',
      `${name} arguments must use one shared numeric unit.`,
      span,
    );
  }
  return first.type;
};

const resolveCallType = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  children: readonly AssetTypedExpression[],
  diagnostics: AssetValueDiagnostic[],
): {
  readonly name: Extract<AssetTypedExpression, { kind: 'call' }>['name'];
  readonly type: AssetExpressionType;
} | null => {
  if (isDesignCall(expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name];
    return children.length === inputs.length && children.every((c, i) => c.type === inputs[i])
      ? { name: expr.name, type }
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
    const type = resolveVectorExprType(
      children,
      'Vector arguments must be numeric with one shared unit.',
      expr.span,
      diagnostics,
    );
    return type ? { name: expr.name, type } : null;
  }
  if (isNumericCall(expr.name)) {
    const type = resolveNumericCallType(expr.name, children, expr.span, diagnostics);
    return type ? { name: expr.name, type } : null;
  }
  return pushDiag(
    diagnostics,
    'asset.value.unknown-call',
    `Unknown expression function "${expr.name}".`,
    expr.span,
  );
};

const typedMember = (
  expr: Extract<ProgramExpr, { readonly kind: 'member' }>,
  object: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const info = assetVectorDescriptor(object.type);
  const index = expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2;
  if (!info || index >= info.arity)
    return pushDiag(
      diagnostics,
      'asset.value.invalid-member',
      'Vector member access requires a valid vector component.',
      expr.span,
    );
  return fitsExpected(info.component, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'member',
        object,
        member: expr.member,
        type: info.component,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedCompound = (
  expr: ProgramExpr,
  typed: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (expr.kind === 'binary') return typedBinary(expr, typed[0]!, typed[1]!, expected, diagnostics);
  if (expr.kind === 'member') return typedMember(expr, typed[0]!, expected, diagnostics);
  const span = immutableSpan(expr.span);
  if (expr.kind === 'unary') {
    const operand = assetScalarInfo(typed[0]!.type);
    if (!operand)
      return pushDiag(
        diagnostics,
        'asset.value.invalid-operator',
        'Unary operators require a numeric operand.',
        expr.span,
      );
    return fitsExpected(operand.type, expected, expr.span, diagnostics)
      ? freeze({
          kind: 'unary',
          operator: expr.operator,
          operand: typed[0]!,
          type: operand.type,
          span,
        })
      : null;
  }
  if (expr.kind === 'vector') {
    const type = resolveVectorExprType(
      typed,
      'Vector components must be numeric with one shared unit.',
      expr.span,
      diagnostics,
    );
    return type && fitsExpected(type, expected, expr.span, diagnostics)
      ? freeze({ kind: 'vector', type, values: freeze([...typed]), span })
      : null;
  }
  if (expr.kind === 'call') {
    const resolved = resolveCallType(expr, typed, diagnostics);
    return resolved && fitsExpected(resolved.type, expected, expr.span, diagnostics)
      ? freeze({
          kind: 'call',
          name: resolved.name,
          args: freeze([...typed]),
          type: resolved.type,
          span,
        })
      : null;
  }
  return null;
};

const compileNameLeaf = (
  current: Extract<ProgramExpr, { readonly kind: 'name' }>,
  expected: Expected,
  environment: AssetExpressionTypeEnvironment,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (!environment.has(current.value)) {
    return pushDiag(
      diagnostics,
      'asset.value.unknown-name',
      'Unknown expression name "' + current.value + '".',
      current.span,
    );
  }
  const type = environment.get(current.value);
  if (type === undefined || !isKnownAssetType(type)) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-environment',
      'Expression name "' + current.value + '" has an invalid closed type.',
      current.span,
    );
  }
  return fitsExpected(type, expected, current.span, diagnostics)
    ? freeze({ kind: 'name', name: current.value, type, span: immutableSpan(current.span) })
    : null;
};

const promoteRatioInteger = (left: AssetTypedExpression): AssetTypedExpression => {
  const { span } = left;
  const right: AssetTypedExpression = freeze({
    kind: 'number',
    type: 'ratio',
    value: assetExactNumber(1n, 1n, 'ratio'),
    span,
  });
  return freeze({ kind: 'binary', type: 'ratio', operator: '*', left, right, span });
};

const numberExpectation = (
  current: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expected => {
  if (literalUnit === 'ratio' && expected === 'integer' && current.unit !== 'plain')
    return undefined;
  if (expected !== undefined || current.unit !== 'plain') return expected;
  return literalUnit === 'ratio' ? 'ratio' : undefined;
};

const compileLeaf = (
  current: ProgramExpr,
  expected: Expected,
  environment: AssetExpressionTypeEnvironment,
  literalUnit: 'plain' | 'ratio',
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null | undefined => {
  if (current.kind === 'number') {
    return typeNumberNode(current, numberExpectation(current, expected, literalUnit), diagnostics);
  }
  if (current.kind === 'color' && !isAssetColorLiteral(current.value)) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-type',
      'Color literal must be a six-digit hexadecimal value.',
      current.span,
    );
  }
  if (current.kind === 'boolean' || current.kind === 'color' || current.kind === 'string') {
    const type = current.kind === 'boolean' ? 'bool' : current.kind;
    return fitsExpected(type, expected, current.span, diagnostics)
      ? (freeze({
          kind: current.kind,
          type,
          value: current.value,
          span: immutableSpan(current.span),
        }) as AssetTypedExpression)
      : null;
  }
  if (current.kind === 'name') return compileNameLeaf(current, expected, environment, diagnostics);
  return undefined;
};

interface CompileCtx {
  readonly environment: AssetExpressionTypeEnvironment;
  readonly literalUnit: 'plain' | 'ratio';
  readonly values: Map<ProgramExpr, Map<string, AssetTypedExpression>>;
  readonly failedNodes: Map<ProgramExpr, Set<string>>;
  readonly active: Map<ProgramExpr, Set<string>>;
  readonly diagnostics: AssetValueDiagnostic[];
}

const markCompileFail = (c: CompileCtx, node: ProgramExpr, key: string) => {
  const s = c.failedNodes.get(node) ?? new Set<string>();
  s.add(key);
  c.failedNodes.set(node, s);
};

const setCompileVal = (
  c: CompileCtx,
  node: ProgramExpr,
  key: string,
  val: AssetTypedExpression,
) => {
  const m = c.values.get(node) ?? new Map<string, AssetTypedExpression>();
  m.set(key, val);
  c.values.set(node, m);
};

const enterCompile = (c: CompileCtx, current: ProgramExpr, ctx: Expected) => {
  const key = ctx ?? '';
  if (c.values.get(current)?.has(key) || c.failedNodes.get(current)?.has(key))
    return 'done' as const;
  const activeKeys = c.active.get(current) ?? new Set<string>();
  if (activeKeys.has(key)) {
    c.diagnostics.push(
      diag('asset.value.expression-cycle', 'Expression graph contains a cycle.', current.span),
    );
    markCompileFail(c, current, key);
    return 'done' as const;
  }
  const leaf = compileLeaf(current, ctx, c.environment, c.literalUnit, c.diagnostics);
  if (leaf !== undefined) {
    if (leaf === null) markCompileFail(c, current, key);
    else setCompileVal(c, current, key, leaf);
    return 'done' as const;
  }
  activeKeys.add(key);
  c.active.set(current, activeKeys);
  return {
    children: exprChildren(current),
    expectations: expectedChildren(current, ctx, c.literalUnit),
  };
};

const exitCompile = (
  c: CompileCtx,
  current: ProgramExpr,
  ctx: Expected,
  {
    children,
    expectations,
  }: { readonly children: readonly ProgramExpr[]; readonly expectations: Expectations },
) => {
  const key = ctx ?? '';
  if (c.failedNodes.get(current)?.has(key)) return;
  c.active.get(current)?.delete(key);
  const typedChildren = children.map((ch, i) =>
    c.values.get(ch)?.get(expectedAt(expectations, i) ?? ''),
  );
  if (typedChildren.some((ch) => ch === undefined)) return markCompileFail(c, current, key);
  const val = typedCompound(current, typedChildren as AssetTypedExpression[], ctx, c.diagnostics);
  if (!val) return markCompileFail(c, current, key);
  setCompileVal(
    c,
    current,
    key,
    c.literalUnit === 'ratio' && ctx === undefined && val.type === 'integer'
      ? promoteRatioInteger(val)
      : val,
  );
};

export const compileAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionTypeEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetExpressionCompileResult => {
  const c: CompileCtx = {
    environment,
    literalUnit,
    values: new Map(),
    failedNodes: new Map(),
    active: new Map(),
    diagnostics: [],
  };
  walkExpression<ProgramExpr>(
    expression,
    expected,
    c.diagnostics,
    (cur, ctx) => enterCompile(c, cur, ctx),
    (cur, ctx, branch) => exitCompile(c, cur, ctx, branch),
  );
  return finishResult(
    c.values.get(expression)?.get(expected ?? ''),
    c.diagnostics,
    'Expression could not be typed.',
    expression.span,
  );
};

// --- Expression evaluation (evaluateAssetExpression) ---

const exactErr = (error: ExactErrorCode, message: string): OpResult<never> =>
  opErr(`asset.value.${error}`, message);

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
    return opErr(
      'asset.value.invalid-operator',
      'Operator is not valid for exact scalar operands.',
    );
  }
  const value = valueFromExact({
    numerator: res.value.numerator,
    denominator: res.value.denominator,
    unit: res.value.unit as AssetScalarUnit,
  });
  return value ? { ok: true, value } : opErr('asset.value.invalid-type', plainMsg);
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
      : opErr('asset.value.invalid-operator', 'Comparison must produce a boolean.');
  }
  if (op !== '==' && op !== '!=') {
    return opErr('asset.value.invalid-operator', 'Ordered comparisons require numbers.');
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
    return opErr('asset.value.unit-mismatch', 'Vector operands must have the same shape and unit.');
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
    return opErr(
      'asset.value.invalid-operator',
      'Vector scaling requires a plain or ratio scalar operand.',
    );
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
  return opErr('asset.value.invalid-operator', 'Operator requires numeric or vector operands.');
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
    return opErr('asset.value.invalid-type', 'Call result unit is outside the closed value ABI.');
  }
  const num = valueFromExact({ numerator: value.numerator, denominator: value.denominator, unit });
  return num
    ? { ok: true, value: num }
    : opErr('asset.value.invalid-type', 'Plain arithmetic must produce an exact integer.');
};

const evalCall = (
  name: Extract<AssetTypedExpression, { kind: 'call' }>['name'],
  args: readonly AssetValue[],
): OpResult<AssetValue> => {
  const res = evalDesignBuiltin(name, args.map(toDesignValue));
  if (!res.ok) return exactErr(res.error, res.message);
  if (res.value.kind === 'number') return fromDesignNumber(res.value);
  if (res.value.kind !== 'tuple') {
    return opErr('asset.value.invalid-type', 'Call result is outside the closed value ABI.');
  }
  const nums: AssetNumberValue[] = [];
  for (const item of res.value.items) {
    if (item.kind !== 'number') {
      return opErr('asset.value.invalid-vector', 'Vector components must be numeric.');
    }
    const conv = fromDesignNumber(item);
    if (!conv.ok) return conv;
    nums.push(conv.value);
  }
  const comp = sharedVectorComponent(nums.map((e) => e.type));
  const type = comp ? assetVectorType(nums.length, comp) : null;
  return type
    ? { ok: true, value: assetVectorValue(nums, type) }
    : opErr('asset.value.invalid-vector', 'Vector arguments must use one supported shared unit.');
};

const evalNameLeaf = (
  current: Extract<AssetTypedExpression, { readonly kind: 'name' }>,
  environment: AssetExpressionValueEnvironment,
  diagnostics: AssetValueDiagnostic[],
): AssetValue | null => {
  if (!environment?.has?.(current.name)) {
    return pushDiag(
      diagnostics,
      'asset.value.unknown-name',
      `Unknown expression name "${current.name}".`,
      current.span,
    );
  }
  const val = environment.get(current.name);
  if (!val || !assetTypeCompatible(val.type, current.type)) {
    return pushDiag(
      diagnostics,
      'asset.value.invalid-environment',
      `Bound value for "${current.name}" does not satisfy its typed name.`,
      current.span,
    );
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
      return pushDiag(
        diagnostics,
        limited ? 'asset.value.rational-limit' : 'asset.value.invalid-type',
        limited
          ? 'Numeric node exceeds the exact arithmetic budget.'
          : 'Numeric node is outside the closed value ABI.',
        current.span,
      );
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
    return opErr('asset.value.invalid-operator', 'Unary operators require a number.');
  }
  try {
    const exact =
      current.operator === '+'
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
};

const evalMember = (member: 'x' | 'y' | 'z', obj: AssetValue): OpResult<AssetValue> => {
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : 2;
  return obj.kind === 'vector' && obj.values[idx] !== undefined
    ? { ok: true, value: obj.values[idx]! }
    : opErr(
        'asset.value.invalid-member',
        'Vector member access requires a valid vector component.',
      );
};

const evalCompound = (
  current: AssetTypedExpression,
  childValues: readonly AssetValue[],
): OpResult<AssetValue> => {
  if (current.kind === 'unary') return evalUnary(current, childValues[0]!);
  if (current.kind === 'call') return evalCall(current.name, childValues);
  if (current.kind === 'member') return evalMember(current.member, childValues[0]!);
  if (current.kind === 'binary')
    return evalBinary(current.operator, childValues[0]!, childValues[1]!);
  if (current.kind !== 'vector')
    return opErr('asset.value.invalid-type', 'Expression node cannot be evaluated.');
  const info = assetVectorDescriptor(current.type);
  if (
    !info ||
    childValues.length !== info.arity ||
    childValues.some((v) => v.kind !== 'number' || v.type !== info.component)
  ) {
    return opErr('asset.value.invalid-vector', 'Vector node has an unsupported type.');
  }
  return { ok: true, value: assetVectorValue(childValues as AssetNumberValue[], info.type) };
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
    pushDiag(
      c.diagnostics,
      'asset.value.expression-cycle',
      'Expression graph contains a cycle.',
      current.span,
    );
    return 'stop' as const;
  }
  const leaf = evalLeaf(current, c.environment, c.diagnostics);
  if (leaf !== undefined) {
    if (leaf !== null) c.values.set(current, leaf);
    return 'done' as const;
  }
  c.active.add(current);
  return { children: exprChildren(current), expectations: undefined };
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
  if (!res.ok) return void pushDiag(c.diagnostics, res.code, res.message, current.span);
  if (!assetTypeCompatible(res.value.type, current.type)) {
    return void pushDiag(
      c.diagnostics,
      'asset.value.invalid-type',
      'Evaluation result does not satisfy the typed expression.',
      current.span,
    );
  }
  c.values.set(current, res.value);
};

export const evaluateAssetExpression = (
  expression: AssetTypedExpression,
  environment: AssetExpressionValueEnvironment,
): AssetExpressionEvaluationResult => {
  const c: EvalCtx = { environment, values: new Map(), active: new Set(), diagnostics: [] };
  walkExpression<AssetTypedExpression>(
    expression,
    undefined,
    c.diagnostics,
    (cur) => enterEval(c, cur),
    (cur, _exp, branch) => exitEval(c, cur, branch),
  );
  return finishResult(
    c.values.get(expression),
    c.diagnostics,
    'Expression could not be evaluated.',
    expression.span,
  );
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
    return failOne(
      'asset.value.invalid-boundary',
      'Canonical numeric range must be finite and ordered.',
      span,
    );
  }
  if (!value || !isValidExactInput(value.numerator, value.denominator, value.unit)) {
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
