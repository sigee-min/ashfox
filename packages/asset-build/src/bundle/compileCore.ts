import {
  compileNonWorldDirectory,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core/exports/nonWorld';
import type { Snapshot } from './contract';
import { failureFromDiagnostics } from './failure';

/** Compiles a non-world workspace snapshot without pulling the world compiler into the closure. */
export const checkNonWorldSnapshot = (
  snapshot: Pick<Snapshot, 'configuration' | 'files'>,
  settings?: AshfoxSettingsOverride,
): Extract<ReturnType<typeof compileNonWorldDirectory>, { readonly ok: true }> => {
  const compiled = compileNonWorldDirectory(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
  );
  if (!compiled.ok) throw failureFromDiagnostics(compiled.diagnostics);
  return compiled;
};
