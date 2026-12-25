import type { AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import { compileDirectoryWorkspace } from '@ashfox/engine-core/exports/workspace';
import type { Snapshot } from './contract';
import { failureFromDiagnostics } from './failure';

export const checkSnapshot = (
  snapshot: Pick<Snapshot, 'configuration' | 'files'>,
  settings?: AshfoxSettingsOverride,
): Extract<ReturnType<typeof compileDirectoryWorkspace>, { readonly ok: true }> => {
  const compiled = compileDirectoryWorkspace(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
  );
  if (!compiled.ok) throw failureFromDiagnostics(compiled.diagnostics);
  return compiled;
};
