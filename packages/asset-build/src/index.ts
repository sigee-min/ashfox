import { worldAmbience, compileNodeBundle as compileBundle } from './entries/worldAmbience';
import { compileGamePack as compilePack } from './packs/game/compile';
import { assertHostedBudget } from './bundle/budget';
import type { Snapshot } from './bundle/contract';

export { BuildFailure } from './bundle/contract';
export { failureMessage, toBuildFailure } from './bundle/failure';
export {
  DEFAULT_WORKSPACE_EXCLUSIONS,
  WORKSPACE_CONFIG_FILES,
  isExcludedWorkspaceSubtree,
  isIgnoredWorkspaceEvent,
  isWorkspaceConfigFile,
  workspaceExclusionsFromConfig,
  type WorkspaceExclusions,
} from './shared/exclusions';
export { loadWorkspaceConfig, readSnapshot } from './node/snapshot';
export { checkSnapshot } from './bundle/compile';
export { WORLD_HOSTED_MAX_FILE_BYTES } from '../../library/sdk/spec/worldDelivery';
export { threeTranscoderFiles } from './bundle/sdk';
export { verifyBundle, verifyCurrent, type VerifyBundleOptions } from './node/verify';
export { verifyWorkspaceCueLinks } from './node/verifyMeta';
export { publishBundle, withOutputLocks } from './node/publish';
export type { Snapshot, CompiledBundle, FailureDiagnostic } from './bundle/contract';

export { checkNodeSnapshot } from './node/compile';
/** Compiles a bundle; `hosted` also holds it to the file limit of the public host. */
export const compileNodeBundle = async (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: Parameters<typeof compileBundle>[3] & { readonly hosted?: boolean },
) => {
  const { hosted = false, ...rest } = options ?? {};
  const bundle = await compileBundle(snapshot, toolchain, signal, rest);
  if (hosted) assertHostedBudget(bundle);
  return bundle;
};
export {
  DOMAIN_BUILD_ENTRIES,
  DOMAIN_NAME_TO_KIND,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
  resolveDomainBuildEntry,
} from './entries/table';
export { DISK_CACHE_TOUCH_LOG_ENV, diskCacheBudgetBytes } from './node/diskCache';
export const compileGamePack: typeof compilePack = (pack, assets, artifacts, encoder, options) =>
  compilePack(pack, assets, artifacts, encoder, { ...options, worldAmbience });
export { readGameAssetManifest } from './packs/game/read';
export { packGameSpriteAtlas } from './packs/game/spriteAtlas';
export { openModelProject } from './bundle/delivery/model';
export { parseSpriteNineSlice } from './bundle/delivery/sprite';
export { readStandalone } from './node/standalone';
export {
  assertWorkspaceLayout,
  narrowSnapshotToEntries,
  requireEntryClosure,
  resolveBuildOptions,
  validateDeclaredSnapshotFiles,
  validateModelEntryGraph,
} from './node/planLayout';
export { readSingleSnapshot } from './node/snapshot';
export { loadBundledStdLibrary } from './node/stdlib';

export { runJob, WORKER_JOB_TIMEOUT_SECONDS } from './node/job';
export { executeWorkerTask, startPoolWorker } from './node/workerTask';
export {
  buildRegionalWorld,
  regionalSourceOf,
  worldGenerationFiles,
  type RegionalBuildResult,
} from './node/regionalBuild';
export { createVorbisEncoder, decodeVorbis, readVorbisComments } from './node/vorbis';
