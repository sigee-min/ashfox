import { VOLUMETRIC, WORLD_AMBIENT_TUNING } from '../../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS, urpQuality } from '../../../../library/sdk/spec/look';
import { WORLD_FACE_EDGE, WORLD_LIGHT_BAKE } from '../../../../library/sdk/spec/worldManifest';
import {
  computeCsmSplits,
  computeStageEmissiveGain,
} from '../../../../library/sdk/three/core/worldAtmoMath';
import { WORLD_TIME_STAGES } from '../../../../library/sdk/spec/timeStages';
import {
  POINT_SHADOW_NEAR_M,
  POINT_SHADOW_FACE_COUNT,
  POINT_SHADOW_FADE_FRAMES,
  POINT_SHADOW_MAX_AGE,
  POINT_SHADOW_MAP_SIZE,
} from '../../../../library/sdk/spec/pointShadows';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat,
} from '../../settings';
import { VFX_BURST_MATERIAL_PREFIX, VFX_ELEMENT_MATERIAL_PREFIX } from '../../vfx/blendRuntime';
import { VFX_RUNTIME_BLEND } from '../../../../../packages/library/sdk/spec/vfx';
import {
  SCATTER_WET_PROBE_Y,
  WETNESS_TUNING,
} from '../../../../../packages/library/sdk/spec/wetness';
import {
  ENCOUNTER_SEED_MIX,
  ENCOUNTER_XORSHIFT,
  EQUIP_ALIGNMENT_ANCHORS,
  OFFHAND_IK_CHAINS,
  OFFHAND_IK_GRIP_ANCHOR,
} from '../../../../../packages/library/sdk/spec/runtime';
import { STAGED_PLANAR } from '../planar';

const STAGED_UNITY_PLANAR_CLIP_BIAS_M = 0.03;

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;
const f = formatShaderFloat;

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
    ['ASHFOX_PLANAR_VALID_MIN_M', f(STAGED_PLANAR.validMinM)],
    ['ASHFOX_PLANAR_VALID_MAX_M', f(STAGED_PLANAR.validMaxM)],
    ['ASHFOX_PLANAR_REFL_DISTORT', f(STAGED_PLANAR.distort)],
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
  `${hlslDefineBlock([
    ['ASHFOX_POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)],
    [
      'ASHFOX_MAX_CUBES',
      String(
        Math.max(...Object.values(LOOK_QUALITY_TIERS).map((tier) => tier.shadowedPointLights)),
      ),
    ],
    ['ASHFOX_FACE_SIZE', f(POINT_SHADOW_MAP_SIZE)],
    ['ASHFOX_TINT_BITS', String(WORLD_FACE_EDGE.tintBits)],
    ['ASHFOX_TINT_MAX', String(WORLD_LIGHT_BAKE.tintLevels - 1)],
    ['ASHFOX_TINT_STEP', f(WORLD_LIGHT_BAKE.tintStep)],
    [
      'ASHFOX_BLOCK_RANGE',
      f(WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions),
    ],
  ])}\n${buildUnityWetnessHlslDefines()}`;

const buildVfxSwitchArms = (): string =>
  Object.entries(VFX_RUNTIME_BLEND)
    .map(
      ([mode, b]) =>
        `                case "${mode}": blend = (int)UnityEngine.Rendering.BlendMode.${b.unityDst}; return true;`,
    )
    .join('\n');

const cFloat = (v: number): string => `${v}f`;

const unityWaterConstLines = (): readonly string[] => [
  `        public const int AshfoxReflDetailLayer = ${STAGED_PLANAR.detailLayer};`,
  `        public const float ReflMaxFarM = ${cFloat(STAGED_PLANAR.maxFarM)};`,
  `        public const int ReflMaxResPx = ${STAGED_PLANAR.maxResPx};`,
  `        public const float ReflMicroPropRadiusM = ${cFloat(STAGED_PLANAR.microPropRadiusM)};`,
  `        public const float PlanarClipBiasM = ${cFloat(STAGED_UNITY_PLANAR_CLIP_BIAS_M)};`,
  `        public const float PomHeightScale = ${cFloat(T.pomHeightScale)};`,
  `        public const float PomFadeEndM = ${cFloat(T.pomFadeEndM)};`,
  `        public const float DefaultWaterAnimSpeed = ${cFloat(0.08 * DEFAULT_ASHFOX_SETTINGS.water.flowSpeed)};`,
  `        public static readonly Color UnderwaterTintColor = new Color(${T.underwaterTint.map(cFloat).join(', ')}, 1f);`,
];

const fields = (values: readonly object[]): string =>
  Object.keys(values[0]!)
    .map((key) => {
      const column = values.map((row) => Object.getOwnPropertyDescriptor(row, key)?.value);
      const value = column[0];
      const type = Array.isArray(value)
        ? 'float[]'
        : typeof value === 'string'
          ? 'string'
          : typeof value === 'boolean'
            ? 'bool'
            : column.every(Number.isInteger)
              ? 'int'
              : 'float';
      return `public ${type} ${key};`;
    })
    .join(' ');

const unityAtmoConstLines = (): readonly string[] => {
  const tiers = Object.fromEntries(
    Object.entries(LOOK_QUALITY_TIERS).map(([id, tier]) => {
      const splits: number[] = [];
      computeCsmSplits(tier.csmCascades, 0, tier.csmMaxFar, splits);
      return [id, urpQuality(tier, splits)] as const;
    }),
  );
  const ids = Object.keys(tiers);
  return [
    ...Object.entries({ WORLD_AMBIENT_TUNING, VOLUMETRIC }).flatMap(([key, value]) => [
      `        [Serializable] internal sealed class ${key}Spec { ${fields([value])} }`,
      `        internal static readonly ${key}Spec ${key} = JsonUtility.FromJson<${key}Spec>(${JSON.stringify(JSON.stringify(value))});`,
    ]),
    `        [Serializable] internal sealed class Tier { ${fields(Object.values(tiers))} }`,
    `        [Serializable] private sealed class Tiers { ${ids.map((id) => `public Tier ${id};`).join(' ')} }`,
    `        [Serializable] internal sealed class Atmosphere { ${fields([A])} }`,
    `        private static readonly Tiers LOOK_QUALITY_TIERS = JsonUtility.FromJson<Tiers>(${JSON.stringify(JSON.stringify(tiers))});`,
    `        internal static readonly Atmosphere WORLD_ATMO_TUNING = JsonUtility.FromJson<Atmosphere>(${JSON.stringify(JSON.stringify(A))});`,
    '        internal static Tier Quality(string id) { switch(id) {',
    ...ids.map((id) => `            case "${id}": return LOOK_QUALITY_TIERS.${id};`),
    '            default: throw new ArgumentOutOfRangeException(nameof(id)); } }',
    '        internal static float EmissiveGain(string stage) { switch(stage) {',
    ...WORLD_TIME_STAGES.map(
      (id) => `            case "${id}": return ${cFloat(computeStageEmissiveGain(id))};`,
    ),
    '            default: throw new ArgumentOutOfRangeException(nameof(stage)); } }',
    `        internal const int MaxDofTaps = ${Math.max(...Object.values(tiers).map((t) => t.dofTaps))};`,
    `        public const int MaxHalos = ${Math.max(...Object.values(tiers).map((t) => t.haloLightsMax))};\n        public const int MaxCubes = ${Math.max(...Object.values(tiers).map((tier) => tier.shadowedPointLights))}, Faces = ${POINT_SHADOW_FACE_COUNT}, FadeFrames = ${POINT_SHADOW_FADE_FRAMES}, MaxAge = ${POINT_SHADOW_MAX_AGE}, FaceSize = ${POINT_SHADOW_MAP_SIZE};`,
    `        public const float ShadowNear = ${cFloat(POINT_SHADOW_NEAR_M)}, PomFadeStartM = ${cFloat(T.pomFadeStartM)};`,
  ];
};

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
