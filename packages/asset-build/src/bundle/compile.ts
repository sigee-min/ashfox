import {
  compileDirectoryWorkspace,
  prepareWorldWorkspaceEntry,
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type DirectoryFile,
} from '@ashfox/engine-core';
import type { Snapshot } from './contract';
import { failureFromDiagnostics } from './failure';

/** In-memory workspace slice for compilation only, without filesystem identity. */
export const makeTransientSnapshot = (
  configuration: string,
  files: readonly DirectoryFile[],
): Snapshot => ({
  input: '.ashfoxworkspace',
  root: '',
  configuration,
  config: readDirectoryWorkspace(configuration),
  files,
  hash: '',
});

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

/** Compiles a single-entry world snapshot without exporting all chunks or running full audit. */
export const prepareWorldSnapshot = (snapshot: Snapshot, settings?: AshfoxSettingsOverride) => {
  const prepared = prepareWorldWorkspaceEntry(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
  );
  if (!prepared.ok) throw failureFromDiagnostics(prepared.diagnostics);
  return prepared;
};
