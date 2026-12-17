import { exactNumber, isExactWithinBudget } from '@ashfox/internal-contracts';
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
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetValueDiagnostic[];
    }>;

export type AssetExpressionCompileResult = AssetValueResult<AssetTypedExpression>;
export type AssetExpressionEvaluationResult = AssetValueResult<AssetValue>;
export type AssetCanonicalNumberResult = AssetValueResult<number>;

export interface AssetCanonicalNumberBoundary {
  readonly minimum: number;
  readonly maximum: number;
  readonly integral: boolean;
}

type DesignCallName = keyof typeof DESIGN_SIGNATURES;
export type NumericCallName = 'abs' | 'clamp' | 'min' | 'max';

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
  | (AssetTypedExpressionBase & {
      readonly kind: 'name';
      readonly name: string;
    })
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

export type ScalarInfo = Readonly<{
  readonly kind: 'scalar';
  readonly unit: AssetScalarUnit;
  readonly integral: boolean;
  readonly type: AssetExpressionScalarType;
}>;
export type VectorInfo = (typeof ASSET_VECTOR_SHAPES)[number];
type AssetTypeInfo =
  | ScalarInfo
  | VectorInfo
  | Readonly<{
      readonly kind: 'bool' | 'color' | 'string';
      readonly type: 'bool' | 'color' | 'string';
    }>;

export type OpResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: AssetValueDiagnosticCode;
      readonly message: string;
    };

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
export const COMPARISON_OPS = new Set<ProgramBinaryOperator>(['==', '!=', '<', '<=', '>', '>=']);
export const ARITHMETIC_OPS = new Set<ProgramBinaryOperator>(['+', '-', '*', '/', '%']);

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
export const DESIGN_SIGNATURES = {
  texels: {
    inputs: ['unit', 'integer'] as const,
    type: 'texel' as const,
    contextual: false,
  },
  mirror_x: mirrorSig,
  mirror_y: mirrorSig,
  mirror_z: mirrorSig,
  box_origin: {
    inputs: ['vec3<unit>', 'vec3<unit>', 'vec3<ratio>'] as const,
    type: 'vec3<unit>' as const,
    contextual: true,
  },
} as const;

export const isDesignCall = (name: string): name is DesignCallName =>
  Object.hasOwn(DESIGN_SIGNATURES, name);
export const isNumericCall = (name: string): name is NumericCallName =>
  name === 'abs' || name === 'clamp' || name === 'min' || name === 'max';

// --- Exact values, constructors and type descriptors ---

export const isAssetScalarUnit = (value: AssetScalarUnit): boolean => SCALAR_UNITS.includes(value);
export const isAssetColorLiteral = (value: string): boolean =>
  typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);

export const isValidExactInput = (n: bigint, d: bigint, unit: AssetScalarUnit): boolean =>
  typeof n === 'bigint' && typeof d === 'bigint' && isAssetScalarUnit(unit);

export const assetVectorDescriptor = (type: AssetExpressionType): VectorInfo | null =>
  VECTOR_SHAPES_BY_TYPE.get(type) ?? null;

export const describeAssetType = (type: AssetExpressionType): AssetTypeInfo | null => {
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

export const assetScalarInfo = (type: AssetExpressionType): ScalarInfo | null => {
  const info = describeAssetType(type);
  return info?.kind === 'scalar' ? info : null;
};

export const assetVectorInfo = (type: AssetExpressionType): VectorInfo | null => {
  const info = describeAssetType(type);
  return info?.kind === 'vector' ? info : null;
};

export const assetVectorType = (
  arity: number,
  component: AssetVectorComponentType,
): AssetVectorValueType | null =>
  ASSET_VECTOR_SHAPES.find((s) => s.arity === arity && s.component === component)?.type ?? null;

export const assetTypeCompatible = (
  actual: AssetExpressionType,
  expected: AssetExpressionType,
): boolean => actual === expected || (expected === 'plain' && actual === 'integer');

export const vectorComponentUnit = (unit: AssetScalarUnit): AssetVectorComponentType | null =>
  unit === 'unit' || unit === 'texel' || unit === 'degree' || unit === 'ratio' ? unit : null;

export const sharedVectorComponent = (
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

export const NUMBER_BOUNDARY: AssetCanonicalNumberBoundary = Object.freeze({
  minimum: -Number.MAX_SAFE_INTEGER,
  maximum: Number.MAX_SAFE_INTEGER,
  integral: false,
});

export const addExactNumber = (left: AssetExactNumber, right: AssetExactNumber): AssetExactNumber =>
  assetExactNumber(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
    left.unit,
  );

export const compareExactNumbers = (
  left: AssetExactNumber,
  right: AssetExactNumber,
): -1 | 0 | 1 | null => {
  if (left.unit !== right.unit || left.denominator <= 0n || right.denominator <= 0n) return null;
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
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

export const assetColorValue = (value: string): AssetColorValue => {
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
  return Object.freeze({
    kind: 'vector',
    type,
    values: Object.freeze(entries),
  });
};

export const valueFromExact = (value: AssetExactNumber): AssetNumberValue | null => {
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

export const immutableSpan = (span: SourceSpan): SourceSpan =>
  freeze({
    start: freeze({
      offset: span.start.offset,
      line: span.start.line,
      column: span.start.column,
    }),
    end: freeze({
      offset: span.end.offset,
      line: span.end.line,
      column: span.end.column,
    }),
  });

export const diag = (
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): AssetValueDiagnostic => freeze({ code, message, span: immutableSpan(span) });

export const fitsExpected = (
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
export type Expected = AssetExpressionType | undefined;
export type Expectations = Expected | readonly Expected[];

export const childrenOf = <E extends AnyExpr>(expression: E): readonly E[] => {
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

export const expectedAt = (expectations: Expectations, index: number): Expected =>
  typeof expectations === 'object' ? expectations[index] : expectations;

export const walkExpression = <E extends AnyExpr>(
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
    branch: {
      readonly children: readonly E[];
      readonly expectations: Expectations;
    },
  ) => void,
): void => {
  const pending: {
    expression: E;
    expected: Expected;
    branch: {
      readonly children: readonly E[];
      readonly expectations: Expectations;
    };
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
