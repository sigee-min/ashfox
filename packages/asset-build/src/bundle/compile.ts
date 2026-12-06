import { compileDirectoryWorkspace, type AshfoxSettingsOverride } from '@ashfox/engine-core';
import type { Snapshot } from './contract';
import { failureFromDiagnostics } from './failure';

export const checkSnapshot = (snapshot: Snapshot, settings?: AshfoxSettingsOverride) => {
  const compiled = compileDirectoryWorkspace(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
  );
  if (!compiled.ok) throw failureFromDiagnostics(compiled.diagnostics);
  return compiled;
};
