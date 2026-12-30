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
import { expressionRequirements } from '../../../project/program/asset/motionDecls';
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

interface ApertureInterval {
  readonly start: number;
  readonly end: number;
  readonly progressive: boolean;
  readonly source: ExpressionLocation;
}

export const pushRigDiagnostic = (
  diagnostics: AssetDiagnostic[],
  loc: ExpressionLocation,
  code: string,
  message: string,
): void => {
  if (diagnostics.length < ASSET_BUDGET.diagnostics)
    diagnostics.push(freeze({ severity: 'error', code, message, path: loc.path, span: loc.span }));
};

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

interface ExpandedExpressionEntry {
  readonly first: ExpressionMotionEntry[];
  readonly second: ExpressionMotionEntry[];
  readonly span: ApertureInterval;
}

const expandAperture = (
  contact: ExpressionMotionEntry,
  input: NonNullable<TypedExpressionEntry['aperture']>,
  source: ExpressionLocation,
  duration: number,
  readSecond: ReadSecond,
  diagnostics: AssetDiagnostic[],
): ExpandedExpressionEntry | null => {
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
    pushRigDiagnostic(
      diagnostics,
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
    pushRigDiagnostic(
      diagnostics,
      source,
      'asset.invalid-motion-key',
      'Each aperture phase must span distinct animation timestamps.',
    );
    return null;
  }
  return { first, second, span: { start, end, progressive: true, source } };
};

const expandExpressionEntry = (
  entry: TypedExpressionEntry,
  location: ExpressionLocation,
  duration: number,
  readSecond: ReadSecond,
  diagnostics: AssetDiagnostic[],
): ExpandedExpressionEntry | null => {
  const startTime = readSecond(entry.startTime, location);
  const endTime = entry.endTime ? readSecond(entry.endTime, location) : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return null;
  const source = { ...location, span: entry.span };
  if (entry.aperture)
    return expandAperture(
      { startTime, endTime, variant: entry.variant },
      entry.aperture,
      source,
      duration,
      readSecond,
      diagnostics,
    );
  const window = expressionWindow(entry.variant, startTime, endTime, duration);
  if (collapsedWindow(window)) {
    pushRigDiagnostic(
      diagnostics,
      source,
      'asset.invalid-motion-key',
      'Expression ranges must span distinct animation timestamps.',
    );
    return null;
  }
  const single = [window];
  return {
    first: single,
    second: single,
    span: { start: startTime, end: endTime ?? startTime, progressive: false, source },
  };
};

export const lowerExpressionSchedule = (
  exp: TypedMotionExpression,
  duration: number,
  location: ExpressionLocation,
  readSecond: ReadSecond,
  diagnostics: AssetDiagnostic[],
): ExpressionMotionSlotSpec => {
  const entries: ExpressionMotionEntry[] = [];
  let paired: ExpressionMotionEntry[] | undefined;
  const spans: ApertureInterval[] = [];
  for (const entry of exp.entries) {
    const expanded = expandExpressionEntry(entry, location, duration, readSecond, diagnostics);
    if (!expanded) continue;
    if (expanded.first !== expanded.second) paired ??= entries.slice();
    entries.push(...expanded.first);
    paired?.push(...expanded.second);
    spans.push(expanded.span);
  }
  let [lastEnd, lastSweep] = [-Infinity, -Infinity];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start + 1e-9 < (span.progressive ? lastEnd : lastSweep)) {
      pushRigDiagnostic(
        diagnostics,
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
  track: TypedMotionExpression,
  motion: InstantiatedAssetIr['motions'][number],
  slots: ExpressionSlots,
  reported: Set<string>,
  diagnostics: AssetDiagnostic[],
) => {
  const {
    sourcePath: path,
    symbol: { name: clip },
  } = motion;
  const matched = slots.get(track.slot) ?? [];
  if (!matched.length) {
    if (reported.has(track.slot)) return;
    reported.add(track.slot);
    return pushRigDiagnostic(
      diagnostics,
      { path, span: track.span },
      'asset.invalid-expression-slot',
      `Clip "${clip}" references unknown expression slot "${track.slot}".`,
    );
  }
  for (const [variant, span] of expressionRequirements(track))
    for (const { id, variants } of matched) {
      const key = `${id}:${variant}`;
      if (variants.has(variant) || reported.has(key)) continue;
      reported.add(key);
      pushRigDiagnostic(
        diagnostics,
        { path, span },
        'asset.invalid-expression-variant',
        `Clip "${clip}" requires expression slot "${id}" to declare variant "${variant}".`,
      );
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return;
    }
};

export const validateMotionExpressionRefs = (
  ir: InstantiatedAssetIr,
  slots: ExpressionSlots,
): readonly AssetDiagnostic[] => {
  const diagnostics: AssetDiagnostic[] = [];
  const reported = new Set<string>();
  for (const motion of ir.motions)
    for (const track of motion.expressions ?? []) {
      validateExpressionRefs(track, motion, slots, reported, diagnostics);
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return diagnostics;
    }
  return diagnostics;
};

// Shared clips require only the authored variants and the slot's neutral choice.
// Extra artwork on one model must not become a dependency of every other model.
function requiredSlots(
  slots: ExpressionSlots,
  specs: readonly LocatedExpression[],
): ExpressionSlots {
  return new Map(
    specs.map(({ slot, entries }) => {
      const variants = new Set(entries.map((e) => e.variant));
      return [
        slot,
        (slots.get(slot) ?? []).map((binding) => ({
          ...binding,
          nodes: binding.nodes.filter((n) => n.variant === binding.rest || variants.has(n.variant)),
        })),
      ];
    }),
  );
}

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
      animations[id]!.motionSet ? requiredSlots(slots, specs) : slots,
      remaining,
      animations[id]!.durationSeconds,
      id,
    );
    if (!plan.ok) {
      const diagnostics: AssetDiagnostic[] = [];
      pushRigDiagnostic(
        diagnostics,
        { path: plan.spec.path, span: plan.spec.span },
        'asset.instantiation-limit',
        'Asset instantiation exceeds the motionKeys budget for expression scale channels.',
      );
      return { ok: false as const, diagnostics };
    }
    remaining = plan.remaining;
    plans.set(id, plan.emit);
  }
  return { ok: true as const, plans };
};
