// Canonical Three.js r185 runtime entrypoint: binds the r185 bridge first, then exposes the
// version-agnostic Layer 2 runtime. Every consumer imports the Three.js SDK through this file.
export { THREE_V185_ADAPTER } from './adapter';
export * from './shaderAdapter';
export * from '../../core/actor';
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
  spatialSockets,
  spatialRooms,
  type SpatialInstance,
  type SpatialQuery,
  type SpatialResult,
  type SpatialHit,
  type SpatialPoint,
  type SpatialBody,
} from '../../../spec/spatial';
export {
  RegionalEdits,
  regionalChunkKey,
  type RegionalRevision,
  type RegionalDirty,
} from '../../../spec/regionalIndex';
export * from '../../../spec/gameplay/debug';
export * from '../../core/gameplay/debug';
export * from '../../../spec/gameplay/control';
export * from '../../core/gameplay/control';
export * from '../../../spec/gameplay/view';
export * from '../../core/gameplay/view/input';
export * from '../../core/gameplay/view';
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
export { setKtx2TranscoderBaseUrl } from './ktx2Reader';
export * from '../../core/regionalZip';
export * from '../../core/worldFlora';
export { worldLightFixtures } from '../../../spec/lightFixtures';
export { worldModelBinding, type WorldModelBinding } from '../../../spec/lifeModels';
export * from '../../core/worldLifeNpcs';
export * from '../../core/worldLifeWalk';
export * from '../../core/worldLights';
export * from '../../core/worldParticles';
export * from '../../core/worldSubQuery';
export * from '../../core/worldSurface';
export * from '../../core/worldTypes';
export * from '../../core/worldVehicles';
export * from '../../core/worldWater';
export * from '../../core/worldWaterMath';
export * from '../../core/worldWaterMount';
export * from '../../core/worldUnderwater';
export * from '../../core/worldWaterPom';
export * from '../../core/worldWeather';
export * from '../../core/worldWeatherOcc';
export * from '../../core/worldWetExposure';

export * from '../../core/ux/grid';
export * from '../../../spec/gameplay/combat';
export * from '../../../spec/gameplay/mount';
export * from '../../core/gameplay/combat';
export * from '../../core/gameplay/mount';
export * from '../../core/ux/feedback';
export * from '../../core/ux/feedback/entry';
export * from '../../core/ux/focus';
export * from '../../core/ux/workflows';
export * from '../../../spec/gameplay/delta';
export * from '../../core/gameplay/delta';
export * from '../../core/gameplay/delta/codec';
export * from '../../../spec/gameplay/edits';
export * from '../../../spec/gameplay/interact';
export * from '../../../spec/gameplay/navigation';
export * from '../../core/gameplay/edits';
export * from '../../core/gameplay/interact';
export * from '../../core/gameplay/navigation';
export * from '../../core/ux/world/projection';
export * from '../../core/ux/world';
