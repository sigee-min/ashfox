import {
  ASHFOX_REFL_DETAIL_LAYER,
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat,
} from '../../settings';
import { VFX_BURST_MATERIAL_PREFIX, VFX_ELEMENT_MATERIAL_PREFIX } from '../../vfx/blendRuntime';
import { VFX_RUNTIME_BLEND } from '../../../../../library/sdk/spec/vfx';
import {
  ENCOUNTER_SEED_MIX,
  ENCOUNTER_XORSHIFT,
  EQUIP_ALIGNMENT_ANCHORS,
  OFFHAND_IK_CHAINS,
  OFFHAND_IK_GRIP_ANCHOR,
} from '../../../../../library/sdk/spec/runtime';

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const f = formatShaderFloat;

const hlslDefineBlock = (pairs: readonly (readonly [string, string])[]): string =>
  pairs.map(([k, v]) => `            #define ${k} ${v}`).join('\n');

export const buildUnitySkyHlslDefines = (): string =>
  hlslDefineBlock([
    ['ASHFOX_RAYLEIGH_ZENITH_POWER', f(A.rayleighZenithPower)],
    ['ASHFOX_HORIZON_HAZE_FALLOFF', f(A.horizonHazeFalloff)],
    ['ASHFOX_HORIZON_HAZE_STRENGTH', f(A.horizonHazeStrength)],
    ['ASHFOX_MIE_ANISOTROPY', f(A.mieAnisotropy)],
    ['ASHFOX_MIE_GLOW_STRENGTH', f(A.mieGlowStrength)],
    ['ASHFOX_SUN_HALO_WIDE_POWER', f(A.sunHaloWidePower)],
    ['ASHFOX_SUN_HALO_WIDE_GAIN', f(A.sunHaloWideGain)],
    ['ASHFOX_SUN_HALO_CORE_POWER', f(A.sunHaloCorePower)],
    ['ASHFOX_SUN_HALO_CORE_GAIN', f(A.sunHaloCoreGain)],
    ['ASHFOX_CLOUD_LAYER1_SCALE', f(A.cloudLayer1Scale)],
    ['ASHFOX_CLOUD_LAYER2_SCALE', f(A.cloudLayer2Scale)],
    ['ASHFOX_CLOUD_SPEED_X', f(A.cloudSpeedX)],
    ['ASHFOX_CLOUD_SPEED_Z', f(A.cloudSpeedZ)],
    ['ASHFOX_CLOUD_SPEED2_X', f(A.cloudSpeedX * 1.45)],
    ['ASHFOX_CLOUD_SPEED2_Z', f(A.cloudSpeedZ * 0.8)],
    ['ASHFOX_CLOUD_WARM_TOP_MIX', f(A.cloudWarmTopMix)],
    ['ASHFOX_CLOUD_SHADE_MIX', f(A.cloudShadeMix)],
    ['ASHFOX_CLOUD_HORIZON_FADE_MIN', f(A.cloudHorizonFadeMin)],
    ['ASHFOX_CLOUD_HORIZON_FADE_MAX', f(A.cloudHorizonFadeMax)],
    ['ASHFOX_CLOUD_DENSITY_OPACITY', f(A.cloudDensityOpacity)],
    ['ASHFOX_SUN_DISC_INNER_COS', f(A.sunDiscInnerCos)],
    ['ASHFOX_SUN_DISC_OUTER_COS', f(A.sunDiscOuterCos)],
    ['ASHFOX_SUN_DISC_INTENSITY', f(A.sunDiscIntensity)],
  ]);

export const buildUnityWaterHlslDefines = (): string =>
  hlslDefineBlock([
    ['ASHFOX_FLOW_PHASE_RATE', f(T.flowPhaseRate)],
    ['ASHFOX_FLOW_ALONG_FREQ', f(T.flowAlongFreq)],
    ['ASHFOX_FLOW_ACROSS_FREQ', f(T.flowAcrossFreq)],
    ['ASHFOX_FLOW_STRIDE_M', f(T.flowStrideMeters)],
    ['ASHFOX_TOKSVIG_DIST_M', f(T.toksvigDistMeters)],
    ['ASHFOX_FALL_VERT_MIN', f(T.fallVertMin)],
    ['ASHFOX_FALL_VERT_MAX', f(T.fallVertMax)],
    ['ASHFOX_DEFAULT_CAUSTICS_STRENGTH', f(T.defaultCausticsStrength)],
    ['ASHFOX_DEFAULT_GOD_RAY_STRENGTH', f(T.defaultGodRayStrength)],
    ['ASHFOX_FRESNEL_F0', f(T.fresnelF0)],
    ['ASHFOX_FRESNEL_MAX', f(T.fresnelMax)],
    ['ASHFOX_WATER_MIN_ALPHA', f(T.minSurfaceAlpha)],
    ['ASHFOX_WATER_ROUGHNESS', f(T.roughness)],
    ['ASHFOX_WATER_EXTINCTION_RGB', T.extinctionPerMeter.map(f).join(', ')],
    ['ASHFOX_WATER_MARINE_EXTINCTION_RGB', T.marineExtinctionPerMeter.map(f).join(', ')],
    ['ASHFOX_WATER_SHALLOW_SCATTER_RGB', T.shallowScatter.map(f).join(', ')],
    ['ASHFOX_WATER_DEEP_SCATTER_RGB', T.deepScatter.map(f).join(', ')],
    ['ASHFOX_WATER_SSS_TINT_RGB', T.sssTint.map(f).join(', ')],
    ['ASHFOX_PLANAR_VALID_MIN_M', f(T.planarValidMinM)],
    ['ASHFOX_PLANAR_VALID_MAX_M', f(T.planarValidMaxM)],
    ['ASHFOX_PLANAR_REFL_DISTORT', f(T.planarReflDistort)],
    ['ASHFOX_DEFAULT_CLARITY', f(T.defaultClarity)],
    ['ASHFOX_TOKSVIG_ROUGHNESS_GAIN', f(T.toksvigRoughnessGain)],
    ['ASHFOX_STREAK_ALONG_FREQ', f(T.streakAlongFreq)],
    ['ASHFOX_STREAK_ACROSS_FREQ', f(T.streakAcrossFreq)],
    ['ASHFOX_STREAK_HIGHLIGHT_GAIN', f(T.streakHighlightGain)],
    ['ASHFOX_RAPIDS_SLOPE_MIN', f(T.rapidsSlopeMin)],
    ['ASHFOX_RAPIDS_SLOPE_MAX', f(T.rapidsSlopeMax)],
    ['ASHFOX_RAPIDS_FLOW_MIN', f(T.rapidsFlowMin)],
    ['ASHFOX_RAPIDS_FLOW_MAX', f(T.rapidsFlowMax)],
    ['ASHFOX_RAPIDS_MACRO_FREQ', f(T.rapidsMacroFreq)],
    ['ASHFOX_RAPIDS_DETAIL_FREQ', f(T.rapidsDetailFreq)],
    ['ASHFOX_RAPIDS_THRESHOLD_MIN', f(T.rapidsThresholdMin)],
    ['ASHFOX_RAPIDS_THRESHOLD_MAX', f(T.rapidsThresholdMax)],
    ['ASHFOX_CONTACT_FOAM_DEPTH_M', f(T.contactFoamDepthM)],
    ['ASHFOX_DEFAULT_FOAM_STRENGTH', f(T.defaultFoamStrength)],
    ['ASHFOX_FOAM_RGB', T.foamColor.map(f).join(', ')],
    ['ASHFOX_CASCADE_CORE_ALPHA_MIN', f(T.cascadeCoreAlphaMin)],
    ['ASHFOX_CASCADE_CORE_ALPHA_MAX', f(T.cascadeCoreAlphaMax)],
    ['ASHFOX_SNELL_CRIT_MIN', f(T.snellCritCos - 0.05)],
    ['ASHFOX_SNELL_CRIT_MAX', f(T.snellCritCos + 0.05)],
    ['ASHFOX_SNELL_CRIT_COS', f(T.snellCritCos)],
    ['ASHFOX_UW_TINT_RGB', T.underwaterTint.map(f).join(', ')],
    ['ASHFOX_UW_EXT_RGB', T.underwaterExtinction.map(f).join(', ')],
    ['ASHFOX_AERIAL_NEAR_M', f(A.aerialNearMeters)],
    ['ASHFOX_AERIAL_MID_M', f(A.aerialMidMeters)],
    ['ASHFOX_AERIAL_FAR_M', f(A.aerialFarMeters)],
    ['ASHFOX_AERIAL_RAYLEIGH_GAIN', f(A.aerialRayleighGain)],
    ['ASHFOX_AERIAL_MIE_GAIN', f(A.aerialMieGain)],
    ['ASHFOX_BLOOM_SAFE_MAX_LUM', f(T.bloomSafeMaxLum)],
  ]);

export const buildUnityPomHlslDefines = (): string =>
  hlslDefineBlock([['ASHFOX_POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)]]);

const buildVfxSwitchArms = (): string =>
  Object.entries(VFX_RUNTIME_BLEND)
    .map(
      ([mode, b]) =>
        `                case "${mode}": blend = (int)UnityEngine.Rendering.BlendMode.${b.unityDst}; return true;`,
    )
    .join('\n');

const cFloat = (v: number): string => `${v}f`;

const unityWaterConstLines = (): readonly string[] => [
  `        public const int AshfoxReflDetailLayer = ${ASHFOX_REFL_DETAIL_LAYER};`,
  `        public const float ReflMaxFarM = ${cFloat(T.reflMaxFarM)};`,
  `        public const int ReflMaxResPx = ${T.reflMaxResolutionPx};`,
  `        public const float ReflMicroPropRadiusM = ${cFloat(T.reflMicroPropRadiusM)};`,
  `        public const float PlanarClipBiasM = ${cFloat(T.planarClipBiasM)};`,
  `        public const float PomHeightScale = ${cFloat(T.pomHeightScale)};`,
  `        public const float PomFadeEndM = ${cFloat(T.pomFadeEndM)};`,
  `        public const float DefaultWaterAnimSpeed = ${cFloat(0.08 * DEFAULT_ASHFOX_SETTINGS.water.flowSpeed)};`,
  `        public static readonly Color UnderwaterTintColor = new Color(${T.underwaterTint.map(cFloat).join(', ')}, 1f);`,
];

const unityAtmoConstLines = (): readonly string[] => [
  `        public const float FallbackSunElevationDeg = ${cFloat(A.fallbackSunElevationDeg)};`,
  `        public const float FallbackSunAzimuthDeg = ${cFloat(A.fallbackSunAzimuthDeg)};`,
  `        public const string FallbackSkyColor = ${JSON.stringify(A.fallbackSkyColor)};`,
  `        public const string FallbackHorizonColor = ${JSON.stringify(A.fallbackHorizonColor)};`,
  `        public const string FallbackFogColor = ${JSON.stringify(A.fallbackFogColor)};`,
  `        public const float FallbackFogDensity = ${cFloat(A.fallbackFogDensity)};`,
  `        public const float SunNightIntensity = ${cFloat(A.sunNightIntensity)};`,
  `        public const float SunDayIntensity = ${cFloat(A.sunDayIntensity)};`,
  `        public const float HemiSkyMixWhite = ${cFloat(A.hemiSkyMixWhite)};`,
  `        public const string HemiGroundCoolHex = ${JSON.stringify(A.hemiGroundCoolHex)};`,
  `        public const float CloudCoverage = ${cFloat(A.cloudCoverage)};`,
  `        public const float CsmMaxFar = ${cFloat(A.csmMaxFar)};`,
  `        public const int ShadowCascades = ${A.csmCascades};`,
  `        public const float AerialNearM = ${cFloat(A.aerialNearMeters)};`,
  `        public const float AerialMidM = ${cFloat(A.aerialMidMeters)};`,
  `        public const float AerialFarM = ${cFloat(A.aerialFarMeters)};`,
  `        public const float BloomStrength = ${cFloat(A.bloomStrength)};`,
  `        public const float BloomRadius = ${cFloat(A.bloomRadius)};`,
  `        public const float BloomThreshold = ${cFloat(A.bloomThreshold)};`,
  `        public const float AcesExposureDelta = ${cFloat(A.acesExposure - 1.0)};`,
  `        public const float GradeVibranceDelta = ${cFloat(A.gradeVibrance * 42.0)};`,
  `        public const float GradeContrastDelta = ${cFloat((A.gradeContrast - 1.0) * 100.0)};`,
  `        public const float GradeVignette = ${cFloat(A.gradeVignette)};`,
];

/** `AshfoxSdkTuning` offhand IK grip anchor and chain tuples projected from the spec. */
const unityOffhandIkLines = (): readonly string[] => [
  `        public const string OffhandIkGrip = ${JSON.stringify(OFFHAND_IK_GRIP_ANCHOR)};`,
  `        public static readonly string[] EquipAlignmentAnchors = { ${EQUIP_ALIGNMENT_ANCHORS.map((id) => JSON.stringify(id)).join(', ')} };`,
  '        public static readonly (string WeaponSocket, string FreeSocket, string UpperBone, string LowerBone, string HandBone, Vector3 Pole)[] OffhandIkChains =',
  '        {',
  ...OFFHAND_IK_CHAINS.map(
    (c) =>
      `            (${[c.weaponSocket, c.freeSocket, c.upperBone, c.lowerBone, c.handBone].map((id) => JSON.stringify(id)).join(', ')}, new Vector3(${c.pole.map(cFloat).join(', ')})),`,
  ),
  '        };',
];

export const buildUnityRuntimeTuningBlock = (
  crowdShader: string,
  terrainArrayShader: string,
): string => {
  const [xa, xb, xc] = ENCOUNTER_XORSHIFT;
  return [
    '    internal static class AshfoxSdkTuning',
    '    {',
    ...unityWaterConstLines(),
    ...unityAtmoConstLines(),
    `        public const string VfxElementPrefix = ${JSON.stringify(VFX_ELEMENT_MATERIAL_PREFIX)};`,
    `        public const string VfxBurstPrefix = ${JSON.stringify(VFX_BURST_MATERIAL_PREFIX)};`,
    `        public const uint EncounterSeedMix = 0x${ENCOUNTER_SEED_MIX.toString(16).toUpperCase()}u;`,
    `        public const int EncounterXa = ${xa};`,
    `        public const int EncounterXb = ${xb};`,
    `        public const int EncounterXc = ${xc};`,
    ...unityOffhandIkLines(),
    '        public static bool TryResolveVfxDstBlend(string mode, out int blend)',
    '        {',
    '            switch (mode)',
    '            {',
    buildVfxSwitchArms(),
    '                default: blend = 0; return false;',
    '            }',
    '        }',
    '    }',
    '',
    '    internal static class AshfoxSdkShaders',
    '    {',
    `        public const string CrowdSkin = ${JSON.stringify(crowdShader)};`,
    `        public const string TerrainArray = ${JSON.stringify(terrainArrayShader)};`,
    '    }',
  ].join('\n');
};
