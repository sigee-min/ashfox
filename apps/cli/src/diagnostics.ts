import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import { BuildFailure, toBuildFailure, type FailureDiagnostic } from '@ashfox/asset-build';
import type { SourceLocation } from '@ashfox/engine-core';
import { isOnboardingCommand } from './commands/usage';

interface DiagnosticLike extends DiagnosticDetails {
  readonly severity?: string;
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly hint?: string;
  readonly location?: SourceLocation;
}

/** Formats the canonical `ashfox-cli-result` JSON envelope for one command result. */
export const formatCliResult = (
  command: string,
  ok: boolean,
  result: unknown,
  diagnostics: readonly unknown[] = [],
): string =>
  JSON.stringify({
    format: 'ashfox-cli-result',
    version: 1,
    command,
    ok,
    diagnostics,
    result,
  }) + '\n';

/** Writes either the canonical JSON envelope (`--json`) or human text to stdout. */
export const emitCliResult = (
  command: string,
  value: unknown,
  json: boolean,
  human: string,
): void => {
  process.stdout.write(json ? formatCliResult(command, true, value) : human);
};

/** Writes the canonical JSON CLI envelope for one command result to stdout. */
export const writeCliResult = (
  command: string,
  ok: boolean,
  value: unknown,
  diagnostics: readonly unknown[] = [],
): void => {
  process.stdout.write(formatCliResult(command, ok, value, diagnostics));
};

/**
 * Writes a successful result whose warnings are also printed to stderr unless
 * `--json` asked for the envelope alone.
 */
export const writeCliSuccess = (
  command: string,
  args: readonly string[],
  value: unknown,
  warnings: readonly DiagnosticLike[],
): void => {
  if (!args.includes('--json'))
    warnings.forEach((w) => process.stderr.write(formatDiagnosticLine(w)));
  writeCliResult(command, true, value, warnings);
};

/** `--strict` turns any build warning into a quality-gate failure (exit code 3). */
export const assertNoStrictWarnings = (
  warnings: readonly FailureDiagnostic[],
  strict: boolean,
): void => {
  if (!strict || warnings.length === 0) return;
  throw new BuildFailure(
    'cli.strict',
    `${warnings.length} warning(s) are errors under --strict`,
    3,
    warnings.map((w) => ({ ...w, severity: 'error' as const })),
  );
};

export const failureDiagnostics = (failure: BuildFailure): readonly DiagnosticLike[] =>
  failure.diagnostics && failure.diagnostics.length > 0
    ? failure.diagnostics
    : [
        {
          severity: 'error',
          code: failure.code,
          message: failure.message,
          ...(failure.hint !== undefined ? { hint: failure.hint } : {}),
        },
      ];

/** `file:line:col` from the structured location; the message never carries a position. */
const formatLocation = (d: DiagnosticLike): string => {
  if (d.location) return `${d.location.file}:${d.location.line}:${d.location.column}: `;
  return d.file && !d.message.startsWith(d.file) ? `${d.file}: ` : '';
};

/** Human stderr line for one diagnostic; shared by every CLI verb and `ashfox dev`. */
export const formatDiagnosticLine = (d: DiagnosticLike, prefix = 'ashfox'): string => {
  const hint = d.hint ? `\n  ${d.hint}` : '';
  return `${prefix} [${d.code}]: ${formatLocation(d)}${d.message}${hint}\n`;
};

/** Formats a thrown CLI error onto stderr/stdout and sets process.exitCode. */
export const handleCliFailure = (
  command: string,
  args: readonly string[],
  error: unknown,
): void => {
  const failure = toBuildFailure(error);
  const diagnostics = failureDiagnostics(failure);
  const wantJson = args.includes('--json');
  process.exitCode = failure.exitCode;
  if (isOnboardingCommand(command) && !wantJson) {
    process.stderr.write(
      `ashfox: ${failure.message}${failure.hint ? `\n  ${failure.hint}` : ''}\n`,
    );
    return;
  }
  if (command === 'render') {
    const first = diagnostics[0];
    const err = {
      code: failure.code,
      message: failure.message,
      ...(first?.file !== undefined ? { file: first.file } : {}),
      ...(first?.location !== undefined ? { location: first.location } : {}),
      ...(failure.hint ? { hint: failure.hint } : {}),
      diagnostics,
    };
    process.stderr.write(JSON.stringify({ ok: false, error: err }) + '\n');
    return;
  }
  if (!wantJson) diagnostics.forEach((d) => process.stderr.write(formatDiagnosticLine(d)));
  writeCliResult(command, false, null, diagnostics);
};
