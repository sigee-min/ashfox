export {
  worldLightFixtures,
  type WorldLightFixture,
} from '../../../library/sdk/spec/lightFixtures';
export { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { THREE_V185_SHADERS } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';

export { environment } from '../../../library/sdk/spec/ambient';

export * from '../../../../packages/library/sdk/spec/ambienceExports';
export {
  WORLD_MANIFEST_SCHEMA_VERSION,
  WORLD_TIME_STAGES,
  decodeWorldHeightBin,
  readWorldManifest,
  worldChunkFile,
  worldNpcFile,
  type WorldHeightBinFormat,
  type WorldHeightField,
  type WorldManifestWire,
  type WorldNpcFileKind,
  type WorldTimeStage,
} from '../../../../packages/library/sdk/spec/worldManifest';

export {
  ASHFOX_WATER_COMPOSITE_LAYER,
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
} from '../settings';
export {
  computeWorldFogDensity,
  computeWorldSunParams,
  resolveWorldAtmoStage,
  type ComputedWorldSunParams,
  type ResolvedWorldAtmoStage,
  type WorldAtmoStageInput,
  type WorldAtmoStateInput,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
export {
  MAX_ASHFOX_EMISSIVE_LAYERS,
  computeUnderwaterBlend,
  packTerrainEmissiveUniforms,
  sliceAtlasToArrayBuffer,
  type AshfoxTerrainArrayMeta,
  type AshfoxTerrainEmissiveLayer,
} from '../../../../packages/library/sdk/three/core/worldWaterMath';

export {
  WORLD_AERIAL_FRAG_BODY,
  WORLD_AERIAL_FRAG_PARS,
  WORLD_AERIAL_VERT_BODY,
  WORLD_AERIAL_VERT_PARS,
  WORLD_FLORA_FADE_FRAG_BODY,
  WORLD_FLORA_FADE_FRAG_PARS,
  WORLD_FLORA_FADE_VERT_BODY,
  WORLD_FLORA_FADE_VERT_PARS,
  WORLD_FLORA_VERT_BODY,
  WORLD_FLORA_VERT_PARS,
  WORLD_FOLIAGE_NORM_FRAG,
  patchThreeTerrainArrayShaderSource,
} from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';

export const WORLD_SKY_FRAGMENT_GLSL = THREE_V185_SHADERS.worldSkyFrag;
