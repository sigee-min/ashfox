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
  expressionSlotName,
  expressionVariantName,
  isExpressionVariantNode,
  matchesExpressionSlot,
  type ExpressionMotionEntry,
  type ExpressionMotionSlotSpec,
} from '../../../model/expression';
import type { SceneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { NUMBER_BOUNDARY, addIssue, canonicalNumber, type Location } from './canonicalSupport';
import type { InstantiatedAssetIr, InstantiatedMotion } from './ir';

const collectExpressionSlots = (
  nodes: readonly SceneNode[],
): ReadonlyMap<string, ReadonlySet<string>> => {
  const bySlot = new Map<string, Set<string>>();
  for (const node of nodes) {
    if (!isExpressionVariantNode(node)) continue;
    const slotId = expressionSlotName(node);
    const variant = expressionVariantName(node);
    if (slotId === null || variant === null) continue;
    let variants = bySlot.get(slotId);
    if (!variants) {
      variants = new Set<string>();
      bySlot.set(slotId, variants);
    }
    variants.add(variant);
  }
  return bySlot;
};

const checkMotionSlotSchedule = (
  exp: NonNullable<InstantiatedAssetIr['motions'][number]['expressions']>[number],
  sourcePath: string,
  slots: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: AssetDiagnostic[],
): void => {
  const matched = [...slots].filter(([slotId]) => matchesExpressionSlot(slotId, exp.slot));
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
    for (const [slotId, variants] of matched) {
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
  nodes: readonly SceneNode[],
): readonly AssetDiagnostic[] => {
  const slots = collectExpressionSlots(nodes);
  const diagnostics: AssetDiagnostic[] = [];
  for (const motion of ir.motions) {
    for (const exp of motion.expressions ?? []) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return diagnostics;
      checkMotionSlotSchedule(exp, motion.sourcePath, slots, diagnostics);
    }
  }
  return diagnostics;
};

const lowerSchedule = (
  exp: NonNullable<InstantiatedMotion['expressions']>[number],
  duration: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
): ExpressionMotionSlotSpec => {
  const entries: ExpressionMotionEntry[] = [];
  const paired: ExpressionMotionEntry[] = [];
  const spans: Interval[] = [];
  for (const entry of exp.entries) {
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
    if (startTime === null || (entry.endTime !== null && endTime === null)) continue;
    const source = { ...location, span: entry.span };
    if (!entry.aperture) {
      const window = expressionWindow(entry.variant, startTime, endTime, duration);
      entries.push(window);
      paired.push(window);
      spans.push({ start: startTime, end: endTime ?? startTime, progressive: false, source });
      continue;
    }
    const timing = readTiming(entry.aperture, source, diagnostics);
    if (!timing) continue;
    const span = expandAperture(
      { startTime, endTime, variant: entry.variant },
      timing,
      entries,
      paired,
      source,
      duration,
      diagnostics,
    );
    if (span) spans.push(span);
  }
  checkOverlap(spans, diagnostics);
  return freeze({ slot: exp.slot, entries: freeze(entries), paired: freeze(paired) });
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
