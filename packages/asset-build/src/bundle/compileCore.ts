import {
  compileNonWorldDirectory,
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type DirectoryFile,
} from '@ashfox/engine-core/exports/nonWorld';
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

/** Compiles a non-world workspace snapshot without pulling the world compiler into the closure. */
export const checkNonWorldSnapshot = (
  snapshot: Snapshot,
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
