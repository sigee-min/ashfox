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
export * from '../../core/runtime';
export * from '../../core/soundPool';
export * from '../../core/sprite';
export * from '../../core/spriteTypes';
export * from '../../core/types';
export * from '../../core/vfx';
export * from '../../core/world';
export * from '../../core/worldAtmo';
export * from '../../core/worldAtmoMath';
export {
  WORLD_DELIVERY_FILE,
  WORLD_DELIVERY_LAYOUTS,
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
  worldDeliveryPhysicalPaths,
  type TerrainArraysDescriptor,
  type WorldDeliveryLayout,
} from '../../../spec/worldDelivery';
export * from './terrainArrays';
import { bindTerrainArraysLoader } from '../../core/worldWaterPom';
import { loadWorldTerrainArrays } from './terrainArrays';
bindTerrainArraysLoader((opts) =>
  loadWorldTerrainArrays(opts as Parameters<typeof loadWorldTerrainArrays>[0]),
);
import { bindKtx2Reader } from '../../core/regionalTextures';
import { createKtx2Reader } from './ktx2Reader';
bindKtx2Reader(createKtx2Reader);
export * from '../../core/worldDelivery';
export * from '../../core/regionalZip';
export * from '../../core/worldFlora';
export * from '../../core/worldLife';
export { worldLightFixtures } from '../../../spec/lightFixtures';
export { worldModelBindings, worldLifeModels } from '../../../spec/lifeModels';
export * from '../../core/worldLifeCast';
export * from '../../core/worldLifeNpcs';
export * from '../../core/worldLifeWalk';
export * from '../../core/worldLights';
export * from '../../core/worldParticles';
export * from '../../core/worldQuery';
export * from '../../core/worldSchedule';
export * from '../../core/worldStream';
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
