import { NATIVE_AERIAL_FAR_M, shaderDefines, wetnessBindings } from '../shaderDefines';
import {
  VOLUMETRIC,
  WEATHER_TUNING,
  WORLD_AMBIENT_TUNING,
} from '../../../../library/sdk/spec/ambient';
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

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;
const f = formatShaderFloat;

export const buildUnityPomHlslDefines = (): string =>
  shaderDefines('unity', [
    ['POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)],
    [
      'MAX_CUBES',
      String(
        Math.max(...Object.values(LOOK_QUALITY_TIERS).map((tier) => tier.shadowedPointLights)),
      ),
    ],
    ['FACE_SIZE', f(POINT_SHADOW_MAP_SIZE)],
    ['TINT_BITS', String(WORLD_FACE_EDGE.tintBits)],
    ['TINT_MAX', String(WORLD_LIGHT_BAKE.tintLevels - 1)],
    ['TINT_STEP', f(WORLD_LIGHT_BAKE.tintStep)],
    ['BLOCK_RANGE', f(WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions)],
    ...wetnessBindings,
  ]);

const buildVfxSwitchArms = (): string =>
  Object.entries(VFX_RUNTIME_BLEND)
    .map(
      ([mode, b]) =>
        `                case "${mode}": blend = (int)UnityEngine.Rendering.BlendMode.${b.unityDst}; return true;`,
    )
    .join('\n');

const cFloat = (v: number): string => `${v}f`;

const unityWaterConstLines = (): readonly string[] => [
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
    ...Object.entries({ WORLD_AMBIENT_TUNING, VOLUMETRIC, WEATHER_TUNING }).flatMap(
      ([key, value]) => [
        `        [Serializable] internal sealed class ${key}Spec { ${fields([value])} }`,
        `        internal static readonly ${key}Spec ${key} = JsonUtility.FromJson<${key}Spec>(${JSON.stringify(JSON.stringify(value))});`,
      ],
    ),
    `        [Serializable] internal sealed class Tier { ${fields(Object.values(tiers))} }`,
    `        [Serializable] private sealed class Tiers { ${ids.map((id) => `public Tier ${id};`).join(' ')} }`,
    `        [Serializable] internal sealed class Atmosphere { ${fields([A])} }`,
    `        private static readonly Tiers LOOK_QUALITY_TIERS = JsonUtility.FromJson<Tiers>(${JSON.stringify(JSON.stringify(tiers))});`,
    `        internal const float AerialFarMeters = ${NATIVE_AERIAL_FAR_M}f;`,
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
