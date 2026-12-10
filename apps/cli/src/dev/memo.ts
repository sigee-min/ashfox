import { BuildFailure, toBuildFailure, type Snapshot } from '@ashfox/asset-build';
import type { DevDiagnostic } from '@ashfox/render-core';

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly diagnostics: readonly DevDiagnostic[] };

export const toViewerDiagnostics = (error: unknown): readonly DevDiagnostic[] => {
  const failure = toBuildFailure(error, 'dev.compile', 1);
  if (failure.diagnostics && failure.diagnostics.length > 0) return failure.diagnostics;
  return [
    {
      severity: 'error',
      code: failure.code,
      message: failure.message,
      ...(failure.hint !== undefined ? { hint: failure.hint } : {}),
    },
  ];
};

/** Worker crashes, OOM, cancellations and timeouts are independent of the source; the next request retries. */
const TRANSIENT_FAILURE_CODES: ReadonlySet<string> = new Set([
  'build.cancelled',
  'build.worker',
  'build.timeout',
]);
const isSourceFailure = (error: unknown): boolean =>
  error instanceof BuildFailure && !TRANSIENT_FAILURE_CODES.has(error.code);

/** Source-hash keyed memo: only successes and source diagnostics are kept; transient failures retry. */
export const createMemo = <T>(
  limit: number,
  signal: AbortSignal,
  run: (s: Snapshot) => Promise<T>,
) => {
  const entries = new Map<string, Promise<Outcome<T>>>();
  let compiles = 0;
  const get = (snapshot: Snapshot): Promise<Outcome<T>> => {
    const hit = entries.get(snapshot.hash);
    if (hit) {
      entries.delete(snapshot.hash);
      entries.set(snapshot.hash, hit);
      return hit;
    }
    compiles += 1;
    const pending = run(snapshot).then(
      (value): Outcome<T> => ({ ok: true, value }),
      (error: unknown): Outcome<T> => {
        if ((signal.aborted || !isSourceFailure(error)) && entries.get(snapshot.hash) === pending)
          entries.delete(snapshot.hash);
        return { ok: false, diagnostics: toViewerDiagnostics(error) };
      },
    );
    entries.set(snapshot.hash, pending);
    while (entries.size > limit) entries.delete(entries.keys().next().value!);
    return pending;
  };
  return { get, compiles: () => compiles };
};
