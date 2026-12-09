import {
  SDK_DEFAULT_ATMO_TUNING,
  type AshfoxAtmoTuningInput,
  type AshfoxAtmoTuningSpec,
  type AshfoxWaterTuningSpec,
} from './tuning';

/**
 * Normalizes caller tuning to the full spec. Legacy objects without
 * `cloudShadeMix` take the canonical default; explicit values are preserved.
 */
export function normalizeAshfoxAtmoTuning(
  input: AshfoxAtmoTuningInput = SDK_DEFAULT_ATMO_TUNING,
): AshfoxAtmoTuningSpec {
  if (typeof input.cloudShadeMix === 'number') return input as AshfoxAtmoTuningSpec;
  return { ...input, cloudShadeMix: SDK_DEFAULT_ATMO_TUNING.cloudShadeMix };
}

function fmtFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function fmtVec3(rgb: readonly [number, number, number]): string {
  return rgb.map(fmtFloat).join(', ');
}

function defineBlock(entries: readonly (readonly [string, string])[]): string {
  return entries.map(([name, val]) => `#define ${name} ${val}`).join('\n') + '\n';
}

export function buildSkyTuningHeader(input: AshfoxAtmoTuningInput): string {
  const atmo = normalizeAshfoxAtmoTuning(input);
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
    ['ASHFOX_CLOUD_SHADE_MIX', fmtFloat(atmo.cloudShadeMix)],
    ['ASHFOX_CLOUD_HORIZON_FADE_MIN', fmtFloat(atmo.cloudHorizonFadeMin)],
    ['ASHFOX_CLOUD_HORIZON_FADE_MAX', fmtFloat(atmo.cloudHorizonFadeMax)],
    ['ASHFOX_CLOUD_DENSITY_OPACITY', fmtFloat(atmo.cloudDensityOpacity)],
    ['ASHFOX_SUN_DISC_INNER_COS', fmtFloat(atmo.sunDiscInnerCos)],
    ['ASHFOX_SUN_DISC_OUTER_COS', fmtFloat(atmo.sunDiscOuterCos)],
    ['ASHFOX_SUN_DISC_INTENSITY', fmtFloat(atmo.sunDiscIntensity)],
  ]);
}

export function buildWaterTuningHeader(
  water: AshfoxWaterTuningSpec,
  atmo: AshfoxAtmoTuningSpec,
): string {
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

export function buildGradeTuningHeader(water: AshfoxWaterTuningSpec): string {
  return defineBlock([['ASHFOX_UW_TINT_RGB', fmtVec3(water.underwaterTint)]]);
}

export function buildPomTuningHeader(water: AshfoxWaterTuningSpec): string {
  return defineBlock([['ASHFOX_POM_MID_TIER_MAX_M', fmtFloat(water.pomMidTierMaxM)]]);
}
