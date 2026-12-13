/**
 * Canonical fail-closed `.world.json` wire schema, validator and `.height.bin`
 * decoder for the world exporter in `worldChunk.ts`. The host-neutral source
 * lives in `packages/library/sdk/spec/worldManifest.ts` so the SDK generators can
 * project it; every engine-core and runtime consumer imports it from here or
 * through `@ashfox/engine-core/exports/worldSdk`.
 */
export {
  WORLD_CHUNK_WIRE,
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_HEIGHT_BIN_WIRE,
  WORLD_MANIFEST_SCHEMA_VERSION,
  WORLD_MANIFEST_WIRE,
  WORLD_TIME_STAGES,
  decodeWorldHeightBin,
  readWorldManifest,
  worldChunkFile,
  type WorldHeightBinFormat,
  type WorldHeightField,
  type WorldManifestChunkWire,
  type WorldAtmosphereWire,
  type WorldManifestWire,
  type WorldTimeStage,
} from '../../../../../../../packages/library/sdk/spec/worldManifest';
export type { WorldAmbienceWire } from '../../../../../../../packages/library/sdk/spec/ambience';
