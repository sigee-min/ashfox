// Canonical Three.js r185 runtime entrypoint: binds the r185 bridge first, then exposes the
// version-agnostic Layer 2 runtime. Every consumer imports the Three.js SDK through this file.
export {
  ASHFOX_WATER_COMPOSITE_LAYER,
  CONTINUATION_LAYER_BIT,
  THREE_V185_ADAPTER,
} from './adapter';
export * from './shaderAdapter';
export * from '../../core/actor';
export * from '../../core/batch';
export { serveSimulation } from '../../core/worker';
export { installSimulationModule } from '../../../spec/simulation';
export { loadPoseModule } from '../../core/actorPose';
export { openVoxelWorld } from '../../core/voxel/operations';
export { VoxelRuntime } from '../../core/voxel/runtime';
export {
  readPoseRig,
  evaluatePose,
  hitzonesAt,
  poseHit,
  type AshfoxPoseRig,
  type AshfoxPose,
  type AshfoxPoseLayer,
  type AshfoxPoseControls,
  type AshfoxPoseGrip,
  type AshfoxPoseReaction,
  type AshfoxWorldZone,
} from '../../core/pose';
export * from '../../core/adapter';
export * from '../../core/armIk';
export * from '../../core/armor';
export * from '../../core/assets';
export * from '../../core/bounds';
export * from '../../core/crowd';
export * from '../../core/glbPrepare';
export * from '../../core/glslSections';
export * from '../../core/helpers';
export * from '../../core/hotReload';
export * from '../../core/post';
export * from '../../core/regionalTypes';
export * from '../../core/regionalWorld';
export { RegionalSpatial } from '../../core/spatial/regional';
export { SpatialWorld, type SpatialBudget } from '../../core/spatial/world';
export {
  readSpatial,
  spatialLayerNames,
  spatialSockets,
  spatialRooms,
  type Layer,
  type SpatialInstance,
  type SpatialQuery,
  type SpatialResult,
  type SpatialHit,
  type SpatialPoint,
  type SpatialBody,
} from '../../../spec/spatial';
export { regionalChunkKey, type RegionalRevision } from '../../../spec/regionalIndex';
export * from '../../core/gameplay/control';
export * from '../../../spec/gameplay/entities';
export * from '../../core/gameplay/entities';
export * from '../../core/runtime';
export * from '../../core/soundPool';
export * from '../../core/sprite';
export * from '../../core/spriteTypes';
export * from '../../core/types';
export * from '../../core/vfx';
export * from '../../core/worldAtmo';
export * from '../../core/worldAtmoMath';
import { bindKtx2Reader } from '../../core/regionalTextures';
import { createKtx2Reader } from './ktx2Reader';
bindKtx2Reader(createKtx2Reader);
export * from '../../core/worldFlora';
export { setWorldCamera, setWorldQuality } from '../../core/worldIntent';
export * from '../../core/worldLights';
export * from '../../core/worldParticles';
export * from '../../core/worldSubQuery';
export * from '../../core/worldSurface';
export * from '../../core/worldTypes';
export * from '../../core/worldWater';
export * from '../../core/worldWaterMath';
export * from '../../core/worldWaterMount';
export * from '../../core/worldUnderwater';
export * from '../../core/worldWaterPom';
export * from '../../core/worldWeather';
export * from '../../core/worldWeatherOcc';
export * from '../../core/worldWetExposure';

export * from '../../../spec/gameplay/delta';
export * from '../../core/gameplay/delta';
export * from '../../core/gameplay/delta/codec';
export * from '../../../spec/gameplay/edits';
export * from '../../../spec/gameplay/navigation';
export { CAMERA_LENS_LIMITS } from '../../../spec/camera';
export type { LocalTravel } from '../../../language/motion';
export type { GameSpace } from '../../../spec/gameNested';
export type { AshfoxUi } from '../../core/bitmap';
export { MissingGlyph } from '../../../spec/bitmap';
