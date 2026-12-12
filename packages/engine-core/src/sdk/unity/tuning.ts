import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat,
} from '../../settings';
import { VFX_BURST_MATERIAL_PREFIX, VFX_ELEMENT_MATERIAL_PREFIX } from '../../vfx/blendRuntime';
import { VFX_RUNTIME_BLEND } from '../../../../../library/sdk/spec/vfx';
import { SCATTER_WET_PROBE_Y, WETNESS_TUNING } from '../../../../../library/sdk/spec/wetness';
import {
  ENCOUNTER_SEED_MIX,
  ENCOUNTER_XORSHIFT,
  EQUIP_ALIGNMENT_ANCHORS,
  OFFHAND_IK_CHAINS,
  OFFHAND_IK_GRIP_ANCHOR,
} from '../../../../../library/sdk/spec/runtime';

// #1177 owns migration of this renderer to SSR.
const STAGED_UNITY_PLANAR_DETAIL_LAYER = 1;
const STAGED_UNITY_PLANAR_VALID_MIN_M = 0.15;
const STAGED_UNITY_PLANAR_VALID_MAX_M = 0.55;
const STAGED_UNITY_PLANAR_DISTORT = 0.042;
const STAGED_UNITY_PLANAR_MAX_FAR_M = 220;
const STAGED_UNITY_PLANAR_MAX_RES_PX = 512;
const STAGED_UNITY_PLANAR_MICRO_PROP_RADIUS_M = 1.25;
const STAGED_UNITY_PLANAR_CLIP_BIAS_M = 0.03;

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;
const f = formatShaderFloat;

// #696: preserve emitted post settings until this SDK adopts the resolved look.
const STAGED_UNITY_POST_BLOOM_STRENGTH = 0.14;
const STAGED_UNITY_POST_BLOOM_RADIUS = 0.38;
const STAGED_UNITY_POST_BLOOM_THRESHOLD = 1.25;
const STAGED_UNITY_POST_VIBRANCE = 0.08;
const STAGED_UNITY_POST_CONTRAST = 1.08;
const STAGED_UNITY_POST_VIGNETTE = 0.18;

const hlslDefineBlock = (pairs: readonly (readonly [string, string])[]): string =>
  pairs.map(([k, v]) => `            #define ${k} ${v}`).join('\n');

export const buildUnitySkyHlslDefines = (): string => '';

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
    ['ASHFOX_PLANAR_VALID_MIN_M', f(STAGED_UNITY_PLANAR_VALID_MIN_M)],
    ['ASHFOX_PLANAR_VALID_MAX_M', f(STAGED_UNITY_PLANAR_VALID_MAX_M)],
    ['ASHFOX_PLANAR_REFL_DISTORT', f(STAGED_UNITY_PLANAR_DISTORT)],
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
    ['ASHFOX_WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)],
    ['ASHFOX_WET_RIPPLE_FREQ', f(W.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', f(W.rippleSpeed)],
  ]);

export const buildUnityWetnessHlslDefines = (): string =>
  hlslDefineBlock([
    ['ASHFOX_WET_POROSITY_DARKEN', f(W.porosityDarkening)],
    ['ASHFOX_WET_ROUGHNESS_DROP', f(W.roughnessDrop)],
    ['ASHFOX_WET_MIN_ROUGHNESS', f(W.minWetRoughness)],
    ['ASHFOX_WET_NORMAL_FLATTEN', f(W.normalFlatten)],
    ['ASHFOX_WET_RIPPLE_FREQ', f(W.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', f(W.rippleSpeed)],
    ['ASHFOX_WET_VERTICAL_SHEEN', f(W.verticalSheenGain)],
    ['ASHFOX_WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)],
  ]);

export const buildUnityPomHlslDefines = (): string =>
  `${hlslDefineBlock([['ASHFOX_POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)]])}\n${buildUnityWetnessHlslDefines()}`;

const buildVfxSwitchArms = (): string =>
  Object.entries(VFX_RUNTIME_BLEND)
    .map(
      ([mode, b]) =>
        `                case "${mode}": blend = (int)UnityEngine.Rendering.BlendMode.${b.unityDst}; return true;`,
    )
    .join('\n');

const cFloat = (v: number): string => `${v}f`;

const unityWaterConstLines = (): readonly string[] => [
  `        public const int AshfoxReflDetailLayer = ${STAGED_UNITY_PLANAR_DETAIL_LAYER};`,
  `        public const float ReflMaxFarM = ${cFloat(STAGED_UNITY_PLANAR_MAX_FAR_M)};`,
  `        public const int ReflMaxResPx = ${STAGED_UNITY_PLANAR_MAX_RES_PX};`,
  `        public const float ReflMicroPropRadiusM = ${cFloat(STAGED_UNITY_PLANAR_MICRO_PROP_RADIUS_M)};`,
  `        public const float PlanarClipBiasM = ${cFloat(STAGED_UNITY_PLANAR_CLIP_BIAS_M)};`,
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
  `        public const float SunNightIntensity = 0.48f;`,
  `        public const float SunDayIntensity = 2.85f;`,
  `        public const float HemiSkyMixWhite = ${cFloat(A.hemiSkyMixWhite)};`,
  `        public const string HemiGroundCoolHex = ${JSON.stringify(A.hemiGroundCoolHex)};`,
  `        public const float CloudCoverage = 0.32f;`,
  `        public const float CsmMaxFar = 145f;`,
  `        public const int ShadowCascades = 2;`,
  `        public const float AerialNearM = ${cFloat(A.aerialNearMeters)};`,
  `        public const float AerialMidM = ${cFloat(A.aerialMidMeters)};`,
  `        public const float AerialFarM = ${cFloat(A.aerialFarMeters)};`,
  `        public const float BloomStrength = ${cFloat(STAGED_UNITY_POST_BLOOM_STRENGTH)};`,
  `        public const float BloomRadius = ${cFloat(STAGED_UNITY_POST_BLOOM_RADIUS)};`,
  `        public const float BloomThreshold = ${cFloat(STAGED_UNITY_POST_BLOOM_THRESHOLD)};`,
  `        public const float GradeVibranceDelta = ${cFloat(STAGED_UNITY_POST_VIBRANCE * 42.0)};`,
  `        public const float GradeContrastDelta = ${cFloat((STAGED_UNITY_POST_CONTRAST - 1.0) * 100.0)};`,
  `        public const float GradeVignette = ${cFloat(STAGED_UNITY_POST_VIGNETTE)};`,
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

const unityWetnessConstLines = (): readonly string[] => [
  `        public const float ScatterWetProbeY = ${cFloat(SCATTER_WET_PROBE_Y)};`,
  `        public const float WetSaturationRain = ${cFloat(W.wetSaturationRain)};`,
  `        public const float WetPuddleThreshold = ${cFloat(W.puddleThreshold)};`,
  `        public const float WetPuddleMaxCoverage = ${cFloat(W.puddleMaxCoverage)};`,
  `        public const float WetRainRampSec = ${cFloat(W.rainRampSec)};`,
  `        public const float WetWettingSec = ${cFloat(W.wettingSec)};`,
  `        public const float WetDryingSec = ${cFloat(W.dryingSec)};`,
  `        public const float WetPuddleFillSec = ${cFloat(W.puddleFillSec)};`,
  `        public const float WetPuddleDrainSec = ${cFloat(W.puddleDrainSec)};`,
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
    ...unityWetnessConstLines(),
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
