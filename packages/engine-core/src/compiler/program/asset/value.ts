import {
  compareDesignNums,
  evalDesignBuiltin,
  exactNumber,
  exactQuotient,
  exactScalarBinary,
  isExactWithinBudget,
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
type AssetTypeInfo =
  | ScalarInfo
  | VectorInfo
  | Readonly<{
      readonly kind: 'bool' | 'color' | 'string';
      readonly type: 'bool' | 'color' | 'string';
    }>;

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

export const assetVectorDescriptor = (type: AssetExpressionType): VectorInfo | null =>
  VECTOR_SHAPES_BY_TYPE.get(type) ?? null;

const describeAssetType = (type: AssetExpressionType): AssetTypeInfo | null => {
  if (type === 'bool' || type === 'color' || type === 'string') return freeze({ kind: type, type });
  const vector = assetVectorDescriptor(type);
  if (vector) return vector;
  if (type === 'integer') return freeze({ kind: 'scalar', unit: 'plain', integral: true, type });
  if (type === 'plain') return freeze({ kind: 'scalar', unit: 'plain', integral: false, type });
  if (SCALAR_UNITS.includes(type as ProgramUnit)) {
    const unit = type as AssetScalarUnit;
    return freeze({ kind: 'scalar', unit, integral: false, type: unit });
  }
  return null;
};

const assetScalarInfo = (type: AssetExpressionType): ScalarInfo | null => {
  const info = describeAssetType(type);
  return info?.kind === 'scalar' ? info : null;
};

const assetVectorInfo = (type: AssetExpressionType): VectorInfo | null => {
  const info = describeAssetType(type);
  return info?.kind === 'vector' ? info : null;
};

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

export const isAssetNumberValueShape = (value: AssetNumberValue): boolean => {
  if (!value || typeof value !== 'object' || value.kind !== 'number' || !value.value) return false;
  const { numerator, denominator, unit } = value.value;
  if (
    !isValidExactInput(numerator, denominator, unit) ||
    denominator <= 0n ||
    !isExactWithinBudget(numerator, denominator)
  ) {
    return false;
  }
  const expected = unit === 'plain' ? 'integer' : unit;
  return value.type === expected && (unit !== 'plain' || denominator === 1n);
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
  if (
    !value ||
    typeof value !== 'object' ||
    !isValidExactInput(value.numerator, value.denominator, value.unit) ||
    value.denominator <= 0n ||
    !isExactWithinBudget(value.numerator, value.denominator)
  ) {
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

const valueFromExact = (value: AssetExactNumber): AssetNumberValue | null => {
  if (
    !value ||
    !isValidExactInput(value.numerator, value.denominator, value.unit) ||
    value.denominator <= 0n ||
    !isExactWithinBudget(value.numerator, value.denominator) ||
    (value.unit === 'plain' && value.denominator !== 1n)
  ) {
    return null;
  }
  return assetNumberValue(value);
};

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

const fitsExpected = (
  actual: AssetExpressionType,
  expected: AssetExpressionType | undefined,
  span: SourceSpan,
  diagnostics: AssetValueDiagnostic[],
): boolean => {
  if (expected === undefined || assetTypeCompatible(actual, expected)) return true;
  diagnostics.push(
    diag(
      'asset.value.type-mismatch',
      `Expression type "${actual}" does not satisfy expected type "${expected}".`,
      span,
    ),
  );
  return false;
};

type AnyExpr = ProgramExpr | AssetTypedExpression;
type Expected = AssetExpressionType | undefined;
type Expectations = Expected | readonly Expected[];

const childrenOf = <E extends AnyExpr>(expression: E): readonly E[] => {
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
  const vecInfo = expected ? assetVectorInfo(expected) : null;
  if (!vecInfo || (expr.operator !== '*' && expr.operator !== '/')) return undefined;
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
  const info = expected ? assetVectorInfo(expected) : null;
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
  if (expr.name === 'vec2') return expectedComponent(expected, 2);
  if (expr.name === 'vec3') return expectedComponent(expected, 3);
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
    diagnostics.push(
      diag(
        'asset.value.invalid-number',
        'Numeric literal has an invalid exact shape or unit.',
        expr.span,
      ),
    );
    return null;
  }
  if (!isExactWithinBudget(expr.numerator, expr.denominator)) {
    diagnostics.push(
      diag(
        'asset.value.rational-limit',
        'Numeric literal exceeds the exact arithmetic budget.',
        expr.span,
      ),
    );
    return null;
  }
  try {
    return assetExactNumber(expr.numerator, expr.denominator, expr.unit);
  } catch (error) {
    const limited = error instanceof AssetValueNumericLimitError;
    diagnostics.push(
      diag(
        limited ? 'asset.value.rational-limit' : 'asset.value.invalid-number',
        limited
          ? 'Numeric literal exceeds the exact arithmetic budget.'
          : 'Numeric literal has an invalid exact shape or unit.',
        expr.span,
      ),
    );
    return null;
  }
};

const typeNumberNode = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const initial = validateNumberLiteral(expr, diagnostics);
  if (!initial) return null;
  const defaultType: AssetExpressionScalarType =
    initial.unit === 'plain' ? (initial.denominator === 1n ? 'integer' : 'plain') : initial.unit;
  if (expected === undefined) {
    return freeze({
      kind: 'number',
      type: defaultType,
      value: initial,
      span: immutableSpan(expr.span),
    });
  }
  const expectedInfo = assetScalarInfo(expected);
  if (!expectedInfo) {
    diagnostics.push(
      diag(
        'asset.value.type-mismatch',
        'A scalar literal cannot satisfy a vector or aggregate type.',
        expr.span,
      ),
    );
    return null;
  }
  if (initial.unit === 'plain' && expr.rawUnit === '' && expectedInfo.unit !== 'plain') {
    return freeze({
      kind: 'number',
      type: expectedInfo.type,
      value: assetExactNumber(initial.numerator, initial.denominator, expectedInfo.unit),
      span: immutableSpan(expr.span),
    });
  }
  if (
    initial.unit === expectedInfo.unit &&
    (!expectedInfo.integral || initial.denominator === 1n)
  ) {
    return freeze({
      kind: 'number',
      type: expectedInfo.type,
      value: initial,
      span: immutableSpan(expr.span),
    });
  }
  diagnostics.push(
    diag(
      'asset.value.unit-mismatch',
      `Numeric literal unit does not satisfy expected type "${expected}".`,
      expr.span,
    ),
  );
  return null;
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
    diagnostics.push(
      diag(
        'asset.value.unit-mismatch',
        'Division requires a plain divisor or matching units.',
        expr.span,
      ),
    );
    return null;
  }
  if (l.unit === 'plain' && r.unit === 'ratio') return 'ratio';
  if (r.unit !== l.unit || l.unit === 'ratio') return l.type;
  const ln = left.kind === 'number' ? left.value : null;
  const rn = right.kind === 'number' ? right.value : null;
  if (!ln || !rn || rn.numerator === 0n) {
    diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'A plain division result requires an exact integral result or dimensional context.',
        expr.span,
      ),
    );
    return null;
  }
  const exact = exactQuotient(ln, rn, 'plain');
  if (!exact.ok) {
    diagnostics.push(diag(`asset.value.${exact.error}`, exact.message, expr.span));
    return null;
  }
  if (exact.value.denominator !== 1n) {
    diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'A plain division result must be an exact integer.',
        expr.span,
      ),
    );
    return null;
  }
  return 'integer';
};

const resolveScalarMulType = (
  span: SourceSpan,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  const lDim = l.unit !== 'plain' && l.unit !== 'ratio';
  const rDim = r.unit !== 'plain' && r.unit !== 'ratio';
  if (lDim && rDim) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        'Multiplication may have at most one dimensional operand.',
        span,
      ),
    );
    return null;
  }
  if (l.unit === 'plain') return r.type;
  if (r.unit === 'plain') return l.type;
  return l.unit === 'ratio' ? r.type : l.type;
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
    if (l.unit !== r.unit) {
      diagnostics.push(
        diag(
          'asset.value.unit-mismatch',
          'Arithmetic operands must use compatible units.',
          expr.span,
        ),
      );
      return null;
    }
    return l.unit === 'plain' && l.integral && r.integral ? 'integer' : l.unit;
  }
  if (expr.operator === '*') return resolveScalarMulType(expr.span, l, r, diagnostics);
  if (expr.operator === '/') return typedScalarDivision(expr, left, right, l, r, diagnostics);
  if (l.unit !== 'plain' || r.unit !== 'plain' || !l.integral || !r.integral) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        'Remainder requires exact integer plain operands.',
        expr.span,
      ),
    );
    return null;
  }
  return 'integer';
};

const typedScalarBinary = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  if (!l || !r || !ARITHMETIC_OPS.has(expr.operator)) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        `Operator "${expr.operator}" is not valid for these operand types.`,
        expr.span,
      ),
    );
    return null;
  }
  const type = resolveScalarOpType(expr, left, right, l, r, diagnostics);
  if (!type || !fitsExpected(type, expected, expr.span, diagnostics)) return null;
  return freeze({
    kind: 'binary',
    operator: expr.operator,
    left,
    right,
    type,
    span: immutableSpan(expr.span),
  });
};

const typedComparison = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const op = expr.operator;
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  const eq = op === '==' || op === '!=';
  const ok =
    l && r
      ? l.unit === r.unit
      : eq &&
        (assetTypeCompatible(left.type, right.type) || assetTypeCompatible(right.type, left.type));
  if (!ok || (!eq && (!l || !r))) {
    diagnostics.push(
      diag(
        'asset.value.type-mismatch',
        'Comparison operands must have compatible numeric or equality types.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected('bool', expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: op,
        left,
        right,
        type: 'bool',
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedVectorPair = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  lv: VectorInfo,
  rv: VectorInfo,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (lv.arity !== rv.arity || lv.component !== rv.component) {
    diagnostics.push(
      diag(
        'asset.value.unit-mismatch',
        'Vector operands must have the same shape and unit.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(lv.type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: expr.operator,
        left,
        right,
        type: lv.type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedVectorScale = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  lv: VectorInfo | null,
  rv: VectorInfo | null,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const vec = (lv ?? rv)!;
  const scalar = lv ? assetScalarInfo(right.type) : assetScalarInfo(left.type);
  if (
    !scalar ||
    (scalar.unit !== 'plain' && scalar.unit !== 'ratio') ||
    (expr.operator === '/' && !lv)
  ) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        'Vector scaling requires a plain or ratio scalar operand.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(vec.type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: expr.operator,
        left,
        right,
        type: vec.type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedBinary = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const op = expr.operator;
  if (COMPARISON_OPS.has(op)) return typedComparison(expr, left, right, expected, diagnostics);
  const lv = assetVectorInfo(left.type);
  const rv = assetVectorInfo(right.type);
  if ((op === '+' || op === '-') && lv && rv)
    return typedVectorPair(expr, left, right, lv, rv, expected, diagnostics);
  if ((op === '*' || op === '/') && (lv || rv))
    return typedVectorScale(expr, left, right, lv, rv, expected, diagnostics);
  return typedScalarBinary(expr, left, right, expected, diagnostics);
};

const typedVectorCall = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  name: 'vec2' | 'vec3',
  children: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const arity = name === 'vec2' ? 2 : 3;
  if (children.length !== arity) {
    diagnostics.push(
      diag('asset.value.invalid-call', `${name} requires exactly ${arity} arguments.`, expr.span),
    );
    return null;
  }
  const comps = children.map((c) => assetScalarInfo(c.type)?.type ?? null);
  const comp = comps.some((c) => c === null)
    ? null
    : sharedVectorComponent(comps as AssetExpressionScalarType[]);
  const type = comp ? assetVectorType(arity, comp) : null;
  if (!type) {
    diagnostics.push(
      diag(
        'asset.value.invalid-vector',
        'Vector arguments must be numeric with one shared unit.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'call',
        name,
        args: freeze([...children]),
        type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedNumericCall = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  name: NumericCallName,
  children: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const arityOk =
    name === 'abs'
      ? children.length === 1
      : name === 'clamp'
        ? children.length === 3
        : children.length >= 1;
  if (!arityOk) {
    diagnostics.push(
      diag('asset.value.invalid-call', `${name} received an invalid argument count.`, expr.span),
    );
    return null;
  }
  const first = assetScalarInfo(children[0]!.type);
  if (!first || children.some((c) => assetScalarInfo(c.type)?.unit !== first.unit)) {
    diagnostics.push(
      diag(
        'asset.value.unit-mismatch',
        `${name} arguments must use one shared numeric unit.`,
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(first.type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'call',
        name,
        args: freeze([...children]),
        type: first.type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedCall = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  children: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (isDesignCall(expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name];
    if (children.length !== inputs.length || children.some((c, i) => c.type !== inputs[i])) {
      diagnostics.push(
        diag(
          'asset.value.invalid-call',
          `${expr.name} requires (${inputs.join(', ')}).`,
          expr.span,
        ),
      );
      return null;
    }
    return fitsExpected(type, expected, expr.span, diagnostics)
      ? freeze({
          kind: 'call',
          name: expr.name,
          args: freeze([...children]),
          type,
          span: immutableSpan(expr.span),
        })
      : null;
  }
  if (expr.name === 'vec2' || expr.name === 'vec3')
    return typedVectorCall(expr, expr.name, children, expected, diagnostics);
  if (isNumericCall(expr.name))
    return typedNumericCall(expr, expr.name, children, expected, diagnostics);
  diagnostics.push(
    diag('asset.value.unknown-call', `Unknown expression function "${expr.name}".`, expr.span),
  );
  return null;
};

const typedVectorExpr = (
  expr: Extract<ProgramExpr, { readonly kind: 'vector' }>,
  typed: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const comps = typed.map((c) => assetScalarInfo(c.type)?.type ?? null);
  const comp =
    (typed.length === 2 || typed.length === 3 || typed.length === 4) &&
    !comps.some((c) => c === null)
      ? sharedVectorComponent(comps as AssetExpressionScalarType[])
      : null;
  const type = comp ? assetVectorType(typed.length, comp) : null;
  if (!type) {
    diagnostics.push(
      diag(
        'asset.value.invalid-vector',
        'Vector components must be numeric with one shared unit.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(type, expected, expr.span, diagnostics)
    ? freeze({ kind: 'vector', type, values: freeze([...typed]), span: immutableSpan(expr.span) })
    : null;
};

const typedMemberExpr = (
  expr: Extract<ProgramExpr, { readonly kind: 'member' }>,
  object: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const info = assetVectorInfo(object.type);
  const index = expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2;
  if (!info || index >= info.arity) {
    diagnostics.push(
      diag(
        'asset.value.invalid-member',
        'Vector member access requires a valid vector component.',
        expr.span,
      ),
    );
    return null;
  }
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
  if (expr.kind === 'unary') {
    const operand = assetScalarInfo(typed[0]!.type);
    if (!operand) {
      diagnostics.push(
        diag(
          'asset.value.invalid-operator',
          'Unary operators require a numeric operand.',
          expr.span,
        ),
      );
      return null;
    }
    return fitsExpected(operand.type, expected, expr.span, diagnostics)
      ? freeze({
          kind: 'unary',
          operator: expr.operator,
          operand: typed[0]!,
          type: operand.type,
          span: immutableSpan(expr.span),
        })
      : null;
  }
  if (expr.kind === 'vector') return typedVectorExpr(expr, typed, expected, diagnostics);
  if (expr.kind === 'call') return typedCall(expr, typed, expected, diagnostics);
  if (expr.kind === 'member') return typedMemberExpr(expr, typed[0]!, expected, diagnostics);
  if (expr.kind === 'binary') return typedBinary(expr, typed[0]!, typed[1]!, expected, diagnostics);
  return null;
};

const compileColorLeaf = (
  current: Extract<ProgramExpr, { readonly kind: 'color' }>,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (!isAssetColorLiteral(current.value)) {
    diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'Color literal must be a six-digit hexadecimal value.',
        current.span,
      ),
    );
    return null;
  }
  return fitsExpected('color', expected, current.span, diagnostics)
    ? freeze({
        kind: 'color',
        type: 'color',
        value: current.value,
        span: immutableSpan(current.span),
      })
    : null;
};

const compileNameLeaf = (
  current: Extract<ProgramExpr, { readonly kind: 'name' }>,
  expected: Expected,
  environment: AssetExpressionTypeEnvironment,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (!environment.has(current.value)) {
    diagnostics.push(
      diag(
        'asset.value.unknown-name',
        'Unknown expression name "' + current.value + '".',
        current.span,
      ),
    );
    return null;
  }
  const type = environment.get(current.value);
  if (type === undefined || describeAssetType(type) === null) {
    diagnostics.push(
      diag(
        'asset.value.invalid-environment',
        'Expression name "' + current.value + '" has an invalid closed type.',
        current.span,
      ),
    );
    return null;
  }
  if (!fitsExpected(type, expected, current.span, diagnostics)) return null;
  return freeze({ kind: 'name', name: current.value, type, span: immutableSpan(current.span) });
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
  if (current.kind === 'boolean') {
    return fitsExpected('bool', expected, current.span, diagnostics)
      ? freeze({
          kind: 'boolean',
          type: 'bool',
          value: current.value,
          span: immutableSpan(current.span),
        })
      : null;
  }
  if (current.kind === 'color') return compileColorLeaf(current, expected, diagnostics);
  if (current.kind === 'string') {
    return fitsExpected('string', expected, current.span, diagnostics)
      ? freeze({
          kind: 'string',
          type: 'string',
          value: current.value,
          span: immutableSpan(current.span),
        })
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
    children: childrenOf(current),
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
  const result = c.values.get(expression)?.get(expected ?? '');
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  if (!result) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.invalid-type', 'Expression could not be typed.', expression.span),
      ]),
    });
  }
  return freeze({ ok: true, value: result });
};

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
  const num = valueFromExact({ numerator: value.numerator, denominator: value.denominator, unit });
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
    return { ok: true, value: assetVectorValue(childValues as AssetNumberValue[], info.type) };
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
  const c: EvalCtx = { environment, values: new Map(), active: new Set(), diagnostics: [] };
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
