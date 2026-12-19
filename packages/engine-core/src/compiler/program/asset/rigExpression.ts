import { freeze } from '../../../immutable';
import {
  planExpressionChannels,
  type ExpressionMotionEntry,
  type ExpressionMotionSlotSpec,
  type ExpressionPlan,
  type ExpressionSlots,
} from '../../../model/expression';
import type { AnimationClip } from '../../../model/motion';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  ASSET_BUDGET,
  type InstantiatedAssetIr,
  type TypedExpressionEntry,
  type TypedMotionExpression,
} from './ir';

export interface ExpressionLocation {
  readonly path: string;
  readonly span: SourceSpan;
}
export type LocatedExpression = ExpressionMotionSlotSpec & ExpressionLocation;
type ReadSecond = (
  value: TypedExpressionEntry['startTime'],
  loc: ExpressionLocation,
) => number | null;
type ReportIssue = (loc: ExpressionLocation, code: string, message: string) => void;

interface ApertureInterval {
  readonly start: number;
  readonly end: number;
  readonly progressive: boolean;
  readonly source: ExpressionLocation;
}

const expressionDiagnostic = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
): AssetDiagnostic => freeze({ severity: 'error', code, message, path, span });

const expressionTime = (seconds: number, duration: number): number => {
  const t = Math.fround(seconds);
  return t === Math.fround(duration) ? duration : t;
};

const expressionWindow = (
  variant: string,
  start: number,
  end: number | null,
  duration: number,
): ExpressionMotionEntry => ({
  variant,
  startTime: expressionTime(start, duration),
  endTime: end === null ? null : expressionTime(end, duration),
});

const collapsedWindow = (w: ExpressionMotionEntry): boolean =>
  w.endTime !== null && w.endTime <= w.startTime;

const sweepAperture = (
  contact: ExpressionMotionEntry,
  stages: readonly string[],
  close: number,
  reopen: number,
  delay: number,
  duration: number,
): ExpressionMotionEntry[] => {
  const [start, end] = [contact.startTime + delay, contact.endTime! + delay];
  const n = stages.length;
  const boundary = (i: number) => Math.acos(1 - (2 * i) / n) / Math.PI;
  const win = (variant: string, a: number, b: number) =>
    expressionWindow(variant, Math.max(0, a), Math.min(duration, b), duration);
  return [
    ...stages.map((v, i) =>
      win(v, start - close * boundary(n - i), start - close * boundary(n - i - 1)),
    ),
    win(contact.variant, start, end),
    ...[...stages]
      .reverse()
      .map((v, i) => win(v, end + reopen * boundary(i), end + reopen * boundary(i + 1))),
  ];
};

const expandAperture = (
  contact: ExpressionMotionEntry,
  input: NonNullable<TypedExpressionEntry['aperture']>,
  source: ExpressionLocation,
  duration: number,
  readSecond: ReadSecond,
  report: ReportIssue,
): {
  first: ExpressionMotionEntry[];
  second: ExpressionMotionEntry[];
  span: ApertureInterval;
} | null => {
  const [close, reopen, stagger] = [
    readSecond(input.close, source),
    readSecond(input.reopen, source),
    readSecond(input.stagger, source),
  ];
  if (close === null || reopen === null || stagger === null) return null;
  const [start, end] = [
    contact.startTime - close,
    (contact.endTime ?? duration) + reopen + stagger,
  ];
  if (
    contact.endTime === null ||
    start < -1e-9 ||
    end > duration + 1e-9 ||
    new Set([...input.stages, contact.variant]).size !== input.stages.length + 1
  ) {
    report(
      source,
      'asset.invalid-motion-key',
      'Aperture needs distinct stages and a contact range with room for close, reopen and stagger inside the clip.',
    );
    return null;
  }
  const first = sweepAperture(contact, input.stages, close, reopen, 0, duration);
  const second =
    stagger === 0 ? first : sweepAperture(contact, input.stages, close, reopen, stagger, duration);
  if (first.some(collapsedWindow) || (second !== first && second.some(collapsedWindow))) {
    report(
      source,
      'asset.invalid-motion-key',
      'Each aperture phase must span distinct animation timestamps.',
    );
    return null;
  }
  return { first, second, span: { start, end, progressive: true, source } };
};

export const lowerExpressionSchedule = (
  exp: TypedMotionExpression,
  duration: number,
  location: ExpressionLocation,
  readSecond: ReadSecond,
  report: ReportIssue,
): ExpressionMotionSlotSpec => {
  const entries: ExpressionMotionEntry[] = [];
  let paired: ExpressionMotionEntry[] | undefined;
  const spans: ApertureInterval[] = [];
  for (const entry of exp.entries) {
    const startTime = readSecond(entry.startTime, location);
    const endTime = entry.endTime ? readSecond(entry.endTime, location) : null;
    if (startTime === null || (entry.endTime !== null && endTime === null)) continue;
    const source = { ...location, span: entry.span };
    if (!entry.aperture) {
      const window = expressionWindow(entry.variant, startTime, endTime, duration);
      if (collapsedWindow(window)) {
        report(
          source,
          'asset.invalid-motion-key',
          'Expression ranges must span distinct animation timestamps.',
        );
        continue;
      }
      entries.push(window);
      paired?.push(window);
      spans.push({ start: startTime, end: endTime ?? startTime, progressive: false, source });
      continue;
    }
    const expanded = expandAperture(
      { startTime, endTime, variant: entry.variant },
      entry.aperture,
      source,
      duration,
      readSecond,
      report,
    );
    if (!expanded) continue;
    if (expanded.first !== expanded.second) paired ??= entries.slice();
    entries.push(...expanded.first);
    paired?.push(...expanded.second);
    spans.push(expanded.span);
  }
  let [lastEnd, lastSweep] = [-Infinity, -Infinity];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start + 1e-9 < (span.progressive ? lastEnd : lastSweep)) {
      report(
        span.source,
        'asset.invalid-motion-key',
        'Aperture travel and contact cannot overlap another expression in the same slot.',
      );
      break;
    }
    lastEnd = Math.max(lastEnd, span.end);
    if (span.progressive) lastSweep = span.end;
  }
  return { slot: exp.slot, entries, paired: paired ?? entries };
};

const validateExpressionRefs = (
  exp: TypedMotionExpression,
  path: string,
  slots: ExpressionSlots,
  diagnostics: AssetDiagnostic[],
): void => {
  const matched = slots.get(exp.slot) ?? [];
  if (matched.length === 0) {
    diagnostics.push(
      expressionDiagnostic(
        path,
        exp.span,
        'asset.invalid-expression-slot',
        `Expression schedule references unknown slot "${exp.slot}".`,
      ),
    );
    return;
  }
  for (const entry of exp.entries)
    for (const variant of [entry.variant, ...(entry.aperture?.stages ?? [])])
      for (const { id: slotId, variants } of matched) {
        if (diagnostics.length >= ASSET_BUDGET.diagnostics) return;
        if (!variants.has(variant))
          diagnostics.push(
            expressionDiagnostic(
              path,
              entry.span,
              'asset.invalid-expression-variant',
              `Expression slot "${slotId}" has no declared variant "${variant}".`,
            ),
          );
      }
};

export const validateMotionExpressionRefs = (
  ir: InstantiatedAssetIr,
  slots: ExpressionSlots,
): readonly AssetDiagnostic[] => {
  const diagnostics: AssetDiagnostic[] = [];
  for (const motion of ir.motions)
    for (const exp of motion.expressions ?? []) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return diagnostics;
      validateExpressionRefs(exp, motion.sourcePath, slots, diagnostics);
    }
  return diagnostics;
};

export const planMotionExpressions = (
  motionKeysUsed: number,
  slots: ExpressionSlots,
  animations: Readonly<Record<string, AnimationClip>>,
  schedules: Readonly<Record<string, readonly LocatedExpression[]>>,
) => {
  let remaining = ASSET_BUDGET.motionKeys - motionKeysUsed;
  const plans = new Map<string, ExpressionPlan>();
  for (const [id, specs] of Object.entries(schedules)) {
    const plan = planExpressionChannels(
      specs,
      slots,
      remaining,
      animations[id]!.durationSeconds,
      id,
    );
    if (!plan.ok)
      return {
        ok: false as const,
        diagnostics: [
          expressionDiagnostic(
            plan.spec.path,
            plan.spec.span,
            'asset.instantiation-limit',
            'Asset instantiation exceeds the motionKeys budget for expression scale channels.',
          ),
        ],
      };
    remaining = plan.remaining;
    plans.set(id, plan.emit);
  }
  return { ok: true as const, plans };
};
