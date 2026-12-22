import { worldAmbience } from './entries/worldAmbience';
import { compileGamePack as compilePack } from './packs/game/compile';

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
export { checkSnapshot, prepareWorldSnapshot } from './bundle/compile';
export { verifyBundle, verifyCurrent } from './node/verify';
export { verifyWorkspaceCueLinks } from './node/verifyMeta';
export { publishBundle, withOutputLocks } from './node/publish';
export { buildWorldDeliveryArtifacts } from './bundle/delivery/worldDelivery';
export { worldDeliveryGenerationOf } from './bundle/receipt';
export {
  WORLD_DELIVERY_FILE,
  WORLD_PART_MAX_BYTES,
  validateWorldDelivery,
  type WorldDeliveryManifest,
} from '../../library/sdk/spec/worldDelivery';
export type { Snapshot, CompiledBundle, FailureDiagnostic } from './bundle/contract';

export { checkNodeSnapshot } from './node/compile';
export { compileNodeBundle } from './entries/worldAmbience';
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
  compileWorldLifeModels,
  compileWorldSettlementStructures,
  createWorldNpcCompiler,
  type WorldImportSources,
} from './node/worldImports';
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
export { compileWorldBundleParallel } from './node/worldChunkPool';
export { createVorbisEncoder, decodeVorbis, readVorbisComments } from './node/vorbis';
