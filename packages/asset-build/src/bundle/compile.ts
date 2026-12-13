import type { AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import {
  compileDirectoryWorkspace,
  prepareWorldWorkspaceEntry,
} from '@ashfox/engine-core/exports/world';
import { BuildFailure, type Snapshot } from './contract';
import { failureFromDiagnostics } from './failure';

export { makeTransientSnapshot } from './compileCore';

export const checkSnapshot = (
  snapshot: Snapshot,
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

/** Compiles a single-entry world snapshot without exporting all chunks or running full audit. */
export const prepareWorldSnapshot = (
  snapshot: Snapshot,
  settings?: AshfoxSettingsOverride,
  request?: Parameters<typeof prepareWorldWorkspaceEntry>[4],
) => {
  const prepared = prepareWorldWorkspaceEntry(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
    request,
  );
  if (!prepared.ok) {
    const failure = prepared.diagnostics[0];
    if (failure?.code === 'observe.view' || failure?.code === 'observe.option')
      throw new BuildFailure(failure.code, failure.message, 2);
    throw failureFromDiagnostics(prepared.diagnostics);
  }
  return prepared;
};
