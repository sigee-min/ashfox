import { freeze } from '../../../immutable';
import type { CueEvent } from '../../../animation/contract';
import type { AssetPropertyDecl } from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import type { Fraction } from './hirValues';
import { compileAssetExpression } from './value/compile';
import { NUMBER_BOUNDARY } from './canonicalSupport';
import { evaluateAssetExpression, toAssetCanonicalNumber } from './value/evaluate';

export const exactLess = (left: Fraction, right: Fraction): boolean =>
  left.numerator * right.denominator < right.numerator * left.denominator;

export const withinDuration = (start: Fraction, end: Fraction, duration: Fraction): boolean =>
  start.numerator >= 0n && (start === end || !exactLess(end, start)) && !exactLess(duration, end);

type CueScalar = NonNullable<CueEvent['payload']>[string];

const evalCueProp = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
): CueScalar | null => {
  // Bare identifiers are authored labels, not variable references.
  if (expr.kind === 'name') return expr.value;
  // Give unsuffixed operands ratio context without constraining the result or explicit units.
  const typed = compileAssetExpression(expr, new Map(), undefined, 'ratio');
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
  if (value.kind !== 'number') return value.value;
  const converted = toAssetCanonicalNumber(value.value, NUMBER_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  for (const { code, message } of converted.diagnostics)
    context.issue(state.path, expr.span, code, message);
  return null;
};

export const buildCuePayload = (
  context: AssemblyContext,
  state: AssemblyState,
  props: readonly AssetPropertyDecl[],
): CueEvent['payload'] => {
  if (props.length === 0) return undefined;
  const entries: Record<string, CueScalar> = {};
  const seen = new Set<string>();
  let valid = true;
  for (const prop of props) {
    if (seen.has(prop.name)) {
      context.issue(
        state.path,
        prop.span,
        'asset.duplicate-property',
        `Duplicate cue field "${prop.name}".`,
      );
      valid = false;
      continue;
    }
    seen.add(prop.name);
    const value = evalCueProp(context, state, prop.value);
    if (value === null) valid = false;
    else entries[prop.name] = value;
  }
  return valid ? freeze(entries) : undefined;
};
