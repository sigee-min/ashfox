import { exactNumber, isExactWithinBudget } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { AssetValueType as ContractAssetValueType } from '../../../project/program/asset/contract';
import type { ProgramUnit } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';

export type AssetScalarUnit = ProgramUnit;
export type AssetScalarValueType = Extract<
  ContractAssetValueType,
  'unit' | 'texel' | 'degree' | 'second' | 'ratio' | 'integer'
>;
type VecCompType = Extract<ContractAssetValueType, 'unit' | 'texel' | 'degree' | 'ratio'>;
export type ScalarExprType = AssetScalarValueType | 'plain';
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
export type ValueEnv = ReadonlyMap<string, AssetValue>;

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

export type ScalarInfo = Readonly<{
  unit: AssetScalarUnit;
  integral: boolean;
  type: ScalarExprType;
}>;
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

export const scalarInfo = (type: AssetExpressionType): ScalarInfo | null =>
  Object.hasOwn(SCALAR_INFOS, type) ? SCALAR_INFOS[type as ScalarExprType] : null;

export const isClosedType = (type: AssetExpressionType): boolean =>
  type === 'bool' ||
  type === 'color' ||
  type === 'string' ||
  VECTOR_SHAPES_BY_TYPE.has(type) ||
  Object.hasOwn(SCALAR_INFOS, type);

export const vectorType = (arity: number, component: VecCompType): AssetVectorValueType | null =>
  ASSET_VECTOR_SHAPES.find((s) => s.arity === arity && s.component === component)?.type ?? null;

export const typeCompatible = (
  actual: AssetExpressionType,
  expected: AssetExpressionType,
): boolean => actual === expected || (expected === 'plain' && actual === 'integer');

export const vecCompUnit = (unit: AssetScalarUnit): VecCompType | null =>
  unit === 'unit' || unit === 'texel' || unit === 'degree' || unit === 'ratio' ? unit : null;

export const sharedVecComp = (values: readonly ScalarExprType[]): VecCompType | null => {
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

export const isScalarUnit = (unit: unknown): unit is AssetScalarUnit =>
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

export const valueFromExact = (v: AssetExactNumber): AssetNumberValue | null => {
  try {
    return assetNumberValue(v);
  } catch {
    return null;
  }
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
