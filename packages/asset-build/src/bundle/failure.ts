import { diagnosticDetails } from '@ashfox/internal-contracts';
import { SoundError } from '@ashfox/audio-core';
import { sourceFailures, type SourceFailure } from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type FailureDiagnostic } from './contract';

/** Serializable failure posted across worker threads; the only worker error wire shape. */
export interface FailureMessage {
  readonly code: string;
  readonly message: string;
  readonly exitCode: number;
  readonly diagnostics?: readonly FailureDiagnostic[];
  readonly hint?: string;
}

/** Source failures are author errors: exit 1 with the first diagnostic as the headline. */
export const failureFromDiagnostics = (diagnostics: readonly SourceFailure[]): BuildFailure => {
  const first = diagnostics[0];
  return new BuildFailure(
    first?.code ?? 'source.invalid',
    first?.message ?? 'Source is invalid',
    1,
    diagnostics.map((d) => ({ severity: 'error' as const, ...d })),
    first?.hint,
  );
};

/**
 * The single host normalizer: BuildFailure passes through, source errors become exit-1
 * diagnostics, and anything else is an internal failure with the given fallback code and exit.
 */
export const toBuildFailure = (
  error: unknown,
  fallbackCode = 'build.failure',
  fallbackExit = 3,
): BuildFailure => {
  if (error instanceof BuildFailure) return error;
  if (error instanceof SoundError) {
    return new BuildFailure(
      'sound.invalid',
      error.message,
      1,
      [
        {
          ...diagnosticDetails(error.details ?? {}),
          severity: 'error',
          code: 'sound.invalid',
          message: error.message,
        },
      ],
      error.hint,
    );
  }
  const carried = sourceFailures(error);
  if (carried) return failureFromDiagnostics(carried);
  const hint =
    error instanceof Error && 'hint' in error && typeof error.hint === 'string'
      ? error.hint
      : undefined;
  return new BuildFailure(
    fallbackCode,
    error instanceof Error ? error.message : String(error),
    fallbackExit,
    undefined,
    hint,
  );
};

export const failureMessage = (
  error: unknown,
  fallbackCode = 'build.failure',
  fallbackExit = 3,
): FailureMessage => {
  const failure = toBuildFailure(error, fallbackCode, fallbackExit);
  return {
    code: failure.code,
    message: failure.message,
    exitCode: failure.exitCode,
    ...(failure.diagnostics ? { diagnostics: failure.diagnostics } : {}),
    ...(failure.hint !== undefined ? { hint: failure.hint } : {}),
  };
};

export const fromFailureMessage = (
  message: Partial<FailureMessage>,
  fallbackMessage: string,
): BuildFailure =>
  new BuildFailure(
    message.code ?? 'build.failure',
    message.message ?? fallbackMessage,
    message.exitCode ?? 3,
    message.diagnostics,
    message.hint,
  );
