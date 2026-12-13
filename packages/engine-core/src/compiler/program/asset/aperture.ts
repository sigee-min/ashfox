import { freeze } from '../../../immutable';
import type { ExpressionMotionEntry } from '../../../model/expression';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { TypedExpressionEntry } from './contract';
import { NUMBER_BOUNDARY, addIssue, canonicalNumber, type Location } from './canonicalSupport';

export interface Interval {
  readonly start: number;
  readonly end: number;
  readonly progressive: boolean;
  readonly source: Location;
}

type Aperture = NonNullable<TypedExpressionEntry['aperture']>;
interface Timing {
  readonly stages: readonly string[];
  readonly close: number;
  readonly reopen: number;
  readonly stagger: number;
}

export const readTiming = (
  input: Aperture,
  source: Location,
  diagnostics: AssetDiagnostic[],
): Timing | null => {
  const seconds = (value: Aperture['close']) =>
    canonicalNumber(value, 'second', NUMBER_BOUNDARY, source, diagnostics);
  const close = seconds(input.close);
  const reopen = seconds(input.reopen);
  const stagger = seconds(input.stagger);
  if (close === null || reopen === null || stagger === null) return null;
  return { close, reopen, stagger, stages: input.stages };
};

// Use the exact clip duration for the entire final Float32 bucket. This keeps
// coincident STEP transitions together even when rounding would overshoot.
const expressionTime = (seconds: number, duration: number): number => {
  const time = Math.fround(seconds);
  return time === Math.fround(duration) ? duration : time;
};

export const expressionWindow = (
  variant: string,
  start: number,
  end: number | null,
  duration: number,
): ExpressionMotionEntry =>
  freeze({
    variant,
    startTime: expressionTime(start, duration),
    endTime: end === null ? null : expressionTime(end, duration),
  });

// Compare canonical times, including the exact representative of the final bucket.
export const collapsedWindow = (window: ExpressionMotionEntry) =>
  window.endTime !== null && window.endTime <= window.startTime;

// Invert cosine easing at equal aperture increments. The end of each
// half-open interval is the next interval's exact Float32 start in glTF.
const sweep = (contact: ExpressionMotionEntry, timing: Timing, delay: number, duration: number) => {
  const { close, reopen, stages } = timing;
  const start = contact.startTime + delay;
  const end = contact.endTime! + delay;
  const boundary = (i: number) => Math.acos(1 - (2 * i) / stages.length) / Math.PI;
  const windows: ExpressionMotionEntry[] = [];
  const add = (variant: string, a: number, b: number) => {
    windows.push(expressionWindow(variant, Math.max(0, a), Math.min(duration, b), duration));
  };
  stages.forEach((v, i) =>
    add(
      v,
      start - close * boundary(stages.length - i),
      start - close * boundary(stages.length - i - 1),
    ),
  );
  add(contact.variant, start, end);
  [...stages]
    .reverse()
    .forEach((v, i) => add(v, end + reopen * boundary(i), end + reopen * boundary(i + 1)));
  return windows;
};

export const expandAperture = (
  contact: ExpressionMotionEntry,
  timing: Timing,
  append: (first: ExpressionMotionEntry[], second: ExpressionMotionEntry[]) => void,
  source: Location,
  duration: number,
  diagnostics: AssetDiagnostic[],
): Interval | null => {
  const { stages, close, reopen, stagger } = timing;
  const start = contact.startTime - close;
  const end = (contact.endTime ?? duration) + reopen + stagger;
  const distinct = new Set([...stages, contact.variant]);
  if (
    contact.endTime === null ||
    start < -1e-9 ||
    end > duration + 1e-9 ||
    distinct.size !== stages.length + 1
  ) {
    addIssue(
      diagnostics,
      source,
      'asset.invalid-motion-key',
      'Aperture needs distinct stages and a contact range with room for close, reopen and stagger inside the clip.',
    );
    return null;
  }
  const first = sweep(contact, timing, 0, duration);
  const second = stagger === 0 ? first : sweep(contact, timing, stagger, duration);
  if (first.some(collapsedWindow) || (second !== first && second.some(collapsedWindow))) {
    addIssue(
      diagnostics,
      source,
      'asset.invalid-motion-key',
      'Each aperture phase must span distinct animation timestamps.',
    );
    return null;
  }
  append(first, second);
  return { start, end, progressive: true, source };
};

export const checkOverlap = (spans: Interval[], diagnostics: AssetDiagnostic[]): void => {
  let lastEnd = -Infinity;
  let lastSweep = -Infinity;
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start + 1e-9 < (span.progressive ? lastEnd : lastSweep)) {
      addIssue(
        diagnostics,
        span.source,
        'asset.invalid-motion-key',
        'Aperture travel and contact cannot overlap another expression in the same slot.',
      );
      return;
    }
    lastEnd = Math.max(lastEnd, span.end);
    if (span.progressive) lastSweep = span.end;
  }
};
