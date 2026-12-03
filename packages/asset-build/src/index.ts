export { BuildFailure } from './bundle/contract';
export { readSnapshot } from './node/snapshot';
export { checkSnapshot, compileBundle } from './bundle/compile';
export { verifyCurrent } from './node/verify';
export { verifyWorkspaceCueLinks } from './node/verifyMeta';
export { publishBundle, withOutputLocks } from './node/publish';
export type { Snapshot, CompiledBundle, FailureDiagnostic } from './bundle/contract';

export { checkNodeSnapshot, compileNodeBundle, type NodeCheckResult } from './node/compile';
export type { NodeBuildOptions } from './node/diskCache';
export type { PackEncoder } from './bundle/contract';
export type { GameAssetManifest, RuntimeAsset } from './packs/game/contract';
export { compileGamePack } from './packs/game/compile';
export { readGameAssetManifest } from './packs/game/read';
export {
  packGameSpriteAtlas,
  type SpriteAtlasFrame,
  type SpriteAtlasInput,
  type SpriteAtlasManifest,
  type SpriteAtlasOptions,
  type SpriteAtlasResult,
} from './packs/game/spriteAtlas';
export {
  packSharedWorldPropAtlas,
  type WorldPropAtlasOptions,
  type WorldPropAtlasResult,
  type WorldPropAtlasStats,
} from './packs/game/worldAtlas';
export { parseSpriteNineSlice, type SpriteNineSliceMargins } from './bundle/delivery/sprite';
export { readStandalone } from './node/standalone';
export { readSingleSnapshot } from './node/snapshot';
export {
  clearStdLibraryCache,
  collectLocalStdOverrides,
  loadBundledStdLibrary,
  resolveStdLibraryFiles,
} from './node/stdlib';

export { runJob } from './node/job';
export { startPoolWorker } from './node/workerTask';
export { compileWorldBundleParallel, type WorldParallelOptions } from './node/worldChunkPool';
export { createVorbisEncoder, decodeVorbis, readVorbisComments } from './node/vorbis';
