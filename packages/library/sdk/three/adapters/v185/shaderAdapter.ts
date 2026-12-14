import type { AmbientTuningSpec } from '../../../spec/ambient';
import type { AtmoTuningSpec } from '../../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../../spec/look';
import {
  POM_BOUNDS_ATTRIBUTE,
  SURFACE_CLASSES,
  SURFACE_TUNING,
  WEATHERING_CLASSES,
  type SurfaceClassSpec,
} from '../../../spec/surface';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../../spec/water';
import { WETNESS_TUNING } from '../../../spec/wetness';
import {
  WORLD_FACE_EDGE,
  WORLD_LIGHT_BAKE,
  type WorldLightBakeSpec,
} from '../../../spec/worldManifest';
import {
  ASHFOX_SURFACE_CLASS_COUNT,
  MAX_ASHFOX_SURFACE_LAYERS,
  type ThreeShaderBridge,
  type ThreeShaderSources,
} from '../../core/adapter';
import { parseGlslSections } from '../../core/glslSections';
import {
  terrainSurfaceClassIndex,
  terrainVariationToMask,
  type AshfoxTerrainSurfaceClassId,
} from '../../core/worldSurface';
import crowdSkinGlsl from './shaders/crowdSkin.glsl';
import scatterGlsl from './shaders/worldScatter.glsl';
import worldAerialGlsl from './shaders/worldAerial.glsl';
import worldFloraGlsl from './shaders/worldFlora.glsl';
import worldGradeFragGlsl from './shaders/worldGrade.frag.glsl';
import ssrCore from './shaders/worldSsrCore.glsl';
import ssrDepth from './shaders/worldSsrDepth.glsl';
import ssrTrace from './shaders/worldSsrTrace.glsl';
import worldGtaoFragGlsl from './shaders/worldGtao.frag.glsl';
import worldExposureMeterGlsl from './shaders/worldExposureMeter.frag.glsl';
import worldExposureAdaptGlsl from './shaders/worldExposureAdapt.frag.glsl';
import worldDofFocusGlsl from './shaders/worldDofFocus.frag.glsl';
import worldDofSetupGlsl from './shaders/worldDofSetup.frag.glsl';
import worldDofGatherGlsl from './shaders/worldDofGather.frag.glsl';
import worldDofDepthGlsl from './shaders/worldDofDepth.glsl';
import worldDofLensGlsl from './shaders/worldDofLens.glsl';
import worldDofBlendGlsl from './shaders/worldDofBlend.glsl';
import worldBloomFragGlsl from './shaders/worldBloom.frag.glsl';
import worldVolumeGlsl from './shaders/worldVolume.glsl';
import worldGradeVertGlsl from './shaders/worldGrade.vert.glsl';
import worldParticlesFragGlsl from './shaders/worldParticles.frag.glsl';
import worldParticlesVertGlsl from './shaders/worldParticles.vert.glsl';
import worldWeatherFragGlsl from './shaders/worldWeather.frag.glsl';
import worldWeatherVertGlsl from './shaders/worldWeather.vert.glsl';
import atlasPomGlsl from './shaders/atlasPom.glsl';
import worldEdgesGlsl from './shaders/worldEdges.glsl';
import worldPomGlsl from './shaders/worldPom.glsl';
import worldShadowBakeGlsl from './shaders/worldShadowBake.glsl';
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

function buildSkyTuningHeader(_atmo: AtmoTuningSpec): string {
  return '';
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
    ['ASHFOX_WET_DRY_CUTOFF', fmtFloat(WETNESS_TUNING.skyExposureDryCutoff)],
    ['ASHFOX_WET_RIPPLE_FREQ', fmtFloat(WETNESS_TUNING.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', fmtFloat(WETNESS_TUNING.rippleSpeed)],
  ]);
}

function buildGradeTuningHeader(water: WaterTuningSpec): string {
  return defineBlock([['ASHFOX_UW_TINT_RGB', fmtVec3(water.underwaterTint)]]);
}

function terrainEdgeHeader(quality: LookQualitySpec): string {
  const t = SURFACE_TUNING;
  const e = WORLD_FACE_EDGE;
  const kinds = WEATHERING_CLASSES;
  const classes = Object.keys(SURFACE_CLASSES) as AshfoxTerrainSurfaceClassId[];
  const weatherIndex = (spec: SurfaceClassSpec<number | 'albedo'>) =>
    kinds.indexOf(spec.weatheringClass);
  const indices = classes
    .sort((a, b) => terrainSurfaceClassIndex(a) - terrainSurfaceClassIndex(b))
    .map((id) => weatherIndex(SURFACE_CLASSES[id]));
  const response = kinds.map(
    (kind) => 'vec4(' + t.weatherResponse[kind].map(fmtFloat).join(',') + ')',
  );
  return defineBlock([
    ['ASHFOX_BEVEL', String(Number(quality.surfaceBevel))],
    ['ASHFOX_BORDERS', String(Number(quality.surfaceBorders))],
    ['ASHFOX_WEATHERING', String(Number(quality.surfaceWeathering))],
    [
      'ASHFOX_FACE_DATA',
      String(Number(quality.surfaceBevel || quality.surfaceBorders || quality.surfaceWeathering)),
    ],
    ['ASHFOX_EDGE_BITS', e.bitsPerEdge + 'u'],
    ['ASHFOX_CONTINUE', e.kindContinue + 'u'],
    ['ASHFOX_CONVEX', e.kindConvex + 'u'],
    ['ASHFOX_CONCAVE', e.kindConcave + 'u'],
    ['ASHFOX_MATERIAL', e.kindMaterialChange + 'u'],
    ['ASHFOX_OPEN', e.kindOpen + 'u'],
    ['ASHFOX_GROUND', e.kindGroundContact + 'u'],
    ['ASHFOX_WATER', e.kindWaterContact + 'u'],
    ['ASHFOX_EDGE_WIDTH', fmtFloat(Math.max(t.bevelWidthM, t.borderWidthM))],
    ['ASHFOX_GRIME_ID', String(kinds.indexOf('grime'))],
    ['ASHFOX_DUST_ID', String(kinds.indexOf('dust'))],
    ['ASHFOX_UNWEATHERED_ID', String(kinds.indexOf('none'))],
    ['ASHFOX_BEVEL_STRENGTH', fmtFloat(t.bevelStrength)],
    ['ASHFOX_CAVITY_SHADE', fmtFloat(t.cavityShade)],
    ['ASHFOX_BORDER_WIDTH', fmtFloat(t.borderWidthM)],
    ['ASHFOX_GRIME_SKY', fmtFloat(t.grimeSkyLimit)],
    [
      'ASHFOX_HEIGHTS',
      'vec4(' +
        [t.mossHeightM, t.grimeHeightM, t.dampHeightM, t.dustHeightM].map(fmtFloat).join(',') +
        ')',
    ],
    ['ASHFOX_WEATHER_IDS', 'int[](' + indices.join(',') + ')'],
    ['ASHFOX_WEATHER_RESPONSE', 'vec4[](' + response.join(',') + ')'],
  ]);
}

function buildPomTuningHeader(
  water: WaterTuningSpec,
  quality: LookQualitySpec = LOOK_QUALITY_TIERS.balanced,
): string {
  return defineBlock([
    ['ASHFOX_POM_STEPS', String(quality.pomSteps)],
    ['ASHFOX_POM_SHADOW_STEPS', String(quality.pomShadowSteps)],
    ['ASHFOX_POM_MID_TIER_MAX_M', fmtFloat(water.pomMidTierMaxM)],
    ['ASHFOX_SURFACE_LAYER_CAPACITY', String(MAX_ASHFOX_SURFACE_LAYERS)],
    ['ASHFOX_SURFACE_CLASS_COUNT', String(ASHFOX_SURFACE_CLASS_COUNT)],
    ['ASHFOX_SURFACE_CLEARCOAT', quality.surfaceClearcoat ? '1' : '0'],
    ['ASHFOX_SURFACE_VARIATION', quality.surfaceVariation ? '1' : '0'],
    [
      'ASHFOX_SURFACE_ORIENTATION_MASK',
      `${terrainVariationToMask('rot4') | terrainVariationToMask('mirror')}u`,
    ],
    ['ASHFOX_SURFACE_DETAIL', quality.surfaceDetailFadeM > 0 ? '1' : '0'],
    ['ASHFOX_SURFACE_DETAIL_FADE_M', fmtFloat(quality.surfaceDetailFadeM)],
    ['ASHFOX_MACRO_NEAR_M', fmtFloat(SURFACE_TUNING.macroNearM)],
    ['ASHFOX_MACRO_FAR_M', fmtFloat(SURFACE_TUNING.macroFarM)],
    ['ASHFOX_MACRO_ALBEDO_AMP', fmtFloat(SURFACE_TUNING.macroAlbedoAmp)],
    ['ASHFOX_MACRO_HUE_AMP', fmtFloat(SURFACE_TUNING.macroHueAmp)],
    ['ASHFOX_MACRO_ROUGH_AMP', fmtFloat(SURFACE_TUNING.macroRoughnessAmp)],
    ['ASHFOX_DETAIL_SCALE_M', fmtFloat(SURFACE_TUNING.detailScaleM)],
  ]);
}

function buildParticlesTuningHeader(ambient: AmbientTuningSpec): string {
  return defineBlock([
    ['ASHFOX_PARTICLE_WIND_SCALE', fmtFloat(ambient.windCouplingScale)],
    ['ASHFOX_PARTICLE_CURL_FREQ', fmtFloat(ambient.curlFrequency)],
    ['ASHFOX_PARTICLE_SOFT_FADE_START', fmtFloat(ambient.softFadeStartM)],
    ['ASHFOX_PARTICLE_SOFT_FADE_END', fmtFloat(ambient.softFadeEndM)],
  ]);
}

function buildLightBakeHeader(bake: WorldLightBakeSpec = WORLD_LIGHT_BAKE): string {
  const maxTint = 1 + Math.max(0, bake.tintLevels - 1) * bake.tintStep;
  const blockScale = 255 / Math.max(1, bake.blockLightLevels * bake.blockLightSubdivisions);
  return defineBlock([
    ['ASHFOX_LIGHT_BAKE_TINT_SCALE', fmtFloat(255 * bake.tintStep)],
    ['ASHFOX_LIGHT_BAKE_TINT_MAX', fmtFloat(maxTint)],
    ['ASHFOX_LIGHT_BAKE_BLOCK_SCALE', fmtFloat(blockScale)],
  ]);
}

const scatterChunks = parseGlslSections(scatterGlsl);
const patchScatterGrid: ThreeShaderBridge['patchScatterGrid'] = (shader, grid) => {
  const { source, packed, slots } = grid;
  const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= 255;
  if (
    !source.every(valid) ||
    !packed.every(valid) ||
    source.length !== 2 ||
    packed.length !== 2 ||
    !valid(slots.length) ||
    slots.length > packed[0] * packed[1] ||
    !slots.every((slot) => Number.isInteger(slot) && slot >= 0 && slot < source[0] * source[1])
  ) {
    throw new Error('Invalid scatter texture grid');
  }
  const constants = `
    #define SOURCE_GRID vec2(${source.join(',')})
    #define PACKED_GRID vec2(${packed.join(',')})
  `;
  const table = `const int sourceSlots[${slots.length}] = int[](${slots.join(',')});`;
  shader.vertexShader =
    constants +
    scatterChunks.vert_pars +
    '\n' +
    table +
    '\n' +
    shader.vertexShader.replace('#include <uv_vertex>', scatterChunks.vert_body!);
  shader.fragmentShader =
    constants +
    scatterChunks.frag_pars +
    '\n' +
    shader.fragmentShader.replace('#include <map_fragment>', scatterChunks.frag_body!);
};

const receiverWeight = parseGlslSections(ssrCore).receiver! + '\n';
const AERIAL_SECTIONS = parseGlslSections(worldAerialGlsl);
const FLORA_SECTIONS = parseGlslSections(worldFloraGlsl);
const ATLAS_SECTIONS = parseGlslSections(atlasPomGlsl);
const POM_SECTIONS = parseGlslSections(worldPomGlsl);
const SHADOW_BAKE_SECTIONS = parseGlslSections(worldShadowBakeGlsl);

const SHARED_NOISE = AERIAL_SECTIONS.noise!;
export const WORLD_AERIAL_VERT_PARS = `${SHARED_NOISE}\n${AERIAL_SECTIONS.vert_pars!}`;
export const WORLD_AERIAL_VERT_BODY = AERIAL_SECTIONS.vert_body!;
export const WORLD_AERIAL_FRAG_PARS = receiverWeight + AERIAL_SECTIONS.frag_pars!;
export const WORLD_AERIAL_WETNESS_BODY = AERIAL_SECTIONS.wetness_body!;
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

/** Splices the r185 terrain-array POM and surface chunks into the physical lighting program. */
export function patchThreeTerrainArrayShaderSource(
  vertexShader: string,
  fragmentShader: string,
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
  quality: LookQualitySpec = LOOK_QUALITY_TIERS.balanced,
  layers?: number,
): ThreeShaderSources {
  const edges =
    terrainEdgeHeader(quality) + (layers ? '#define ASHFOX_ATLAS_COUNT ' + layers + '\n' : '');
  const atlas = layers ? ATLAS_SECTIONS.atlas_surface! : '';
  const vertPars = edges + POM_SECTIONS.arr_vert_pars!;
  const header = edges + buildPomTuningHeader(waterTuning, quality);
  const fragPars = `${SHARED_NOISE}\n${AERIAL_SECTIONS.surface_pars!}\n${atlas}\n${POM_SECTIONS.arr_frag_pars!}\n${ATLAS_SECTIONS.pom_shared!}\n${POM_SECTIONS.terrain_surface!}\n${worldEdgesGlsl}`;
  return {
    vertexShader: vertexShader
      .replace('#include <common>', `#include <common>\n${vertPars}`)
      .replace('#include <worldpos_vertex>', POM_SECTIONS.arr_vert_body!),
    fragmentShader: fragmentShader
      .replace(
        layers ? '#include <roughnessmap_pars_fragment>' : '#include <common>',
        (include) => include + '\n' + fragPars,
      )
      .replace('#include <common>', (include) => include + '\n' + header)
      .replace('#include <logdepthbuf_fragment>', POM_SECTIONS.arr_frag_setup!)
      .replace('#include <map_fragment>', POM_SECTIONS.arr_map_frag!)
      .replace('#include <roughnessmap_fragment>', POM_SECTIONS.arr_rough_frag!)
      .replace('#include <metalnessmap_fragment>', POM_SECTIONS.arr_metal_frag!)
      .replace('#include <normal_fragment_begin>', POM_SECTIONS.arr_norm_begin_frag!)
      .replace('#include <normal_fragment_maps>', POM_SECTIONS.arr_norm_frag!)
      .replace('#include <lights_physical_pars_fragment>', POM_SECTIONS.arr_direct_pars!)
      .replace('#include <lights_physical_fragment>', POM_SECTIONS.arr_physical_frag!)
      .replace('#include <opaque_fragment>', POM_SECTIONS.arr_coat_frag!)
      .replace('#include <aomap_fragment>', POM_SECTIONS.arr_ao_frag!)
      .replace('#include <emissivemap_fragment>', POM_SECTIONS.arr_emissive_frag!),
  };
}

function patchAtlasPom(
  vertexShader: string,
  fragmentShader: string,
  water: WaterTuningSpec,
  quality: LookQualitySpec,
  layers?: number,
): ThreeShaderSources {
  if (layers)
    return patchThreeTerrainArrayShaderSource(vertexShader, fragmentShader, water, quality, layers);
  const attribute = POM_BOUNDS_ATTRIBUTE.toLowerCase();
  const header = [
    buildPomTuningHeader(water, quality),
    SHARED_NOISE,
    AERIAL_SECTIONS.surface_pars,
    '#define ASHFOX_ATLAS_POM',
    ATLAS_SECTIONS.atlas_pars,
    ATLAS_SECTIONS.pom_shared,
  ].join('\n');
  return {
    vertexShader: vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute vec4 ' + attribute + ';\nflat varying vec4 vAshfoxBounds;',
      )
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvAshfoxBounds = ' + attribute + ';'),
    fragmentShader: fragmentShader
      .replace(
        '#include <roughnessmap_pars_fragment>',
        '#include <roughnessmap_pars_fragment>\n' + header,
      )
      .replace('#include <logdepthbuf_fragment>', ATLAS_SECTIONS.atlas_setup!)
      .replace(
        '#include <aomap_fragment>',
        '#ifdef USE_AOMAP\nfloat ashfoxStrength=mix(aoMapIntensity,1.0-ashfoxPomAo(0.0),ashfoxFade);\n#define aoMapIntensity ashfoxStrength\n#endif\n#include <aomap_fragment>',
      ),
  };
}

/** r185 GLSL program wrappers around the shader-core generated blocks, plus their tuning headers. */
export const THREE_V185_SHADERS: ThreeShaderBridge = Object.freeze({
  crowdSkin: crowdSkinGlsl,
  ssrDepth,
  ssrTrace: ssrTrace.replace('// SSR_CORE', ssrCore),
  worldGradeVert: worldGradeVertGlsl,
  worldGradeFrag: worldGradeFragGlsl,
  worldGtaoFrag: worldGtaoFragGlsl,
  worldBloomFrag: worldBloomFragGlsl,
  worldExposureMeter: worldExposureMeterGlsl,
  worldExposureAdapt: worldExposureAdaptGlsl,
  worldDofFocus: worldDofFocusGlsl,
  worldDofDepth: worldDofDepthGlsl,
  worldDofLens: worldDofLensGlsl,
  worldDofSetup: worldDofSetupGlsl,
  worldDofGather: worldDofGatherGlsl,
  worldDofComposite:
    '#ifdef ASHFOX_POST_DOF\n' +
    worldDofDepthGlsl +
    worldDofLensGlsl +
    worldDofBlendGlsl +
    '#endif\n',
  worldVolumeFrag: worldVolumeGlsl,
  worldSkyVert: worldSkyVertGlsl,
  worldSkyFrag: worldSkyFragGlsl,
  worldWaterVert: worldWaterVertGlsl,
  worldWaterFrag: receiverWeight + worldWaterFragGlsl,
  worldParticlesVert: worldParticlesVertGlsl,
  worldParticlesFrag: worldParticlesFragGlsl,
  worldWeatherVert: worldWeatherVertGlsl,
  worldWeatherFrag: worldWeatherFragGlsl,
  patchScatterGrid,
  aerial: Object.freeze({
    vertPars: WORLD_AERIAL_VERT_PARS,
    vertBody: WORLD_AERIAL_VERT_BODY,
    fragPars: WORLD_AERIAL_FRAG_PARS,
    wetnessBody: WORLD_AERIAL_WETNESS_BODY,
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
  shadowBake: Object.freeze({
    pcssPars: SHADOW_BAKE_SECTIONS.pcss_pars!,
    bakeVertPars: SHADOW_BAKE_SECTIONS.bake_vert_pars!,
    bakeVertBody: SHADOW_BAKE_SECTIONS.bake_vert_body!.replaceAll(
      'ASHFOX_TINT_BITS',
      String(WORLD_FACE_EDGE.tintBits),
    ),
    bakeFragPars: SHADOW_BAKE_SECTIONS.bake_frag_pars!,
    bakeFragBody: SHADOW_BAKE_SECTIONS.bake_frag_body!,
  }),
  skyHeader: buildSkyTuningHeader,
  waterHeader: buildWaterTuningHeader,
  gradeHeader: buildGradeTuningHeader,
  particlesHeader: buildParticlesTuningHeader,
  lightBakeHeader: buildLightBakeHeader,
  patchAtlasPom,
  patchTerrainArray: patchThreeTerrainArrayShaderSource,
});
