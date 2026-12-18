import { WORLD_AMBIENCE_TUNING } from '../../../library/sdk/spec/ambience';
import { AMBIENCE_RAIN_REGION } from '../../../library/sdk/spec/ambienceWire';
import { WEATHER_TUNING, WORLD_AMBIENT_TUNING } from '../../../library/sdk/spec/ambient';
import { WORLD_POINT_LIGHT, worldLightFixtures } from '../../../library/sdk/spec/lightFixtures';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import {
  POINT_SHADOW_FACE_COUNT,
  POINT_SHADOW_FADE_FRAMES,
  POINT_SHADOW_MAP_SIZE,
  POINT_SHADOW_MAX_AGE,
  POINT_SHADOW_NEAR_M,
} from '../../../library/sdk/spec/pointShadows';
import {
  ENCOUNTER_SEED_MIX,
  ENCOUNTER_XORSHIFT,
  EQUIP_ALIGNMENT_ANCHORS,
  OFFHAND_IK_CHAINS,
  OFFHAND_IK_GRIP_ANCHOR,
} from '../../../library/sdk/spec/runtime';
import { WORLD_TIME_STAGES } from '../../../library/sdk/spec/timeStages';
import { computeStageEmissiveGain } from '../../../library/sdk/three/core/worldAtmoMath';
import { VFX_RUNTIME_BLEND } from '../../../library/sdk/spec/vfx';
import { SCATTER_WET_PROBE_Y, WETNESS_TUNING } from '../../../library/sdk/spec/wetness';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat as f,
} from '../settings';
import { VFX_BURST_MATERIAL_PREFIX, VFX_ELEMENT_MATERIAL_PREFIX } from '../vfx/blendRuntime';
import {
  godotSurfaceConstants,
  godotTerrainBindings,
  shaderDefines,
  wetnessBindings,
} from './shaderDefines';

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;
const cFloat = (v: number): string => `${v}f`;

export const MAX_SHADOW_LIGHTS = Math.max(
  ...Object.values(LOOK_QUALITY_TIERS).map((tier) => tier.shadowedPointLights),
);

const DEFAULT_WATER_FLOW_UPDATE_SPEED = 0.08 * DEFAULT_ASHFOX_SETTINGS.water.flowSpeed;
const ENCOUNTER_HEX = ENCOUNTER_SEED_MIX.toString(16).toUpperCase();
const [ENCOUNTER_XA, ENCOUNTER_XB, ENCOUNTER_XC] = ENCOUNTER_XORSHIFT;

const ENCOUNTER_INT_FIELDS: readonly (readonly [
  unityName: string,
  godotName: string,
  value: number,
])[] = [
  ['EncounterXa', 'ASHFOX_ENCOUNTER_XA', ENCOUNTER_XA],
  ['EncounterXb', 'ASHFOX_ENCOUNTER_XB', ENCOUNTER_XB],
  ['EncounterXc', 'ASHFOX_ENCOUNTER_XC', ENCOUNTER_XC],
];

const VFX_PREFIX_FIELDS: readonly (readonly [
  unityName: string,
  godotName: string,
  value: string,
])[] = [
  ['VfxElementPrefix', 'ASHFOX_VFX_ELEMENT_PREFIX', VFX_ELEMENT_MATERIAL_PREFIX],
  ['VfxBurstPrefix', 'ASHFOX_VFX_BURST_PREFIX', VFX_BURST_MATERIAL_PREFIX],
];

const POINT_SHADOW_INT_FIELDS: readonly (readonly [
  unityName: string,
  godotName: string,
  value: number,
])[] = [
  ['MaxCubes', 'MAX_SHADOW_LIGHTS', MAX_SHADOW_LIGHTS],
  ['FaceSize', 'FACE_SIZE', POINT_SHADOW_MAP_SIZE],
  ['Faces', 'FACE_COUNT', POINT_SHADOW_FACE_COUNT],
  ['MaxAge', 'FACE_AGE', POINT_SHADOW_MAX_AGE],
  ['FadeFrames', 'FADE_FRAMES', POINT_SHADOW_FADE_FRAMES],
];

const WETNESS_RUNTIME_FIELDS: readonly (readonly [
  unityName: string,
  godotName: string,
  value: number,
])[] = [
  ['ScatterWetProbeY', 'ASHFOX_SCATTER_WET_PROBE_Y', SCATTER_WET_PROBE_Y],
  ['WetSaturationRain', 'ASHFOX_WET_SATURATION_RAIN', W.wetSaturationRain],
  ['WetPuddleThreshold', 'ASHFOX_WET_PUDDLE_THRESHOLD', W.puddleThreshold],
  ['WetPuddleMaxCoverage', 'ASHFOX_WET_PUDDLE_MAX_COVERAGE', W.puddleMaxCoverage],
  ['WetRainRampSec', 'ASHFOX_WET_RAIN_RAMP_SEC', W.rainRampSec],
  ['WetWettingSec', 'ASHFOX_WET_WETTING_SEC', W.wettingSec],
  ['WetDryingSec', 'ASHFOX_WET_DRYING_SEC', W.dryingSec],
  ['WetPuddleFillSec', 'ASHFOX_WET_PUDDLE_FILL_SEC', W.puddleFillSec],
  ['WetPuddleDrainSec', 'ASHFOX_WET_PUDDLE_DRAIN_SEC', W.puddleDrainSec],
];

// --- Godot tuning projections ---

export const buildFaceSamples = (): string =>
  Array.from(
    { length: MAX_SHADOW_LIGHTS * POINT_SHADOW_FACE_COUNT },
    (_, i) => `if (index == ${i}) encoded = textureLod(point_faces[${i}], uv, 0.0).rgb;`,
  ).join('\n');

export const buildGodotTerrainArrDefines = (): string =>
  shaderDefines('godot', [
    ...godotTerrainBindings,
    ['POM_FADE_START_M', f(T.pomFadeStartM)],
    ['POM_FADE_END_M', f(T.pomFadeEndM)],
    ['POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)],
    ...wetnessBindings,
  ]);

export const buildGodotRuntimeTuningConsts = (): string => {
  const blendEntries = Object.entries(VFX_RUNTIME_BLEND)
    .map(([mode, b]) => `"${mode}": BaseMaterial3D.${b.godot}`)
    .join(', ');
  const jsonConsts: Readonly<Record<string, unknown>> = {
    AMBIENCE_RAIN_REGION,
    WORLD_AMBIENCE_TUNING,
    LOOK_QUALITY_TIERS,
    WORLD_POINT_LIGHT,
    FIXTURE_WEIGHTS: Object.fromEntries(worldLightFixtures.entries()),
    WORLD_ATMO_TUNING: A,
    WEATHER_TUNING,
  };
  return [
    `const VFX_BLEND_MODES := { ${blendEntries} }`,
    ...VFX_PREFIX_FIELDS.map(([, gdName, value]) => `const ${gdName} := ${JSON.stringify(value)}`),
    ...godotSurfaceConstants,
    `const ASHFOX_WATER_DEFAULT_FLOW_UPDATE_SPEED := ${DEFAULT_WATER_FLOW_UPDATE_SPEED}`,
    ...Object.entries(jsonConsts).map(([key, value]) => `const ${key} := ${JSON.stringify(value)}`),
    ...POINT_SHADOW_INT_FIELDS.map(([, gdName, value]) => `const ${gdName} := ${value}`),
    `const FACE_NEAR := ${f(POINT_SHADOW_NEAR_M)}`,
    `const ASHFOX_ENCOUNTER_SEED_MIX: int = 0x${ENCOUNTER_HEX}`,
    ...ENCOUNTER_INT_FIELDS.map(([, gdName, value]) => `const ${gdName}: int = ${value}`),
    ...WETNESS_RUNTIME_FIELDS.map(([, gdName, value]) => `const ${gdName}: float = ${f(value)}`),
  ].join('\n');
};

export const buildGodotOffhandIkConsts = (): string =>
  [
    `const OFFHAND_IK_GRIP := ${JSON.stringify(OFFHAND_IK_GRIP_ANCHOR)}`,
    `const OFFHAND_IK_CHAINS := ${JSON.stringify(OFFHAND_IK_CHAINS)}`,
    `const EQUIP_ALIGNMENT_ANCHORS := ${JSON.stringify(EQUIP_ALIGNMENT_ANCHORS)}`,
  ].join('\n');

// --- Unity tuning projections ---

const csFields = (values: readonly object[]): string =>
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
  const ids = Object.keys(LOOK_QUALITY_TIERS);
  return [
    ...Object.entries({ WORLD_AMBIENT_TUNING, WEATHER_TUNING }).flatMap(([key, value]) => [
      `        [Serializable] internal sealed class ${key}Spec { ${csFields([value])} }`,
      `        internal static readonly ${key}Spec ${key} = JsonUtility.FromJson<${key}Spec>(${JSON.stringify(JSON.stringify(value))});`,
    ]),
    `        [Serializable] internal sealed class Tier { ${csFields(Object.values(LOOK_QUALITY_TIERS))} }`,
    `        [Serializable] private sealed class Tiers { ${ids.map((id) => `public Tier ${id};`).join(' ')} }`,
    `        [Serializable] internal sealed class Atmosphere { ${csFields([A])} }`,
    `        private static readonly Tiers LOOK_QUALITY_TIERS = JsonUtility.FromJson<Tiers>(${JSON.stringify(JSON.stringify(LOOK_QUALITY_TIERS))});`,
    `        internal static readonly Atmosphere WORLD_ATMO_TUNING = JsonUtility.FromJson<Atmosphere>(${JSON.stringify(JSON.stringify(A))});`,
    '        internal static Tier Quality(string id) { switch(id) {',
    ...ids.map((id) => `            case "${id}": return LOOK_QUALITY_TIERS.${id};`),
    '            default: throw new ArgumentOutOfRangeException(nameof(id)); } }',
    '        internal static float EmissiveGain(string stage) { switch(stage) {',
    ...WORLD_TIME_STAGES.map(
      (id) => `            case "${id}": return ${cFloat(computeStageEmissiveGain(id))};`,
    ),
    '            default: throw new ArgumentOutOfRangeException(nameof(stage)); } }',
    `        public const int ${POINT_SHADOW_INT_FIELDS.map(([csName, , value]) => `${csName} = ${value}`).join(', ')};`,
    `        public const float ShadowNear = ${cFloat(POINT_SHADOW_NEAR_M)}, PomFadeStartM = ${cFloat(T.pomFadeStartM)};`,
  ];
};

export const buildUnityRuntimeTuningBlock = (
  crowdShader: string,
  terrainArrayShader: string,
): string =>
  [
    '    internal static class AshfoxSdkTuning',
    '    {',
    `        public const float PomHeightScale = ${cFloat(T.pomHeightScale)};`,
    `        public const float PomFadeEndM = ${cFloat(T.pomFadeEndM)};`,
    `        public const float DefaultWaterAnimSpeed = ${cFloat(DEFAULT_WATER_FLOW_UPDATE_SPEED)};`,
    `        public static readonly Color UnderwaterTintColor = new Color(${T.underwaterTint.map(cFloat).join(', ')}, 1f);`,
    ...unityAtmoConstLines(),
    ...WETNESS_RUNTIME_FIELDS.map(
      ([csName, , value]) => `        public const float ${csName} = ${cFloat(value)};`,
    ),
    ...VFX_PREFIX_FIELDS.map(
      ([csName, , value]) => `        public const string ${csName} = ${JSON.stringify(value)};`,
    ),
    `        public const uint EncounterSeedMix = 0x${ENCOUNTER_HEX}u;`,
    ...ENCOUNTER_INT_FIELDS.map(
      ([csName, , value]) => `        public const int ${csName} = ${value};`,
    ),
    `        public const string OffhandIkGrip = ${JSON.stringify(OFFHAND_IK_GRIP_ANCHOR)};`,
    `        public static readonly string[] EquipAlignmentAnchors = { ${EQUIP_ALIGNMENT_ANCHORS.map((id) => JSON.stringify(id)).join(', ')} };`,
    '        public static readonly (string WeaponSocket, string FreeSocket, string UpperBone, string LowerBone, string HandBone, Vector3 Pole)[] OffhandIkChains =',
    '        {',
    ...OFFHAND_IK_CHAINS.map(
      (c) =>
        `            (${[c.weaponSocket, c.freeSocket, c.upperBone, c.lowerBone, c.handBone].map((id) => JSON.stringify(id)).join(', ')}, new Vector3(${c.pole.map(cFloat).join(', ')})),`,
    ),
    '        };',
    '        public static bool TryResolveVfxDstBlend(string mode, out int blend)',
    '        {',
    '            switch (mode)',
    '            {',
    ...Object.entries(VFX_RUNTIME_BLEND).map(
      ([mode, b]) =>
        `                case "${mode}": blend = (int)UnityEngine.Rendering.BlendMode.${b.unityDst}; return true;`,
    ),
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
