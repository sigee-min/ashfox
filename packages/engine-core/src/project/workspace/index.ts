export {
  ASHFOX_LOCK_FORMAT,
  ASHFOX_LOCK_VERSION,
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  type AuthoredAssetWorkspace,
  type LockedPackage,
  type Sha256Digest,
  type WorkspaceFile,
  type WorkspaceManifest,
  type WorkspacePackage,
} from './contract';

export { type WorkspaceDiagnostic } from './diagnostic';

export {
  collectModelCueTarget,
  validateDirectoryCueLinks,
  type WorkspaceCueModelTarget,
} from './cueLinker';

export { DEFAULT_WORKSPACE_LIMITS } from './limits';

export {
  computePackageContentHash,
  computePackageInterfaceHash,
  computePackageManifestHash,
  computeSourceContentHash,
  computeWorkspaceHash,
} from './hash';

export { readWorkspaceLock } from './lockSchema';
export { readWorkspaceManifest } from './schema';

import { type AuthoredAssetWorkspace } from './contract';
import { type WorkspaceReadResult } from './diagnostic';
import type { WorkspaceEntryBuild, WorkspaceEntrySelector } from './graph/contract';
import { type ResolveWorkspaceEntryOptions, resolveWorkspaceEntryCompilation } from './graph';

/** Public projection that intentionally omits the semantic closure. */
export const resolveWorkspaceEntry = (
  input: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): WorkspaceReadResult<WorkspaceEntryBuild> => {
  const resolved = resolveWorkspaceEntryCompilation(input, selector, options);
  if (!resolved.ok) return resolved;
  return { ok: true, value: resolved.value.build };
};

export type { WorkspaceEntrySelector } from './graph/contract';
