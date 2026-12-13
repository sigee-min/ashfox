import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import type { AssetPropertyDecl, AssetValueType } from '../../../project/program/asset/contract';
import {
  assetExactNumber,
  type AssetNumberValue,
  type AssetExpressionTypeEnvironment,
  type AssetExpressionValueEnvironment,
  type AssetExpectedType,
  type AssetValue,
  type AssetScalarValueType,
  type AssetTypedExpression,
  type AssetValueDiagnostic,
} from './value/contract';
import { compileAssetExpression } from './value/compile';
import { evaluateAssetExpression } from './value/evaluate';
import type { AssetExactUnitVector } from './frame';

export type HirIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

const report = (
  path: string,
  diagnostics: readonly AssetValueDiagnostic[],
  issue: HirIssue,
): void => {
  for (const item of diagnostics) issue(path, item.span, item.code, item.message);
};

export const compileHirExpression = (
  expression: ProgramExpr,
  expected: AssetExpectedType,
  environment: AssetExpressionTypeEnvironment,
  path: string,
  issue: HirIssue,
): AssetTypedExpression | null => {
  const result = compileAssetExpression(expression, environment, expected);
  if (!result.ok) {
    report(path, result.diagnostics, issue);
    return null;
  }
  return result.value;
};

export const evaluateHirExpression = (
  expression: AssetTypedExpression,
  environment: AssetExpressionValueEnvironment,
  path: string,
  issue: HirIssue,
): AssetValue | null => {
  const result = evaluateAssetExpression(expression, environment);
  if (!result.ok) {
    report(path, result.diagnostics, issue);
    return null;
  }
  return result.value;
};

export const compileAndEvaluateHirExpression = (
  expression: ProgramExpr,
  expected: AssetValueType,
  types: AssetExpressionTypeEnvironment,
  values: AssetExpressionValueEnvironment,
  path: string,
  issue: HirIssue,
): AssetValue | null => {
  const typed = compileHirExpression(expression, expected, types, path, issue);
  return typed === null ? null : evaluateHirExpression(typed, values, path, issue);
};

export type Fraction = Pick<AssetNumberValue['value'], 'numerator' | 'denominator'>;
const emptyEnvironment: ReadonlyMap<string, never> = new Map<string, never>();

export const fractionToFloat = (value: Fraction): number =>
  Number(value.numerator) / Number(value.denominator);

export const toFloat = (value: AssetNumberValue): number => fractionToFloat(value.value);

export const evalNumber = (
  context: { readonly issue: HirIssue },
  state: { readonly path: string },
  expr: ProgramExpr,
  expectedType: AssetValueType,
): AssetNumberValue | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    emptyEnvironment,
    emptyEnvironment,
    state.path,
    context.issue,
  );
  return val?.kind === 'number' ? val : null;
};

export const evalScalar = (
  context: { readonly issue: HirIssue },
  state: { readonly path: string },
  expr: ProgramExpr,
  expectedType: AssetValueType,
): number | null => {
  const value = evalNumber(context, state, expr, expectedType);
  return value ? toFloat(value) : null;
};

export type ScalarCandidates = readonly [AssetScalarValueType, ...AssetScalarValueType[]];

export const evalOptionalScalar = (
  context: { readonly issue: HirIssue },
  state: { readonly path: string },
  prop: AssetPropertyDecl | undefined,
  types: ScalarCandidates,
): number | undefined => {
  if (!prop) return undefined;
  let firstFailure: Parameters<HirIssue> | undefined;
  const capture: HirIssue = (...args) => {
    firstFailure ??= args;
  };
  // Candidate order sets diagnostic priority only when every candidate fails.
  const local = { issue: capture };
  for (const type of types) {
    const value = evalScalar(local, state, prop.value, type);
    if (value !== null) return value;
  }
  if (firstFailure) context.issue(...firstFailure);
  return undefined;
};

export const exactUnitVector = (value: AssetValue): AssetExactUnitVector | null => {
  if (value.kind !== 'vector' || value.type !== 'vec3<unit>' || value.values.length !== 3) {
    return null;
  }
  if (value.values.some((entry) => entry.type !== 'unit')) return null;
  return freeze([
    value.values[0]!.value,
    value.values[1]!.value,
    value.values[2]!.value,
  ]) as AssetExactUnitVector;
};

export const exactZeroUnitVector = (): AssetExactUnitVector =>
  freeze([
    assetExactNumber(0n, 1n, 'unit'),
    assetExactNumber(0n, 1n, 'unit'),
    assetExactNumber(0n, 1n, 'unit'),
  ]) as AssetExactUnitVector;
