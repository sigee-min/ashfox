import {
  exportNonWorldDirectoryWorkspace,
  evaluateStructureQuality,
  compileFailure,
  type PreparedAssetModules,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core/exports/nonWorld';
import type { Snapshot } from './contract';
import { failureFromDiagnostics } from './failure';

export const compileChecked = <T>(build: () => T): T => {
  try {
    return build();
  } catch (error) {
    throw failureFromDiagnostics(compileFailure(error).diagnostics);
  }
};

/** Compiles a non-world workspace snapshot without pulling the world compiler into the closure. */
export const checkNonWorldSnapshot = (
  snapshot: Pick<Snapshot, 'configuration' | 'files'> & {
    readonly assetModules?: PreparedAssetModules;
  },
  settings?: AshfoxSettingsOverride,
): Extract<ReturnType<typeof exportNonWorldDirectoryWorkspace>, { readonly ok: true }> => {
  const compiled = exportNonWorldDirectoryWorkspace(
    snapshot.configuration,
    snapshot.files,
    evaluateStructureQuality,
    true,
    undefined,
    settings,
    snapshot.assetModules,
  );
  if (!compiled.ok) throw failureFromDiagnostics(compiled.diagnostics);
  return compiled;
};
