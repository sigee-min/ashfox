import { freeze } from '../../../../immutable';
import type { ProgramUnit } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import {
  ASSET_VECTOR_SHAPES,
  assetVectorDescriptor,
  type AssetExactNumber,
  type AssetExpressionScalarType,
  type AssetExpressionType,
  type AssetScalarUnit,
  type AssetValueDiagnostic,
  type AssetValueDiagnosticCode,
  type AssetVectorComponentType,
  type AssetVectorValueType,
} from './contract';

export type AssetTypeInfo =
  | Readonly<{
      readonly kind: 'scalar';
      readonly unit: AssetScalarUnit;
      readonly integral: boolean;
      readonly type: AssetExpressionScalarType;
    }>
  | Readonly<{
      readonly kind: 'vector';
      readonly arity: 2 | 3 | 4;
      readonly component: AssetVectorComponentType | 'plain';
      readonly type: AssetVectorValueType;
    }>
  | Readonly<{
      readonly kind: 'bool' | 'color' | 'string';
      readonly type: 'bool' | 'color' | 'string';
    }>;

const describeAssetType = (type: AssetExpressionType): AssetTypeInfo | null => {
  if (type === 'bool' || type === 'color' || type === 'string') return freeze({ kind: type, type });
  const vector = assetVectorDescriptor(type);
  if (vector !== null) return vector;
  if (type === 'integer') return freeze({ kind: 'scalar', unit: 'plain', integral: true, type });
  if (type === 'plain') return freeze({ kind: 'scalar', unit: 'plain', integral: false, type });
  const units: readonly ProgramUnit[] = ['unit', 'texel', 'degree', 'second', 'ratio'];
  if (!units.includes(type as ProgramUnit)) return null;
  const unit = type as AssetScalarUnit;
  return freeze({ kind: 'scalar', unit, integral: false, type: unit });
};

export const isAssetExpressionType = (type: AssetExpressionType): boolean =>
  describeAssetType(type) !== null;

export const assetVectorType = (
  arity: number,
  component: AssetVectorComponentType,
): AssetVectorValueType | null => {
  for (const shape of ASSET_VECTOR_SHAPES) {
    if (shape.arity === arity && shape.component === component) {
      return shape.type;
    }
  }
  return null;
};

export const assetTypeCompatible = (
  actual: AssetExpressionType,
  expected: AssetExpressionType,
): boolean => {
  if (actual === expected || (expected === 'plain' && actual === 'integer')) return true;
  const left = describeAssetType(actual);
  const right = describeAssetType(expected);
  return (
    left?.kind === 'vector' &&
    right?.kind === 'vector' &&
    left.arity === right.arity &&
    left.component === right.component
  );
};

export const assetVectorComponent = (
  values: readonly AssetExpressionScalarType[],
): AssetVectorComponentType | 'plain' | null => {
  if (values.length === 0) return null;
  const first = describeAssetType(values[0]!);
  if (first?.kind !== 'scalar') return null;
  const componentUnit = first.unit;
  if (first.unit === 'plain') return null;
  const vectorUnit = (unit: AssetScalarUnit): unit is AssetVectorComponentType =>
    unit === 'unit' || unit === 'texel' || unit === 'degree' || unit === 'ratio';
  if (!vectorUnit(first.unit)) return null;
  let component: AssetVectorComponentType = first.unit;
  for (const type of values.slice(1)) {
    const info = describeAssetType(type);
    if (
      info?.kind !== 'scalar' ||
      !vectorUnit(info.unit) ||
      info.unit !== componentUnit ||
      info.type === 'integer' ||
      info.type === 'plain'
    )
      return null;
    component = info.unit;
  }
  return component;
};

export const assetVectorInfo = (
  type: AssetExpressionType,
): Extract<AssetTypeInfo, { readonly kind: 'vector' }> | null => {
  const info = describeAssetType(type);
  return info?.kind === 'vector' ? info : null;
};

export const assetScalarInfo = (
  type: AssetExpressionType,
): Extract<AssetTypeInfo, { readonly kind: 'scalar' }> | null => {
  const info = describeAssetType(type);
  return info?.kind === 'scalar' ? info : null;
};

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

/** Safe operands and a positive divisor guarantee a finite result, exact for integers. */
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

/** Detached immutable copy of a source span for diagnostics. */
export const immutableSpan = (span: SourceSpan): SourceSpan =>
  freeze({
    start: freeze({ offset: span.start.offset, line: span.start.line, column: span.start.column }),
    end: freeze({ offset: span.end.offset, line: span.end.line, column: span.end.column }),
  });

export const diagnostic = (
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): AssetValueDiagnostic => freeze({ code, message, span: immutableSpan(span) });

/** Records a type-mismatch diagnostic unless `actual` satisfies `expected`. */
export const fitsExpected = (
  actual: AssetExpressionType,
  expected: AssetExpressionType | undefined,
  span: SourceSpan,
  diagnostics: AssetValueDiagnostic[],
): boolean => {
  if (expected === undefined || assetTypeCompatible(actual, expected)) return true;
  diagnostics.push(
    diagnostic(
      'asset.value.type-mismatch',
      'Expression type "' + actual + '" does not satisfy expected type "' + expected + '".',
      span,
    ),
  );
  return false;
};
