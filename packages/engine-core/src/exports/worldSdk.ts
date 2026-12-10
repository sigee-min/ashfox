import worldAerialRaw from '../../../../library/sdk/three/v185/shaders/worldAerial.glsl';
import worldGradeFragRaw from '../../../../library/sdk/three/v185/shaders/worldGrade.frag.glsl';
import worldSkyFragRaw from '../../../../library/sdk/three/v185/shaders/worldSky.frag.glsl';
import worldSkyVertRaw from '../../../../library/sdk/three/v185/shaders/worldSky.vert.glsl';
import worldWaterFragRaw from '../../../../library/sdk/three/v185/shaders/worldWater.frag.glsl';
import worldWaterVertRaw from '../../../../library/sdk/three/v185/shaders/worldWater.vert.glsl';
import { parseGlslSections } from '../../../../library/sdk/three/v185/glslSections';
import {
  buildSkyTuningHeader,
  buildWaterTuningHeader,
} from '../../../../library/sdk/three/v185/shaderHeaders';
import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING } from '../settings';

export { WORLD_GRADE_SHADER_SPEC } from '../sdk/three/tuning';
export {
  WORLD_MANIFEST_SCHEMA_VERSION,
  decodeWorldHeightBin,
  readWorldManifest,
  type WorldHeightBinFormat,
  type WorldHeightField,
  type WorldManifestWire,
} from '../export/targets/gltf/world/worldManifest';

export {
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
} from '../settings';
export {
  WORLD_FLORA_FADE_FRAG_BODY,
  WORLD_FLORA_FADE_FRAG_PARS,
  WORLD_FLORA_FADE_VERT_BODY,
  WORLD_FLORA_FADE_VERT_PARS,
  WORLD_FLORA_VERT_BODY,
  WORLD_FLORA_VERT_PARS,
  WORLD_FOLIAGE_NORM_FRAG,
  computeWorldFogDensity,
  computeWorldSunParams,
  resolveWorldAtmoStage,
  type ComputedWorldSunParams,
  type ResolvedWorldAtmoStage,
  type WorldAtmoStageInput,
  type WorldAtmoStateInput,
} from '../../../../library/sdk/three/v185/worldAtmoMath';
export {
  ASHFOX_POM_ENABLE_UNIFORM,
  MAX_ASHFOX_EMISSIVE_LAYERS,
  applyObliqueClipToProjArray,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
  packTerrainEmissiveUniforms,
  patchThreeTerrainArrayShaderSource,
  sliceAtlasToArrayBuffer,
  type AshfoxTerrainArrayMeta,
  type AshfoxTerrainEmissiveLayer,
  type PlanarReflPose,
} from '../../../../library/sdk/three/v185/worldWaterMath';

const AERIAL_SECTIONS = parseGlslSections(worldAerialRaw);

export const WORLD_AERIAL_VERT_PARS = AERIAL_SECTIONS.vert_pars!;
export const WORLD_AERIAL_VERT_BODY = AERIAL_SECTIONS.vert_body!;
export const WORLD_AERIAL_FRAG_PARS = AERIAL_SECTIONS.frag_pars!;
export const WORLD_AERIAL_FRAG_BODY = AERIAL_SECTIONS.frag_body!;

export const WORLD_SKY_VERTEX_GLSL = worldSkyVertRaw;
export const WORLD_SKY_FRAGMENT_GLSL = buildSkyTuningHeader(WORLD_ATMO_TUNING) + worldSkyFragRaw;

export const WORLD_GRADE_FRAGMENT_GLSL = worldGradeFragRaw;

export const WORLD_WATER_VERTEX_GLSL = worldWaterVertRaw;
export const WORLD_WATER_FRAGMENT_GLSL =
  buildWaterTuningHeader(WORLD_WATER_TUNING, WORLD_ATMO_TUNING) + worldWaterFragRaw;
