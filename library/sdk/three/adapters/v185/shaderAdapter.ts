import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../../spec/atmo';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../../spec/water';
import type { ThreeShaderBridge, ThreeShaderSources } from '../../core/adapter';
import { parseGlslSections } from '../../core/glslSections';
import crowdSkinGlsl from './shaders/crowdSkin.glsl';
import worldAerialGlsl from './shaders/worldAerial.glsl';
import worldFloraGlsl from './shaders/worldFlora.glsl';
import worldGradeFragGlsl from './shaders/worldGrade.frag.glsl';
import worldGradeVertGlsl from './shaders/worldGrade.vert.glsl';
import worldPomGlsl from './shaders/worldPom.glsl';
import worldSkyFragGlsl from './shaders/worldSky.frag.glsl';
import worldSkyVertGlsl from './shaders/worldSky.vert.glsl';
import worldWaterFragGlsl from './shaders/worldWater.frag.glsl';
import worldWaterVertGlsl from './shaders/worldWater.vert.glsl';

function fmtFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function fmtVec3(rgb: readonly [number, number, number]): string {
  return rgb.map(fmtFloat).join(', ');
}

function defineBlock(entries: readonly (readonly [string, string])[]): string {
  return entries.map(([name, val]) => `#define ${name} ${val}`).join('\n') + '\n';
}

export function buildSkyTuningHeader(
  atmo: Omit<AtmoTuningSpec, 'cloudShadeMix'> & { readonly cloudShadeMix?: number },
): string {
  const cloudShadeMix =
    typeof atmo.cloudShadeMix === 'number' ? atmo.cloudShadeMix : WORLD_ATMO_TUNING.cloudShadeMix;
  return defineBlock([
    ['ASHFOX_RAYLEIGH_ZENITH_POWER', fmtFloat(atmo.rayleighZenithPower)],
    ['ASHFOX_HORIZON_HAZE_FALLOFF', fmtFloat(atmo.horizonHazeFalloff)],
    ['ASHFOX_HORIZON_HAZE_STRENGTH', fmtFloat(atmo.horizonHazeStrength)],
    ['ASHFOX_MIE_ANISOTROPY', fmtFloat(atmo.mieAnisotropy)],
    ['ASHFOX_MIE_GLOW_STRENGTH', fmtFloat(atmo.mieGlowStrength)],
    ['ASHFOX_SUN_HALO_WIDE_POWER', fmtFloat(atmo.sunHaloWidePower)],
    ['ASHFOX_SUN_HALO_WIDE_GAIN', fmtFloat(atmo.sunHaloWideGain)],
    ['ASHFOX_SUN_HALO_CORE_POWER', fmtFloat(atmo.sunHaloCorePower)],
    ['ASHFOX_SUN_HALO_CORE_GAIN', fmtFloat(atmo.sunHaloCoreGain)],
    ['ASHFOX_CLOUD_LAYER1_SCALE', fmtFloat(atmo.cloudLayer1Scale)],
    ['ASHFOX_CLOUD_LAYER2_SCALE', fmtFloat(atmo.cloudLayer2Scale)],
    ['ASHFOX_CLOUD_SPEED_X', fmtFloat(atmo.cloudSpeedX)],
    ['ASHFOX_CLOUD_SPEED_Z', fmtFloat(atmo.cloudSpeedZ)],
    ['ASHFOX_CLOUD_SPEED2_X', fmtFloat(atmo.cloudSpeedX * 1.45)],
    ['ASHFOX_CLOUD_SPEED2_Z', fmtFloat(atmo.cloudSpeedZ * 0.8)],
    ['ASHFOX_CLOUD_WARM_TOP_MIX', fmtFloat(atmo.cloudWarmTopMix)],
    ['ASHFOX_CLOUD_SHADE_MIX', fmtFloat(cloudShadeMix)],
    ['ASHFOX_CLOUD_HORIZON_FADE_MIN', fmtFloat(atmo.cloudHorizonFadeMin)],
    ['ASHFOX_CLOUD_HORIZON_FADE_MAX', fmtFloat(atmo.cloudHorizonFadeMax)],
    ['ASHFOX_CLOUD_DENSITY_OPACITY', fmtFloat(atmo.cloudDensityOpacity)],
    ['ASHFOX_SUN_DISC_INNER_COS', fmtFloat(atmo.sunDiscInnerCos)],
    ['ASHFOX_SUN_DISC_OUTER_COS', fmtFloat(atmo.sunDiscOuterCos)],
    ['ASHFOX_SUN_DISC_INTENSITY', fmtFloat(atmo.sunDiscIntensity)],
  ]);
}

function buildWaterTuningHeader(water: WaterTuningSpec, atmo: AtmoTuningSpec): string {
  return defineBlock([
    ['ASHFOX_BLOOM_SAFE_MAX_LUM', fmtFloat(water.bloomSafeMaxLum)],
    ['ASHFOX_FALL_VERT_MIN', fmtFloat(water.fallVertMin)],
    ['ASHFOX_FALL_VERT_MAX', fmtFloat(water.fallVertMax)],
    ['ASHFOX_FLOW_PHASE_RATE', fmtFloat(water.flowPhaseRate)],
    ['ASHFOX_TOKSVIG_DIST_M', fmtFloat(water.toksvigDistMeters)],
    ['ASHFOX_TOKSVIG_FAR_M', fmtFloat(water.toksvigDistMeters * 5.0)],
    ['ASHFOX_WATER_UV_METRES', fmtFloat(water.uvMetres)],
    ['ASHFOX_DEFAULT_CAUSTICS_STRENGTH', fmtFloat(water.defaultCausticsStrength)],
    ['ASHFOX_PLANAR_VALID_MIN_M', fmtFloat(water.planarValidMinM)],
    ['ASHFOX_PLANAR_VALID_MAX_M', fmtFloat(water.planarValidMaxM)],
    ['ASHFOX_PLANAR_REFL_DISTORT', fmtFloat(water.planarReflDistort)],
    ['ASHFOX_FRESNEL_F0', fmtFloat(water.fresnelF0)],
    ['ASHFOX_FRESNEL_MAX', fmtFloat(water.fresnelMax)],
    ['ASHFOX_WATER_MIN_ALPHA', fmtFloat(water.minSurfaceAlpha)],
    ['ASHFOX_WATER_ROUGHNESS', fmtFloat(water.roughness)],
    ['ASHFOX_TOKSVIG_ROUGHNESS_GAIN', fmtFloat(water.toksvigRoughnessGain)],
    ['ASHFOX_WATER_MARINE_EXTINCTION_RGB', fmtVec3(water.marineExtinctionPerMeter)],
    ['ASHFOX_CONTACT_FOAM_DEPTH_M', fmtFloat(water.contactFoamDepthM)],
    ['ASHFOX_RAPIDS_SLOPE_MIN', fmtFloat(water.rapidsSlopeMin)],
    ['ASHFOX_RAPIDS_SLOPE_MAX', fmtFloat(water.rapidsSlopeMax)],
    ['ASHFOX_RAPIDS_FLOW_MIN', fmtFloat(water.rapidsFlowMin)],
    ['ASHFOX_RAPIDS_FLOW_MAX', fmtFloat(water.rapidsFlowMax)],
    ['ASHFOX_RAPIDS_MACRO_FREQ', fmtFloat(water.rapidsMacroFreq)],
    ['ASHFOX_RAPIDS_THRESHOLD_MIN', fmtFloat(water.rapidsThresholdMin)],
    ['ASHFOX_RAPIDS_THRESHOLD_MAX', fmtFloat(water.rapidsThresholdMax)],
    ['ASHFOX_DEFAULT_FOAM_STRENGTH', fmtFloat(water.defaultFoamStrength)],
    ['ASHFOX_FOAM_RGB', fmtVec3(water.foamColor)],
    ['ASHFOX_CASCADE_CORE_ALPHA_MIN', fmtFloat(water.cascadeCoreAlphaMin)],
    ['ASHFOX_CASCADE_CORE_ALPHA_MAX', fmtFloat(water.cascadeCoreAlphaMax)],
    ['ASHFOX_SNELL_CRIT_MIN', fmtFloat(water.snellCritCos - 0.05)],
    ['ASHFOX_SNELL_CRIT_MAX', fmtFloat(water.snellCritCos + 0.05)],
    ['ASHFOX_SNELL_CRIT_COS', fmtFloat(water.snellCritCos)],
    ['ASHFOX_UW_TINT_RGB', fmtVec3(water.underwaterTint)],
    ['ASHFOX_UW_EXT_RGB', fmtVec3(water.underwaterExtinction)],
    ['ASHFOX_DEFAULT_GOD_RAY_STRENGTH', fmtFloat(water.defaultGodRayStrength)],
    ['ASHFOX_AERIAL_NEAR_M', fmtFloat(atmo.aerialNearMeters)],
    ['ASHFOX_AERIAL_MID_M', fmtFloat(atmo.aerialMidMeters)],
    ['ASHFOX_AERIAL_FAR_M', fmtFloat(atmo.aerialFarMeters)],
    ['ASHFOX_AERIAL_RAYLEIGH_GAIN', fmtFloat(atmo.aerialRayleighGain)],
    ['ASHFOX_AERIAL_MIE_GAIN', fmtFloat(atmo.aerialMieGain)],
  ]);
}

function buildGradeTuningHeader(water: WaterTuningSpec): string {
  return defineBlock([['ASHFOX_UW_TINT_RGB', fmtVec3(water.underwaterTint)]]);
}

function buildPomTuningHeader(water: WaterTuningSpec): string {
  return defineBlock([['ASHFOX_POM_MID_TIER_MAX_M', fmtFloat(water.pomMidTierMaxM)]]);
}

const AERIAL_SECTIONS = parseGlslSections(worldAerialGlsl);
const FLORA_SECTIONS = parseGlslSections(worldFloraGlsl);
const POM_SECTIONS = parseGlslSections(worldPomGlsl);

export const WORLD_AERIAL_VERT_PARS = AERIAL_SECTIONS.vert_pars!;
export const WORLD_AERIAL_VERT_BODY = AERIAL_SECTIONS.vert_body!;
export const WORLD_AERIAL_FRAG_PARS = AERIAL_SECTIONS.frag_pars!;
export const WORLD_AERIAL_LIGHTS_BODY = AERIAL_SECTIONS.lights_body!;
export const WORLD_AERIAL_FRAG_BODY = AERIAL_SECTIONS.frag_body!;

export const WORLD_FLORA_VERT_PARS = FLORA_SECTIONS.flora_vert_pars!;
export const WORLD_FLORA_VERT_BODY = FLORA_SECTIONS.flora_vert_body!;
export const WORLD_FLORA_FADE_VERT_PARS = FLORA_SECTIONS.flora_fade_vert_pars!;
export const WORLD_FLORA_FADE_VERT_BODY = FLORA_SECTIONS.flora_fade_vert_body!;
export const WORLD_FLORA_FADE_FRAG_PARS = FLORA_SECTIONS.flora_fade_frag_pars!;
export const WORLD_FLORA_FADE_FRAG_BODY = FLORA_SECTIONS.flora_fade_frag_body!;
export const WORLD_FOLIAGE_NORM_FRAG = FLORA_SECTIONS.foliage_norm_frag!;
export const WORLD_FOLIAGE_SSS_FRAG_PARS = FLORA_SECTIONS.foliage_sss_frag_pars!;
export const WORLD_FOLIAGE_SSS_FRAG_BODY = FLORA_SECTIONS.foliage_sss_frag_body!;

/** Splices the r185 terrain-array POM chunks into a `MeshStandardMaterial` program. */
export function patchThreeTerrainArrayShaderSource(
  vertexShader: string,
  fragmentShader: string,
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
): ThreeShaderSources {
  const fragPars = `${buildPomTuningHeader(waterTuning)}${POM_SECTIONS.arr_frag_pars!}`;
  return {
    vertexShader: vertexShader
      .replace('#include <common>', `#include <common>\n${POM_SECTIONS.arr_vert_pars!}`)
      .replace('#include <worldpos_vertex>', POM_SECTIONS.arr_vert_body!),
    fragmentShader: fragmentShader
      .replace('#include <common>', `#include <common>\n${fragPars}`)
      .replace('#include <logdepthbuf_fragment>', POM_SECTIONS.arr_frag_setup!)
      .replace('#include <map_fragment>', POM_SECTIONS.arr_map_frag!)
      .replace('#include <roughnessmap_fragment>', POM_SECTIONS.arr_rough_frag!)
      .replace('#include <metalnessmap_fragment>', POM_SECTIONS.arr_metal_frag!)
      .replace('#include <normal_fragment_begin>', POM_SECTIONS.arr_norm_begin_frag!)
      .replace('#include <normal_fragment_maps>', POM_SECTIONS.arr_norm_frag!)
      .replace('#include <aomap_fragment>', POM_SECTIONS.arr_ao_frag!)
      .replace('#include <emissivemap_fragment>', POM_SECTIONS.arr_emissive_frag!),
  };
}

/** r185 GLSL program wrappers around the shader-core generated blocks, plus their tuning headers. */
export const THREE_V185_SHADERS: ThreeShaderBridge = Object.freeze({
  crowdSkin: crowdSkinGlsl,
  worldGradeVert: worldGradeVertGlsl,
  worldGradeFrag: worldGradeFragGlsl,
  worldSkyVert: worldSkyVertGlsl,
  worldSkyFrag: worldSkyFragGlsl,
  worldWaterVert: worldWaterVertGlsl,
  worldWaterFrag: worldWaterFragGlsl,
  aerial: Object.freeze({
    vertPars: WORLD_AERIAL_VERT_PARS,
    vertBody: WORLD_AERIAL_VERT_BODY,
    fragPars: WORLD_AERIAL_FRAG_PARS,
    lightsBody: WORLD_AERIAL_LIGHTS_BODY,
    fragBody: WORLD_AERIAL_FRAG_BODY,
  }),
  flora: Object.freeze({
    vertPars: WORLD_FLORA_VERT_PARS,
    vertBody: WORLD_FLORA_VERT_BODY,
    fadeVertPars: WORLD_FLORA_FADE_VERT_PARS,
    fadeVertBody: WORLD_FLORA_FADE_VERT_BODY,
    fadeFragPars: WORLD_FLORA_FADE_FRAG_PARS,
    fadeFragBody: WORLD_FLORA_FADE_FRAG_BODY,
    foliageNormFrag: WORLD_FOLIAGE_NORM_FRAG,
    foliageSssFragPars: WORLD_FOLIAGE_SSS_FRAG_PARS,
    foliageSssFragBody: WORLD_FOLIAGE_SSS_FRAG_BODY,
  }),
  skyHeader: buildSkyTuningHeader,
  waterHeader: buildWaterTuningHeader,
  gradeHeader: buildGradeTuningHeader,
  patchTerrainArray: patchThreeTerrainArrayShaderSource,
});
