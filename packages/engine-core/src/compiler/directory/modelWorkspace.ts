import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { sliceWorkspacePackages, workspaceManifest } from '../../project/directory/slice';
import { DEFAULT_WORKSPACE_LIMITS } from '../../project/workspace';
import { emptyWorkspaceLock, sealWorkspaceCandidate } from '../../project/workspace/seal';

/** Directory packages are local. Seal their selected sources together to derive the lock. */
export const sealModelWorkspace = (
  packages: DirectoryWorkspace['packages'],
  sources: readonly DirectoryFile[],
  keepEntryPaths: ReadonlySet<string>,
) => {
  return sealSelectedModels(
    sliceWorkspacePackages(packages, {
      keepEntryPaths,
      keepModulePaths: new Set(sources.map((file) => file.path)),
    }),
    sources,
  );
};

export const sealSelectedModels = (
  packages: DirectoryWorkspace['packages'],
  sources: readonly DirectoryFile[],
) => {
  const manifest = workspaceManifest(packages);
  return sealWorkspaceCandidate(
    { files: [], manifest, lock: emptyWorkspaceLock() },
    sources,
    manifest,
    DEFAULT_WORKSPACE_LIMITS,
  );
};
