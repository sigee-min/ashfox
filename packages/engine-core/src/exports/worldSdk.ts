export {
  worldLightFixtures,
  type WorldLightFixture,
} from '../../../library/sdk/spec/lightFixtures';
export { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING } from '../settings';
import { THREE_V185_SHADERS } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';

export {
  worldNpcFile,
  type WorldNpcFileKind,
} from '../../../../packages/library/sdk/spec/worldManifest';
export { buildingLightEffects } from '../compiler/world/fixtureLights';
export { WORLD_WEATHER_PRESETS } from '../compiler/world/weather';

export {
  AMBIENCE_ACOUSTIC_SPACES,
  AMBIENCE_EMITTER_SHAPES,
  AMBIENCE_PRESET_IDS,
  AMBIENCE_REVERB_SPACES,
  WORLD_AMBIENCE_TUNING,
  ambienceBedContains,
  ambienceCrossfadeAlpha,
  ambienceDistanceGain,
  ambienceVoicePriority,
  crossEnclosureOcclusion,
  dbToLinearGain,
  outdoorBedOcclusion,
  projectPointToPolyline,
  type AmbienceAcousticSpace,
  type AmbienceEmitterShape,
  type AmbienceOcclusion,
  type AmbiencePolylineProjection,
  type AmbiencePresetId,
  type AmbiencePriorityInput,
  type AmbienceReverbSpace,
  type AmbienceTuningSpec,
  type AmbienceVec3,
  type WorldAmbienceBed,
  type WorldAmbienceEmitter,
  type WorldAmbienceEnclosure,
  type WorldAmbienceLayerWire,
  type WorldAmbiencePresetWire,
  type WorldAmbienceWire,
} from '../../../../packages/library/sdk/spec/ambience';
export {
  WORLD_MANIFEST_SCHEMA_VERSION,
  WORLD_TIME_STAGES,
  decodeWorldHeightBin,
  readWorldManifest,
  worldChunkFile,
  type WorldHeightBinFormat,
  type WorldHeightField,
  type WorldManifestWire,
  type WorldTimeStage,
} from '../export/targets/gltf/world/worldManifest';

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

export const WORLD_SKY_VERTEX_GLSL = THREE_V185_SHADERS.worldSkyVert;
export const WORLD_SKY_FRAGMENT_GLSL =
  THREE_V185_SHADERS.skyHeader(WORLD_ATMO_TUNING) + THREE_V185_SHADERS.worldSkyFrag;

export const WORLD_GRADE_FRAGMENT_GLSL = THREE_V185_SHADERS.worldGradeFrag;

export const WORLD_WATER_VERTEX_GLSL = THREE_V185_SHADERS.worldWaterVert;
export const WORLD_WATER_FRAGMENT_GLSL =
  THREE_V185_SHADERS.waterHeader(WORLD_WATER_TUNING, WORLD_ATMO_TUNING) +
  THREE_V185_SHADERS.worldWaterFrag;
