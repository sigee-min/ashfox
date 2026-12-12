import { freeze } from '../../../immutable';
import type { CueEvent } from '../../../animation/contract';
import type { AssetPropertyDecl, AssetValueType } from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import { compileAndEvaluateHirExpression } from './hirValues';
import { compileAssetExpression } from './value/compile';
import { evaluateAssetExpression } from './value/evaluate';
import type { AssetValue } from './value/contract';

export const toFloat = (value: Extract<AssetValue, { readonly kind: 'number' }>): number =>
  Number(value.value.numerator) / Number(value.value.denominator);

export const evalScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  expectedType: AssetValueType,
): number | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return val?.kind === 'number' ? toFloat(val) : null;
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const compileCueExpression = (expr: ProgramExpr) => {
  const environment = new Map();
  const inferred = compileAssetExpression(expr, environment);
  // A decimal added to a percentage needs ratio context to match its unit.
  if (
    !inferred.ok &&
    inferred.diagnostics.every(({ code }) => code === 'asset.value.unit-mismatch')
  ) {
    const contextual = compileAssetExpression(expr, environment, 'ratio');
    return contextual.ok ? contextual : inferred;
  }
  // Plain fractions need a concrete scalar type before evaluation. Division
  // can require that context during compilation, even inside a larger sum.
  const needsContext = inferred.ok
    ? inferred.value.type === 'plain'
    : inferred.diagnostics.every(({ code }) => code === 'asset.value.invalid-type');
  return needsContext ? compileAssetExpression(expr, environment, 'ratio') : inferred;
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
