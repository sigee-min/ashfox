import { worldAmbience, compileNodeBundle as compileBundle } from './entries/worldAmbience';
import { compileGamePack as compilePack } from './packs/game/compile';
import { projectHostedBundle } from './bundle/delivery/worldDelivery';
import {
  isWorldDeliveryLayout,
  type WorldDeliveryLayout,
  type WorldDeliveryLimits,
} from '../../library/sdk/spec/worldDelivery';
import { BuildFailure, type Snapshot } from './bundle/contract';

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
export { threeTranscoderFiles } from './bundle/sdk';
export { verifyBundle, verifyCurrent, type VerifyBundleOptions } from './node/verify';
export { verifyWorkspaceCueLinks } from './node/verifyMeta';
export { publishBundle, withOutputLocks } from './node/publish';
export {
  buildWorldDeliveryArtifacts,
  projectHostedBundle,
  type WorldDeliveryBuildOptions,
} from './bundle/delivery/worldDelivery';
export { worldDeliveryGenerationOf } from './bundle/receipt';
export {
  WORLD_DELIVERY_FILE,
  WORLD_DELIVERY_LAYOUTS,
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_HOSTED_MAX_FILE_BYTES,
  WORLD_PART_MAX_BYTES,
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAYS_FILE,
  WORLD_TERRAIN_ARRAYS_FORMAT,
  WORLD_TERRAIN_ARRAYS_VERSION,
  WORLD_TERRAIN_ARRAY_PROFILE,
  WORLD_TERRAIN_ARRAY_SLOTS,
  isWorldDeliveryLayout,
  validateKtx2Header,
  validateTerrainArraysDescriptor,
  validateWorldDelivery,
  type TerrainArraysDescriptor,
  type WorldDeliveryLayout,
  type WorldDeliveryManifest,
} from '../../library/sdk/spec/worldDelivery';
export {
  TERRAIN_ARRAY_SLOT_SPECS,
  decodeTerrainPngRgba,
  finalizeTerrainArrayArtifacts,
  mergeKtx2ArrayBatches,
  planWorldTerrainArrayEncoding,
  sliceSlotLayers,
  terrainArraysCoveragePaths,
} from './bundle/delivery/terrainArrays';
export type { Snapshot, CompiledBundle, FailureDiagnostic } from './bundle/contract';

export { checkNodeSnapshot } from './node/compile';
/** Compiles a bundle in `'portable'` (default) or explicit `'hosted'` delivery layout with separate cache keys. */
export const compileNodeBundle = async (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: Parameters<typeof compileBundle>[3] & {
    readonly deliveryLayout?: WorldDeliveryLayout;
    readonly deliveryLimits?: WorldDeliveryLimits;
  },
) => {
  const { deliveryLayout = 'portable', deliveryLimits, ...rest } = options ?? {};
  if (!isWorldDeliveryLayout(deliveryLayout)) {
    throw new BuildFailure(
      'output.layout',
      `Invalid world delivery layout: ${String(deliveryLayout)}`,
      3,
    );
  }
  const baseInvalidator = rest.compilerInvalidator ?? process.env.ASHFOX_CACHE_INVALIDATOR ?? '';
  const bundle = await compileBundle(snapshot, toolchain, signal, {
    ...rest,
    ...(deliveryLayout === 'portable'
      ? {}
      : { compilerInvalidator: `${baseInvalidator}|delivery=${deliveryLayout}` }),
  });
  return deliveryLayout === 'hosted' ? projectHostedBundle(bundle, deliveryLimits) : bundle;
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
export {
  buildRegionalWorld,
  regionalSourceOf,
  worldGenerationFiles,
  type RegionalBuildResult,
} from './node/regionalBuild';
export { createVorbisEncoder, decodeVorbis, readVorbisComments } from './node/vorbis';
