import { WORLD_POINT_LIGHT, worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import { AMBIENCE_RAIN_REGION } from '../../../../library/sdk/spec/ambienceWire';
import { WORLD_AMBIENCE_TUNING } from '../../../../library/sdk/spec/ambience';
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
import { LOOK_QUALITY_TIERS } from '../../../../../packages/library/sdk/spec/look';
import {
  POINT_SHADOW_MAP_SIZE,
  POINT_SHADOW_FACE_COUNT,
  POINT_SHADOW_NEAR_M,
  POINT_SHADOW_MAX_AGE,
  POINT_SHADOW_FADE_FRAMES,
} from '../../../../../packages/library/sdk/spec/pointShadows';
import {
  WORLD_LIGHT_BAKE,
  WORLD_FACE_EDGE,
} from '../../../../../packages/library/sdk/spec/worldManifest';

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const W = WETNESS_TUNING;
const f = formatShaderFloat;

const gdDefineBlock = (pairs: readonly (readonly [string, string])[]): string =>
  pairs.map(([k, v]) => `#define ${k} ${v}`).join('\n');

type DefinePair = readonly [string, string];

const subterraneanLimits: readonly DefinePair[] = [
  ['ASHFOX_SUB_MAX_OPENINGS', '32'],
  ['ASHFOX_SUB_MAX_ZONES', '16'],
];

const waterSurfaceDefaults: readonly DefinePair[] = [
  ['ASHFOX_WATER_FLOW_SPEED', DEFAULT_ASHFOX_SETTINGS.water.flowSpeed.toFixed(2)],
  ['ASHFOX_WATER_WAVE_HEIGHT', DEFAULT_ASHFOX_SETTINGS.water.waveHeight.toFixed(2)],
  ['ASHFOX_WATER_CHOPPINESS', f(0.35)],
  ['ASHFOX_WATER_TOKSVIG_DIST_M', f(T.toksvigDistMeters)],
  ['ASHFOX_WATER_ROUGHNESS', f(T.roughness)],
];

/** #361 spec water optics (Beer-Lambert, scatter, Fresnel, alpha floor, GGX roughness). */
const godotWaterOpticsDefines = (): readonly DefinePair[] => [
  ['ASHFOX_WATER_FRESNEL_MAX', f(T.fresnelMax)],
  ['ASHFOX_WATER_MIN_ALPHA', f(T.minSurfaceAlpha)],
  ['ASHFOX_WATER_EXTINCTION', T.extinctionPerMeter.map(f).join(', ')],
  ['ASHFOX_WATER_MARINE_EXTINCTION', T.marineExtinctionPerMeter.map(f).join(', ')],
  ['ASHFOX_WATER_SHALLOW_SCATTER', T.shallowScatter.map(f).join(', ')],
  ['ASHFOX_WATER_DEEP_SCATTER', T.deepScatter.map(f).join(', ')],
  ['ASHFOX_WATER_SSS_TINT', T.sssTint.map(f).join(', ')],
];

export const buildGodotWaterDefines = (): string => {
  const w = DEFAULT_ASHFOX_SETTINGS.water;
  return gdDefineBlock([
    ...subterraneanLimits,
    ...waterSurfaceDefaults,
    ['ASHFOX_WATER_CLARITY', w.clarity.toFixed(2)],
    ['ASHFOX_WATER_REFRACTION', w.refraction.toFixed(2)],
    ['ASHFOX_WATER_FOAM_STRENGTH', w.foamStrength.toFixed(2)],
    ['ASHFOX_WATER_CAUSTICS_STRENGTH', w.causticsStrength.toFixed(2)],
    ['ASHFOX_WATER_GOD_RAY_STRENGTH', w.godRayStrength.toFixed(2)],
    ['ASHFOX_WATER_UNDERWATER_CLARITY', w.underwaterClarity.toFixed(2)],
    ['ASHFOX_WATER_UV_METRES', f(T.uvMetres)],
    ['ASHFOX_WATER_FLOW_PHASE_RATE', f(T.flowPhaseRate)],
    ['ASHFOX_WATER_FLOW_ALONG_FREQ', f(T.flowAlongFreq)],
    ['ASHFOX_WATER_FLOW_ACROSS_FREQ', f(T.flowAcrossFreq)],
    ['ASHFOX_WATER_FLOW_STRIDE_M', f(T.flowStrideMeters)],
    ['ASHFOX_WATER_FALL_VERT_MIN', f(T.fallVertMin)],
    ['ASHFOX_WATER_FALL_VERT_MAX', f(T.fallVertMax)],
    ['ASHFOX_WATER_DEFAULT_CAUSTICS', f(T.defaultCausticsStrength)],
    ['ASHFOX_WATER_DEFAULT_GOD_RAYS', f(T.defaultGodRayStrength)],
    ['ASHFOX_WATER_FRESNEL_F0', f(T.fresnelF0)],
    ...godotWaterOpticsDefines(),
    ['ASHFOX_WATER_DEFAULT_CLARITY', f(T.defaultClarity)],
    ['ASHFOX_WATER_TOKSVIG_ROUGHNESS_GAIN', f(T.toksvigRoughnessGain)],
    ['ASHFOX_WATER_STREAK_ALONG_FREQ', f(T.streakAlongFreq)],
    ['ASHFOX_WATER_STREAK_ACROSS_FREQ', f(T.streakAcrossFreq)],
    ['ASHFOX_WATER_STREAK_HIGHLIGHT_GAIN', f(T.streakHighlightGain)],
    ['ASHFOX_WATER_RAPIDS_SLOPE_MIN', f(T.rapidsSlopeMin)],
    ['ASHFOX_WATER_RAPIDS_SLOPE_MAX', f(T.rapidsSlopeMax)],
    ['ASHFOX_WATER_RAPIDS_FLOW_MIN', f(T.rapidsFlowMin)],
    ['ASHFOX_WATER_RAPIDS_FLOW_MAX', f(T.rapidsFlowMax)],
    ['ASHFOX_WATER_RAPIDS_MACRO_FREQ', f(T.rapidsMacroFreq)],
    ['ASHFOX_WATER_RAPIDS_DETAIL_FREQ', f(T.rapidsDetailFreq)],
    ['ASHFOX_WATER_RAPIDS_THRESHOLD_MIN', f(T.rapidsThresholdMin)],
    ['ASHFOX_WATER_RAPIDS_THRESHOLD_MAX', f(T.rapidsThresholdMax)],
    ['ASHFOX_WATER_CONTACT_FOAM_DEPTH_M', f(T.contactFoamDepthM)],
    ['ASHFOX_WATER_DEFAULT_FOAM', f(T.defaultFoamStrength)],
    ['ASHFOX_WATER_FOAM_COLOR', T.foamColor.map(f).join(', ')],
    ['ASHFOX_WATER_CASCADE_ALPHA_MIN', f(T.cascadeCoreAlphaMin)],
    ['ASHFOX_WATER_CASCADE_ALPHA_MAX', f(T.cascadeCoreAlphaMax)],
    ['ASHFOX_WATER_SNELL_CRIT_LO', f(T.snellCritCos - 0.05)],
    ['ASHFOX_WATER_SNELL_CRIT_HI', f(T.snellCritCos + 0.05)],
    ['ASHFOX_WATER_SNELL_CRIT_COS', f(T.snellCritCos)],
    ['ASHFOX_WATER_UW_TINT', T.underwaterTint.map(f).join(', ')],
    ['ASHFOX_WATER_UW_EXT', T.underwaterExtinction.map(f).join(', ')],
    ['ASHFOX_AERIAL_NEAR_M', f(A.aerialNearMeters)],
    ['ASHFOX_AERIAL_MID_M', f(A.aerialMidMeters)],
    ['ASHFOX_AERIAL_FAR_M', f(A.aerialFarMeters)],
    ['ASHFOX_AERIAL_RAYLEIGH_GAIN', f(A.aerialRayleighGain)],
    ['ASHFOX_AERIAL_MIE_GAIN', f(A.aerialMieGain)],
    ['ASHFOX_WATER_BLOOM_SAFE_MAX_LUM', f(T.bloomSafeMaxLum)],
    ['ASHFOX_WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)],
    ['ASHFOX_WET_RIPPLE_FREQ', f(W.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', f(W.rippleSpeed)],
  ]);
};

const maxShadowLights = Math.max(
  ...Object.values(LOOK_QUALITY_TIERS).map((t) => t.shadowedPointLights),
);
const maxFaces = maxShadowLights * POINT_SHADOW_FACE_COUNT;

export const buildFaceSamples = (): string =>
  Array.from(
    { length: maxFaces },
    (_, i) => `if (index == ${i}) encoded = textureLod(point_faces[${i}], uv, 0.0).rgb;`,
  ).join('\n');

export const buildBakeDefines = (): string =>
  gdDefineBlock([
    ['MAX_SHADOW_LIGHTS', String(maxShadowLights)],
    ['MAX_SHADOW_FACES', String(maxFaces)],
    ['CUBE_FACES', String(POINT_SHADOW_FACE_COUNT)],
    ['TINT_BITS', String(WORLD_FACE_EDGE.tintBits)],
    ['TINT_STEP', f(WORLD_LIGHT_BAKE.tintStep)],
    ['TINT_MAX', f(WORLD_LIGHT_BAKE.tintLevels - 1)],
    ['BLOCK_MAX', f(WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions)],
  ]);

export const buildGodotWetnessDefines = (): string =>
  gdDefineBlock([
    ['ASHFOX_WET_POROSITY_DARKEN', f(W.porosityDarkening)],
    ['ASHFOX_WET_ROUGHNESS_DROP', f(W.roughnessDrop)],
    ['ASHFOX_WET_MIN_ROUGHNESS', f(W.minWetRoughness)],
    ['ASHFOX_WET_NORMAL_FLATTEN', f(W.normalFlatten)],
    ['ASHFOX_WET_RIPPLE_FREQ', f(W.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', f(W.rippleSpeed)],
    ['ASHFOX_WET_VERTICAL_SHEEN', f(W.verticalSheenGain)],
    ['ASHFOX_WET_DRY_CUTOFF', f(W.skyExposureDryCutoff)],
  ]);

export const buildGodotTerrainArrDefines = (): string =>
  gdDefineBlock([
    ...subterraneanLimits,
    ['ASHFOX_AERIAL_MID_M', f(A.aerialMidMeters)],
    ['ASHFOX_AERIAL_FAR_M', f(A.aerialFarMeters)],
    ['ASHFOX_POM_FADE_START_M', f(T.pomFadeStartM)],
    ['ASHFOX_POM_FADE_END_M', f(T.pomFadeEndM)],
    ['ASHFOX_POM_MID_TIER_MAX_M', f(T.pomMidTierMaxM)],
  ]) + `\n${buildGodotWetnessDefines()}`;

export const buildGodotRuntimeTuningConsts = (): string => {
  const [xa, xb, xc] = ENCOUNTER_XORSHIFT;
  const blendEntries = Object.entries(VFX_RUNTIME_BLEND)
    .map(([mode, b]) => `"${mode}": BaseMaterial3D.${b.godot}`)
    .join(', ');
  const uwTint = T.underwaterTint.map(f).join(', ');
  return [
    `const VFX_BLEND_MODES := { ${blendEntries} }`,
    `const ASHFOX_VFX_ELEMENT_PREFIX := ${JSON.stringify(VFX_ELEMENT_MATERIAL_PREFIX)}`,
    `const ASHFOX_VFX_BURST_PREFIX := ${JSON.stringify(VFX_BURST_MATERIAL_PREFIX)}`,
    ...[...subterraneanLimits, ...waterSurfaceDefaults].map(
      ([key, value]) => `const ${key} := ${value}`,
    ),
    `const ASHFOX_WATER_DEFAULT_FLOW_UPDATE_SPEED := ${0.08 * DEFAULT_ASHFOX_SETTINGS.water.flowSpeed}`,
    `const AMBIENCE_RAIN_REGION := ${JSON.stringify(AMBIENCE_RAIN_REGION)}`,
    `const WORLD_AMBIENCE_TUNING := ${JSON.stringify(WORLD_AMBIENCE_TUNING)}`,
    `const LOOK_QUALITY_TIERS := ${JSON.stringify(LOOK_QUALITY_TIERS)}`,
    `const WORLD_POINT_LIGHT := ${JSON.stringify(WORLD_POINT_LIGHT)}`,
    `const FIXTURE_WEIGHTS := ${JSON.stringify(Object.fromEntries(worldLightFixtures.entries()))}`,
    `const WORLD_ATMO_TUNING := ${JSON.stringify(A)}`,
    `const MAX_SHADOW_LIGHTS := ${maxShadowLights}`,
    `const FACE_SIZE := ${POINT_SHADOW_MAP_SIZE}`,
    `const FACE_COUNT := ${POINT_SHADOW_FACE_COUNT}`,
    `const FACE_NEAR := ${f(POINT_SHADOW_NEAR_M)}`,
    `const FACE_AGE := ${POINT_SHADOW_MAX_AGE}`,
    `const FADE_FRAMES := ${POINT_SHADOW_FADE_FRAMES}`,
    `const ASHFOX_UW_TINT_COLOR := Color(${uwTint})`,
    `const ASHFOX_ENCOUNTER_SEED_MIX: int = 0x${ENCOUNTER_SEED_MIX.toString(16).toUpperCase()}`,
    `const ASHFOX_ENCOUNTER_XA: int = ${xa}`,
    `const ASHFOX_ENCOUNTER_XB: int = ${xb}`,
    `const ASHFOX_ENCOUNTER_XC: int = ${xc}`,
    `const ASHFOX_SCATTER_WET_PROBE_Y: float = ${f(SCATTER_WET_PROBE_Y)}`,
    `const ASHFOX_WET_SATURATION_RAIN: float = ${f(W.wetSaturationRain)}`,
    `const ASHFOX_WET_PUDDLE_THRESHOLD: float = ${f(W.puddleThreshold)}`,
    `const ASHFOX_WET_PUDDLE_MAX_COVERAGE: float = ${f(W.puddleMaxCoverage)}`,
    `const ASHFOX_WET_RAIN_RAMP_SEC: float = ${f(W.rainRampSec)}`,
    `const ASHFOX_WET_WETTING_SEC: float = ${f(W.wettingSec)}`,
    `const ASHFOX_WET_DRYING_SEC: float = ${f(W.dryingSec)}`,
    `const ASHFOX_WET_PUDDLE_FILL_SEC: float = ${f(W.puddleFillSec)}`,
    `const ASHFOX_WET_PUDDLE_DRAIN_SEC: float = ${f(W.puddleDrainSec)}`,
  ].join('\n');
};

/** `ashfox_actor.gd` offhand IK grip anchor and chain dictionaries projected from the spec. */
export const buildGodotOffhandIkConsts = (): string =>
  [
    `const OFFHAND_IK_GRIP := ${JSON.stringify(OFFHAND_IK_GRIP_ANCHOR)}`,
    `const OFFHAND_IK_CHAINS := ${JSON.stringify(OFFHAND_IK_CHAINS)}`,
    `const EQUIP_ALIGNMENT_ANCHORS := ${JSON.stringify(EQUIP_ALIGNMENT_ANCHORS)}`,
  ].join('\n');
