import { declFailure, diagnosticDetails, type DiagnosticDetails } from '@ashfox/internal-contracts';
import { SoundSyntaxError } from '@ashfox/audio-core';
import type { WorkspaceDiagnostic } from '../workspace/diagnostic';
import type { SourceDiagnostic, SourcePosition, SourceSpan } from './contract';

/** Structured source position shared by every diagnostic envelope (CLI, dev viewer, agents). */
export interface SourceLocation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly span?: SourceSpan;
}

/** One source-owned failure: the closed shape every domain parser and compiler reports. */
export interface SourceFailure extends DiagnosticDetails {
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
  readonly location?: SourceLocation;
}

/** Domain input detail; `span` is the only place a source position is carried. */
export interface SourceInputDetail {
  readonly issues?: readonly SourceDiagnostic[];
  readonly details?: DiagnosticDetails;
  readonly code: string;
  readonly file: string;
  readonly pointer?: string;
  readonly expected: string;
  readonly actual: string;
  readonly hint?: string;
  readonly span?: SourceSpan;
}

export const sourceLocation = (
  file: string,
  span: { readonly start: SourcePosition; readonly end: SourcePosition } | undefined,
): SourceLocation | undefined =>
  span
    ? Object.freeze({
        file,
        line: span.start.line,
        column: span.start.column,
        span: Object.freeze({ start: span.start, end: span.end }),
      })
    : undefined;

/** Lowers a domain input detail to the closed failure; the single message format. */
const inputFailure = (detail: SourceInputDetail): SourceFailure => {
  const { file, code, actual, expected, pointer, hint, details } = detail;
  const start = { offset: 0, line: 1, column: 1 };
  const span = detail.span ?? { start, end: start };
  const summary = `${pointer ? `${pointer}: ` : ''}expected ${expected}; got ${actual}`;
  const d = declFailure(code, summary, span, { actual, expected: { type: expected }, ...details });
  return Object.freeze({
    ...diagnosticDetails(d),
    code,
    file,
    message: d.message,
    ...(hint && { hint }),
    ...(detail.span && { location: sourceLocation(file, span)! }),
  });
};

export const inputFailures = (detail: SourceInputDetail): readonly SourceFailure[] =>
  detail.issues?.length
    ? detail.issues.map((d) => ({
        ...diagnosticDetails(d),
        code: detail.code,
        file: detail.file,
        message: d.message,
        location: sourceLocation(detail.file, d.span)!,
        ...(detail.hint && { hint: detail.hint }),
      }))
    : [inputFailure(detail)];

/** Any error that carries closed source failures; the single type every host normalizes. */
export class SourceFailureError extends Error {
  private issues: readonly SourceFailure[];
  get diagnostics() {
    return this.issues;
  }
  constructor(diagnostics: readonly SourceFailure[]) {
    super(diagnostics[0]?.message ?? 'Source failure');
    this.name = 'SourceFailureError';
    this.issues = diagnostics;
  }
  // Deferred expressions require the domain reader to validate all edits together.
  verifyFixes(source: string, accepts: (candidate: string) => boolean): void {
    const edits = this.issues
      .filter((d) => d.fix)
      .sort((a, b) => b.fix!.span.start.offset - a.fix!.span.start.offset);
    if (!edits.length) return;
    let end = source.length;
    const parts: string[] = [];
    for (const d of edits) {
      const { span, replacement } = d.fix!;
      if (span.end.offset > end || source.slice(span.start.offset, span.end.offset) !== d.actual)
        break;
      parts.push(source.slice(span.end.offset, end), replacement);
      end = span.start.offset;
    }
    if (parts.length === edits.length * 2) {
      try {
        if (accepts(source.slice(0, end) + parts.reverse().join(''))) return;
      } catch (error) {
        if (!(error instanceof SourceFailureError)) throw error;
      }
    }
    this.issues = this.issues.map(({ fix, ...issue }) => issue);
  }

  /** Lower independent AST siblings, preserving the first domain error for typed callers. */
  static readStatements<T>(entries: readonly T[], read: (entry: T) => void): void {
    let first: SourceFailureError | undefined;
    for (const entry of entries) {
      try {
        read(entry);
      } catch (error) {
        if (!(error instanceof SourceFailureError)) throw error;
        if (first) first.issues = [...first.issues, ...error.diagnostics].slice(0, 20);
        else first = error;
        if (first.issues.length >= 20) break;
      }
    }
    if (first) throw first;
  }
}

/** Base for domain input errors (sprite, structure, vfx, world). */
export class SourceInputError extends SourceFailureError {
  constructor(readonly detail: SourceInputDetail) {
    super(inputFailures(detail));
    // Thrown text keeps the hint inline for plain `error.message` readers; envelopes carry it apart.
    if (detail.hint !== undefined) this.message = `${this.message} ${detail.hint}`;
  }
}

/**
 * The single normalizer from thrown source errors to closed failures; every host (directory
 * compiler, CLI, workers, dev viewer) routes through it. Returns null for non-source errors.
 */
export const sourceFailures = (error: unknown): readonly SourceFailure[] | null => {
  if (error instanceof SourceFailureError && error.diagnostics.length > 0) return error.diagnostics;
  if (error instanceof SoundSyntaxError)
    return error.diagnostics.map((d) => ({
      ...diagnosticDetails(d),
      code: d.code,
      file: error.file,
      message: d.message,
      location: sourceLocation(error.file, d.span)!,
      ...(error.hint && { hint: error.hint }),
    }));
  return null;
};

/** Wraps parser diagnostics for one file as a thrown source failure (never stringified JSON). */
export const parseFailureError = (
  file: string,
  diagnostics: readonly SourceDiagnostic[],
): SourceFailureError => {
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const failures = (errors.length > 0 ? errors : diagnostics).map((d): SourceFailure => {
    const location = sourceLocation(file, d.span);
    return Object.freeze({
      code: d.code,
      file,
      message: d.message,
      ...diagnosticDetails(d),
      ...(d.hint !== undefined ? { hint: d.hint } : {}),
      ...(location ? { location } : {}),
    });
  });
  return new SourceFailureError(
    failures.length > 0
      ? failures
      : [
          {
            code: 'source.parse',
            file,
            message: 'Source has no recognized ashfox 1 unit',
          },
        ],
  );
};

/** Lowers resolved workspace diagnostics (model seal/compile) to closed source failures. */
export const workspaceFailures = (
  diagnostics: readonly WorkspaceDiagnostic[],
  fallbackFile = '.ashfoxworkspace',
): readonly SourceFailure[] =>
  diagnostics.map((d) => {
    const file = d.source?.path ?? fallbackFile;
    const location = sourceLocation(file, d.source);
    return Object.freeze({
      ...diagnosticDetails(d),
      code: d.code,
      file,
      message: d.message,
      ...(d.hint !== undefined ? { hint: d.hint } : {}),
      ...(location ? { location } : {}),
    });
  });
