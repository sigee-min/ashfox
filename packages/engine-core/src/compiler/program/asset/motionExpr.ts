import { evalNumber } from './hirValues';
import { freeze } from '../../../immutable';
import type { AssetMotionDecl } from '../../../project/program/asset/contract';
import type { AssetNumberValue } from './value/contract';
import type { TypedExpressionEntry, TypedMotionExpression } from './contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import { exactLess, withinDuration } from './motionValues';

const compileExprTime = (
  expr: AssetMotionDecl['tracks'][number]['keyframes'][number]['time'],
  duration: AssetNumberValue,
  state: AssemblyState,
  context: AssemblyContext,
): AssetNumberValue | null => {
  const sec = evalNumber(context, state, expr, 'second');
  if (sec !== null && !withinDuration(sec.value, sec.value, duration.value)) {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-motion-key',
      'Expression key time must lie within the declared duration.',
    );
  }
  return sec;
};

const compileExprEntry = (
  entry: NonNullable<AssetMotionDecl['expressions']>[number]['entries'][number],
  duration: AssetNumberValue,
  state: AssemblyState,
  context: AssemblyContext,
): TypedExpressionEntry | null => {
  const startTime = compileExprTime(entry.startTime, duration, state, context);
  const endTime = entry.endTime ? compileExprTime(entry.endTime, duration, state, context) : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return null;
  if (endTime !== null && !exactLess(startTime.value, endTime.value)) {
    context.issue(
      state.path,
      entry.span,
      'asset.invalid-motion-key',
      'Expression time range start must precede end.',
    );
    return null;
  }
  const timing = (expr: typeof entry.startTime) =>
    compileExprTime(expr, duration, state, context) as TypedExpressionEntry['startTime'] | null;
  let aperture = null;
  if (entry.aperture) {
    const close = timing(entry.aperture.close);
    const reopen = timing(entry.aperture.reopen);
    const stagger = timing(entry.aperture.stagger);
    if (!close || !reopen || !stagger) return null;
    aperture = freeze({ stages: entry.aperture.stages, close, reopen, stagger });
  }
  return freeze({
    aperture,
    startTime: startTime as TypedExpressionEntry['startTime'],
    endTime: endTime as TypedExpressionEntry['endTime'],
    variant: entry.variant,
    span: entry.span,
  });
};

/** Build typed motion expression slot schedules against the motion duration. */
export const buildMotionExpressions = (
  context: AssemblyContext,
  state: AssemblyState,
  duration: AssetNumberValue,
  declaration: AssetMotionDecl,
): readonly TypedMotionExpression[] => {
  if (!declaration.expressions) return freeze([]);
  const schedules: TypedMotionExpression[] = [];
  const slots = new Set<string>();
  for (const exp of declaration.expressions) {
    if (slots.has(exp.slot)) {
      context.issue(
        state.path,
        exp.span,
        'asset.duplicate-expression-schedule',
        `A motion may define only one expression schedule for slot "${exp.slot}".`,
      );
      continue;
    }
    slots.add(exp.slot);
    const entries = exp.entries
      .map((entry) => compileExprEntry(entry, duration, state, context))
      .filter((item): item is TypedExpressionEntry => item !== null);
    schedules.push(freeze({ slot: exp.slot, entries: freeze(entries), span: exp.span }));
  }
  return freeze(schedules);
};
