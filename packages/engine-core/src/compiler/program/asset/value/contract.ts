import type {
  ProgramBinaryOperator,
  ProgramUnit,
} from '../../../../project/program/syntax/contract';
import type { AssetValueType as ContractAssetValueType } from '../../../../project/program/asset/contract';
import type { SourceSpan } from '../../../../project/source/contract';

/**
 * The asset compiler keeps source numbers exact until the canonical product
 * boundary.  `plain` is an intermediate dimension used while an expression
 * is being inferred; `integer` is the closed ABI type for an integral plain
 * number.
 */
export type AssetScalarUnit = ProgramUnit;
export type AssetScalarValueType = Extract<
  ContractAssetValueType,
  'unit' | 'texel' | 'degree' | 'second' | 'ratio' | 'integer'
>;
export type AssetVectorComponentType = Extract<
  ContractAssetValueType,
  'unit' | 'texel' | 'degree' | 'ratio'
>;
/** Plain is private expression metadata; it is not a HIR/AssetValue ABI type. */
export type AssetExpressionScalarType = AssetScalarValueType | 'plain';

export type AssetVectorValueType = (typeof ASSET_VECTOR_SHAPES)[number]['type'];

/** Closed compiler expression types. */
export type AssetExpressionType = ContractAssetValueType | 'plain';

/** A source-facing root expectation is always a closed HIR value type. */
export type AssetExpectedType = ContractAssetValueType;

export interface AssetExactNumber {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly unit: AssetScalarUnit;
}

/** Exact arithmetic is bounded before any target-side number conversion. */
export const ASSET_EXACT_INTEGER_BITS = 512;
const ASSET_EXACT_INTEGER_LIMIT = 1n << BigInt(ASSET_EXACT_INTEGER_BITS);
const ASSET_EXACT_INTEGER_MINIMUM = -ASSET_EXACT_INTEGER_LIMIT;

export class AssetValueNumericLimitError extends Error {
  constructor() {
    super('Exact numeric value exceeds the asset arithmetic budget.');
    this.name = 'AssetValueNumericLimitError';
  }
}

export const isAssetScalarUnit = (value: AssetScalarUnit): boolean =>
  value === 'plain' ||
  value === 'unit' ||
  value === 'texel' ||
  value === 'degree' ||
  value === 'second' ||
  value === 'ratio';

export const isAssetExactNumberInput = (
  numerator: bigint,
  denominator: bigint,
  unit: AssetScalarUnit,
): boolean =>
  typeof numerator === 'bigint' && typeof denominator === 'bigint' && isAssetScalarUnit(unit);

export const isAssetExactNumberWithinBudget = (numerator: bigint, denominator: bigint): boolean =>
  typeof numerator === 'bigint' &&
  typeof denominator === 'bigint' &&
  numerator > ASSET_EXACT_INTEGER_MINIMUM &&
  numerator < ASSET_EXACT_INTEGER_LIMIT &&
  denominator > ASSET_EXACT_INTEGER_MINIMUM &&
  denominator < ASSET_EXACT_INTEGER_LIMIT;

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

const vectorShape = <
  Type extends Exclude<ContractAssetValueType, AssetScalarValueType | 'bool' | 'color' | 'string'>,
>(
  type: Type,
  arity: 2 | 3 | 4,
  component: AssetVectorComponentType,
) => Object.freeze({ kind: 'vector' as const, arity, component, type });

export const ASSET_VECTOR_SHAPES = Object.freeze([
  vectorShape('vec2<unit>', 2, 'unit'),
  vectorShape('vec2<ratio>', 2, 'ratio'),
  vectorShape('vec2<texel>', 2, 'texel'),
  vectorShape('vec3<unit>', 3, 'unit'),
  vectorShape('vec3<degree>', 3, 'degree'),
  vectorShape('vec3<ratio>', 3, 'ratio'),
  vectorShape('texel_rect', 4, 'texel'),
]);

type AssetVectorDescriptor = (typeof ASSET_VECTOR_SHAPES)[number];

const VECTOR_SHAPES_BY_TYPE: ReadonlyMap<AssetExpressionType, AssetVectorDescriptor> = new Map(
  ASSET_VECTOR_SHAPES.map((shape) => [shape.type, shape]),
);

export const assetVectorDescriptor = (type: AssetExpressionType): AssetVectorDescriptor | null =>
  VECTOR_SHAPES_BY_TYPE.get(type) ?? null;

export const isAssetColorLiteral = (value: string): boolean =>
  typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);

export const isAssetNumberValueShape = (value: AssetNumberValue): boolean => {
  if (
    value === null ||
    typeof value !== 'object' ||
    value.kind !== 'number' ||
    value.value === null ||
    typeof value.value !== 'object'
  )
    return false;
  const exact = value.value;
  if (
    !isAssetExactNumberInput(exact.numerator, exact.denominator, exact.unit) ||
    exact.denominator <= 0n ||
    !isAssetExactNumberWithinBudget(exact.numerator, exact.denominator)
  )
    return false;
  const expected = exact.unit === 'plain' ? 'integer' : exact.unit;
  return value.type === expected && (exact.unit !== 'plain' || exact.denominator === 1n);
};

export type AssetValue =
  AssetNumberValue | AssetBooleanValue | AssetColorValue | AssetStringValue | AssetVectorValue;

interface AssetTypedExpressionBase {
  readonly span: SourceSpan;
  readonly type: AssetExpressionType;
}

interface AssetTypedNumberExpression extends AssetTypedExpressionBase {
  readonly kind: 'number';
  readonly type: AssetExpressionScalarType;
  readonly value: AssetExactNumber;
}

interface AssetTypedBooleanExpression extends AssetTypedExpressionBase {
  readonly kind: 'boolean';
  readonly type: 'bool';
  readonly value: boolean;
}

interface AssetTypedColorExpression extends AssetTypedExpressionBase {
  readonly kind: 'color';
  readonly type: 'color';
  readonly value: string;
}

interface AssetTypedStringExpression extends AssetTypedExpressionBase {
  readonly kind: 'string';
  readonly type: 'string';
  readonly value: string;
}

interface AssetTypedNameExpression extends AssetTypedExpressionBase {
  readonly kind: 'name';
  readonly name: string;
}

interface AssetTypedUnaryExpression extends AssetTypedExpressionBase {
  readonly kind: 'unary';
  readonly operator: '+' | '-';
  readonly operand: AssetTypedExpression;
}

interface AssetTypedBinaryExpression extends AssetTypedExpressionBase {
  readonly kind: 'binary';
  readonly operator: ProgramBinaryOperator;
  readonly left: AssetTypedExpression;
  readonly right: AssetTypedExpression;
}

interface AssetTypedVectorExpression extends AssetTypedExpressionBase {
  readonly kind: 'vector';
  readonly values: readonly AssetTypedExpression[];
}

export interface AssetTypedCallExpression extends AssetTypedExpressionBase {
  readonly kind: 'call';
  readonly name:
    | 'vec2'
    | 'vec3'
    | 'abs'
    | 'min'
    | 'max'
    | 'clamp'
    | 'texels'
    | 'mirror_x'
    | 'mirror_y'
    | 'mirror_z'
    | 'box_origin';
  readonly args: readonly AssetTypedExpression[];
}

interface AssetTypedMemberExpression extends AssetTypedExpressionBase {
  readonly kind: 'member';
  readonly object: AssetTypedExpression;
  readonly member: 'x' | 'y' | 'z';
}

export type AssetTypedExpression =
  | AssetTypedNumberExpression
  | AssetTypedBooleanExpression
  | AssetTypedColorExpression
  | AssetTypedStringExpression
  | AssetTypedNameExpression
  | AssetTypedUnaryExpression
  | AssetTypedBinaryExpression
  | AssetTypedVectorExpression
  | AssetTypedCallExpression
  | AssetTypedMemberExpression;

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

/** The only permitted exact-to-JavaScript-number boundary. */
export interface AssetCanonicalNumberBoundary {
  readonly minimum: number;
  readonly maximum: number;
  /** Integral boundaries require an exact safe integer result. */
  readonly integral: boolean;
}

/** Positive greatest common divisor; two zeros share the neutral divisor `1n`. */
export const assetExactDivisor = (first: bigint, second: bigint): bigint => {
  let left = first < 0n ? -first : first;
  let right = second < 0n ? -second : second;
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left === 0n ? 1n : left;
};

/** Construct a normalized, immutable exact number. */
export const assetExactNumber = (
  numerator: bigint,
  denominator: bigint,
  unit: AssetScalarUnit,
): AssetExactNumber => {
  if (!isAssetExactNumberInput(numerator, denominator, unit)) {
    throw new Error('Exact number has an invalid numeric shape or unit.');
  }
  if (denominator === 0n) throw new Error('Exact number denominator cannot be zero.');
  if (!isAssetExactNumberWithinBudget(numerator, denominator)) {
    throw new AssetValueNumericLimitError();
  }
  const positiveDenominator = denominator < 0n ? -denominator : denominator;
  const signedNumerator = denominator < 0n ? -numerator : numerator;
  // Integral inputs are already reduced after sign normalization.
  if (positiveDenominator === 1n)
    return Object.freeze({
      numerator: signedNumerator,
      denominator: 1n,
      unit,
    });
  const divisor = assetExactDivisor(signedNumerator, positiveDenominator);
  return Object.freeze({
    numerator: signedNumerator / divisor,
    denominator: positiveDenominator / divisor,
    unit,
  });
};

export const assetNumberValue = (value: AssetExactNumber): AssetNumberValue => {
  if (
    value === null ||
    typeof value !== 'object' ||
    !isAssetExactNumberInput(value.numerator, value.denominator, value.unit) ||
    value.denominator <= 0n ||
    !isAssetExactNumberWithinBudget(value.numerator, value.denominator)
  ) {
    throw new Error('Number value has an invalid exact numeric shape.');
  }
  if (value.unit === 'plain' && value.denominator !== 1n) {
    throw new Error('Non-integral plain numbers are expression-only values.');
  }
  const type: AssetScalarValueType = value.unit === 'plain' ? 'integer' : value.unit;
  return Object.freeze({
    kind: 'number',
    type,
    value: Object.freeze({
      numerator: value.numerator,
      denominator: value.denominator,
      unit: value.unit,
    }),
  });
};

export const assetBooleanValue = (value: boolean): AssetBooleanValue =>
  typeof value === 'boolean'
    ? Object.freeze({ kind: 'boolean', type: 'bool', value })
    : (() => {
        throw new Error('Boolean value has an invalid shape.');
      })();

export const assetColorValue = (value: string): AssetColorValue =>
  isAssetColorLiteral(value)
    ? Object.freeze({ kind: 'color', type: 'color', value })
    : (() => {
        throw new Error('Color value has an invalid shape.');
      })();

export const assetStringValue = (value: string): AssetStringValue =>
  typeof value === 'string'
    ? Object.freeze({ kind: 'string', type: 'string', value })
    : (() => {
        throw new Error('String value has an invalid shape.');
      })();

export const assetVectorValue = (
  values: readonly AssetNumberValue[],
  type: AssetVectorValueType,
): AssetVectorValue => {
  const info = assetVectorDescriptor(type);
  if (info === null || !Array.isArray(values) || values.length !== info.arity) {
    throw new Error('Vector value has an invalid shape.');
  }
  const entries: AssetNumberValue[] = [];
  for (const entry of values) {
    if (!isAssetNumberValueShape(entry) || entry.type !== info.component) {
      throw new Error('Vector value has an invalid component.');
    }
    entries.push(
      assetNumberValue(
        assetExactNumber(entry.value.numerator, entry.value.denominator, entry.value.unit),
      ),
    );
  }
  return Object.freeze({
    kind: 'vector',
    type,
    values: Object.freeze(entries),
  });
};
