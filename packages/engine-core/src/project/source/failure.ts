import type { DiagnosticDetails } from '@ashfox/internal-contracts';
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
  readonly code: string;
  readonly file: string;
  readonly pointer?: string;
  readonly expected: string;
  readonly actual: string;
  readonly hint?: string;
  readonly span?: SourceSpan;
}

const isRealSpan = (span: {
  readonly start: SourcePosition;
  readonly end: SourcePosition;
}): boolean => span.start.offset !== 0 || span.end.offset !== 0 || span.start.line !== 1;

/** Builds a location from a parser span; synthetic zero spans carry no position. */
export const sourceLocation = (
  file: string,
  span: { readonly start: SourcePosition; readonly end: SourcePosition } | undefined,
): SourceLocation | undefined =>
  span && isRealSpan(span)
    ? Object.freeze({
        file,
        line: span.start.line,
        column: span.start.column,
        span: Object.freeze({ start: span.start, end: span.end }),
      })
    : undefined;

/** Lowers a domain input detail to the closed failure; the single message format. */
export const inputFailure = (detail: SourceInputDetail): SourceFailure => {
  const location = sourceLocation(detail.file, detail.span);
  return Object.freeze({
    code: detail.code,
    file: detail.file,
    message: `${detail.pointer ? `${detail.pointer}: ` : ''}expected ${detail.expected}; got ${detail.actual}`,
    ...(detail.hint !== undefined ? { hint: detail.hint } : {}),
    ...(location ? { location } : {}),
  });
};

/** Any error that carries closed source failures; the single type every host normalizes. */
export class SourceFailureError extends Error {
  constructor(readonly diagnostics: readonly SourceFailure[]) {
    super(diagnostics[0]?.message ?? 'Source failure');
    this.name = 'SourceFailureError';
  }
}

/** Base for domain input errors (sprite, structure, vfx, world). */
export class SourceInputError extends SourceFailureError {
  constructor(readonly detail: SourceInputDetail) {
    super([inputFailure(detail)]);
    // Thrown text keeps the hint inline for plain `error.message` readers; envelopes carry it apart.
    if (detail.hint !== undefined) this.message = `${this.message} ${detail.hint}`;
  }
}

const SOUND_CODE = /^(sound\.[a-z][a-z-]*):\s*/u;

const soundFailure = (error: SoundSyntaxError): SourceFailure => {
  const code = SOUND_CODE.exec(error.detail)?.[1];
  return Object.freeze({
    code: code ?? 'sound.syntax',
    file: error.file,
    message: code ? error.detail.slice(SOUND_CODE.exec(error.detail)![0].length) : error.detail,
    ...(error.hint !== undefined ? { hint: error.hint } : {}),
    location: Object.freeze({
      file: error.file,
      line: error.line,
      column: error.column,
    }),
  });
};

/**
 * The single normalizer from thrown source errors to closed failures; every host (directory
 * compiler, CLI, workers, dev viewer) routes through it. Returns null for non-source errors.
 */
export const sourceFailures = (error: unknown): readonly SourceFailure[] | null => {
  if (error instanceof SourceFailureError && error.diagnostics.length > 0) return error.diagnostics;
  if (error instanceof SoundSyntaxError) return [soundFailure(error)];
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
      ...(d.expected && { expected: d.expected }),
      ...(d.actual !== undefined && { actual: d.actual }),
      ...(d.suggestions && { suggestions: d.suggestions }),
      ...(d.fix && { fix: d.fix }),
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
      code: d.code,
      file,
      message: d.message,
      ...(d.hint !== undefined ? { hint: d.hint } : {}),
      ...(location ? { location } : {}),
    });
  });
