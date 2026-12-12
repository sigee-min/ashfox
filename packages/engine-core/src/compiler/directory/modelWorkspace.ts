import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { sliceWorkspacePackages, workspaceManifest } from '../../project/directory/slice';
import {
  ASHFOX_LOCK_FORMAT,
  ASHFOX_LOCK_VERSION,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  DEFAULT_WORKSPACE_LIMITS,
} from '../../project/workspace';
import { sealWorkspaceCandidate } from '../../project/workspace/seal';

/** Directory packages are local. Seal their selected sources together to derive the lock. */
export const sealModelWorkspace = (
  packages: DirectoryWorkspace['packages'],
  sources: readonly DirectoryFile[],
  keepEntryPaths: ReadonlySet<string>,
) => {
  const manifest = workspaceManifest(
    sliceWorkspacePackages(packages, {
      keepEntryPaths,
      keepModulePaths: new Set(sources.map((file) => file.path)),
    }),
  );
  const lock = {
    format: ASHFOX_LOCK_FORMAT,
    version: ASHFOX_LOCK_VERSION,
    compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
    packages: [],
  };
  return sealWorkspaceCandidate(
    { files: [], manifest, lock },
    sources,
    manifest,
    DEFAULT_WORKSPACE_LIMITS,
  );
};
