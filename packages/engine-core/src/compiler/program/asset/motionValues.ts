import { freeze } from '../../../immutable';
import type { CueEvent } from '../../../animation/contract';
import type { AssetPropertyDecl, AssetValueType } from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import { compileAndEvaluateHirExpression } from './hirValues';
import { compileAssetExpression } from './value/compile';
import { evaluateAssetExpression } from './value/evaluate';
import type { AssetNumberValue } from './value/contract';

export type Fraction = Pick<AssetNumberValue['value'], 'numerator' | 'denominator'>;

export const exactLess = (left: Fraction, right: Fraction): boolean =>
  left.numerator * right.denominator < right.numerator * left.denominator;

export const fractionToFloat = (value: Fraction): number =>
  Number(value.numerator) / Number(value.denominator);

export const toFloat = (value: AssetNumberValue): number => fractionToFloat(value.value);

export const evalNumber = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  expectedType: AssetValueType,
): AssetNumberValue | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return val?.kind === 'number' ? val : null;
};

export const evalScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  expectedType: AssetValueType,
): number | null => {
  const value = evalNumber(context, state, expr, expectedType);
  return value ? toFloat(value) : null;
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const isRatioContextDiagnostic = (code: string): boolean =>
  code === 'asset.value.unit-mismatch' || code === 'asset.value.invalid-type';

const compileCueExpression = (expr: ProgramExpr) => {
  const environment = new Map();
  const inferred = compileAssetExpression(expr, environment);
  // Percentage sums and plain divisions can each require ratio context in the same expression.
  const needsRatio = inferred.ok
    ? inferred.value.type === 'plain'
    : inferred.diagnostics.every(({ code }) => isRatioContextDiagnostic(code));
  if (!needsRatio) return inferred;
  const contextual = compileAssetExpression(expr, environment, 'ratio');
  return contextual.ok || inferred.ok ? contextual : inferred;
};

const evalCueProp = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
): CueScalar | null => {
  // Bare identifiers are authored labels, not variable references.
  if (expr.kind === 'name') return expr.value;
  const typed = compileCueExpression(expr);
  const result = typed.ok ? evaluateAssetExpression(typed.value, new Map()) : typed;
  if (!result.ok) {
    for (const { code, message } of result.diagnostics) {
      context.issue(state.path, expr.span, code, message);
    }
    return null;
  }
  const value = result.value;
  if (value.kind === 'vector') {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-property',
      'Cue payloads require scalar values.',
    );
    return null;
  }
  return value.kind === 'number' ? toFloat(value) : value.value;
};

export const buildCuePayload = (
  context: AssemblyContext,
  state: AssemblyState,
  props: readonly AssetPropertyDecl[],
): CueEvent['payload'] => {
  if (props.length === 0) return undefined;
  const entries: Record<string, CueScalar> = {};
  let valid = true;
  for (const prop of props) {
    const value = evalCueProp(context, state, prop.value);
    if (value === null) valid = false;
    else entries[prop.name] = value;
  }
  return valid ? freeze(entries) : undefined;
};
