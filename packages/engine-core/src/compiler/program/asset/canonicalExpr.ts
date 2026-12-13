import {
  checkOverlap,
  expandAperture,
  expressionWindow,
  readTiming,
  type Interval,
} from './aperture';
import { ASSET_BUDGET } from './budgets';
import { freeze } from '../../../immutable';
import {
  type ExpressionSlots,
  type ExpressionMotionEntry,
  type ExpressionMotionSlotSpec,
} from '../../../model/expression';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { NUMBER_BOUNDARY, addIssue, canonicalNumber, type Location } from './canonicalSupport';
import type { InstantiatedAssetIr, InstantiatedMotion } from './ir';

const checkMotionSlotSchedule = (
  exp: NonNullable<InstantiatedAssetIr['motions'][number]['expressions']>[number],
  sourcePath: string,
  slots: ExpressionSlots,
  diagnostics: AssetDiagnostic[],
): void => {
  const matched = slots.get(exp.slot) ?? [];
  if (matched.length === 0) {
    addIssue(
      diagnostics,
      { path: sourcePath, span: exp.span },
      'asset.invalid-expression-slot',
      `Expression schedule references unknown slot "${exp.slot}".`,
    );
    return;
  }
  const references = exp.entries.flatMap((entry) =>
    [entry.variant, ...(entry.aperture?.stages ?? [])].map((variant) => ({
      variant,
      span: entry.span,
    })),
  );
  for (const { variant, span } of references) {
    for (const { id: slotId, variants } of matched) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return;
      if (variants.has(variant)) continue;
      addIssue(
        diagnostics,
        { path: sourcePath, span },
        'asset.invalid-expression-variant',
        `Expression slot "${slotId}" has no declared variant "${variant}".`,
      );
    }
  }
};

/** Verify that every motion expression slot and scheduled variant resolves to compiled nodes. */
export const validateMotionExpressionRefs = (
  ir: InstantiatedAssetIr,
  slots: ExpressionSlots,
): readonly AssetDiagnostic[] => {
  const diagnostics: AssetDiagnostic[] = [];
  for (const motion of ir.motions) {
    for (const exp of motion.expressions ?? []) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return diagnostics;
      checkMotionSlotSchedule(exp, motion.sourcePath, slots, diagnostics);
    }
  }
  return diagnostics;
};

const readTimes = (
  entry: NonNullable<InstantiatedMotion['expressions']>[number]['entries'][number],
  location: Location,
  diagnostics: AssetDiagnostic[],
) => {
  const startTime = canonicalNumber(
    entry.startTime,
    'second',
    NUMBER_BOUNDARY,
    location,
    diagnostics,
  );
  const endTime = entry.endTime
    ? canonicalNumber(entry.endTime, 'second', NUMBER_BOUNDARY, location, diagnostics)
    : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return null;
  return { startTime, endTime };
};

const lowerSchedule = (
  exp: NonNullable<InstantiatedMotion['expressions']>[number],
  duration: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
): ExpressionMotionSlotSpec => {
  const entries: ExpressionMotionEntry[] = [];
  let paired: ExpressionMotionEntry[] | undefined;
  // Copy the shared prefix only when a stagger first separates the sides.
  const append = (first: ExpressionMotionEntry[], second: ExpressionMotionEntry[]) => {
    if (first !== second) paired ??= entries.slice();
    entries.push(...first);
    paired?.push(...second);
  };
  const spans: Interval[] = [];
  for (const entry of exp.entries) {
    const times = readTimes(entry, location, diagnostics);
    if (!times) continue;
    const { startTime, endTime } = times;
    const source = { ...location, span: entry.span };
    if (!entry.aperture) {
      const window = expressionWindow(entry.variant, startTime, endTime, duration);
      entries.push(window);
      paired?.push(window);
      spans.push({ start: startTime, end: endTime ?? startTime, progressive: false, source });
      continue;
    }
    const timing = readTiming(entry.aperture, source, diagnostics);
    if (!timing) continue;
    const span = expandAperture(
      { startTime, endTime, variant: entry.variant },
      timing,
      append,
      source,
      duration,
      diagnostics,
    );
    if (span) spans.push(span);
  }
  checkOverlap(spans, diagnostics);
  return freeze({
    slot: exp.slot,
    entries: freeze(entries),
    paired: paired ? freeze(paired) : entries,
  });
};

/** Lower declarative facial expression slots inside an instantiated rig motion. */
export const lowerMotionExpressions = (
  motion: InstantiatedMotion,
  duration: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
): readonly ExpressionMotionSlotSpec[] => {
  const specs: ExpressionMotionSlotSpec[] = [];
  for (const exp of motion.expressions ?? []) {
    const spec = lowerSchedule(exp, duration, location, diagnostics);
    if (spec.entries.length) specs.push(spec);
  }
  return freeze(specs);
};
