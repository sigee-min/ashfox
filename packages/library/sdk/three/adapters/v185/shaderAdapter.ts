import * as THREE from 'three';
export { bindAshfoxMaterialEffects } from './materialEffects';
import { FOLIAGE_MAX_LOD } from '../../../spec/foliage';
import type { AmbientTuningSpec } from '../../../spec/ambient';
import { STOCK_QUALITY, type LookQualitySpec } from '../../../spec/look';
import {
  POM_BOUNDS_ATTRIBUTE,
  SURFACE_TUNING,
  WEATHERING_CLASSES,
  type SurfaceFamily,
} from '../../../spec/surface';
import {
  WORLD_WATER_TUNING,
  deriveLightBakeRanges,
  type WaterTuningSpec,
} from '../../../spec/water';
import { WETNESS_TUNING } from '../../../spec/wetness';
import {
  WORLD_FACE_EDGE,
  WORLD_LIGHT_BAKE,
  type WorldLightBakeSpec,
} from '../../../spec/lightBake';
import {
  MAX_ASHFOX_SURFACE_LAYERS,
  type ThreeShaderBridge,
  type ThreeShaderSources,
} from '../../core/adapter';
import { parseGlslSections } from '../../core/glslSections';
import { terrainVariationToMask } from '../../core/worldSurface';
import cardsGlsl from './shaders/cards.glsl';
import crowdSkinGlsl from './shaders/crowdSkin.glsl';
import scatterGlsl from './shaders/worldScatter.glsl';
import worldAerialGlsl from './shaders/worldAerial.glsl';
import worldFloraGlsl from './shaders/worldFlora.glsl';
import effectVert from './shaders/effect.vert.glsl';
import effectFrag from './shaders/effect.frag.glsl';
import worldParticlesFragGlsl from './shaders/worldParticles.frag.glsl';
import worldParticlesVertGlsl from './shaders/worldParticles.vert.glsl';
import worldWeatherFragGlsl from './shaders/worldWeather.frag.glsl';
import worldWeatherVertGlsl from './shaders/worldWeather.vert.glsl';
import atlasPomGlsl from './shaders/atlasPom.glsl';
import cloudDensityGlsl from './shaders/cloudDensity.glsl';
import surfaceFilmGlsl from './shaders/surfaceFilm.glsl';
import worldEdgesGlsl from './shaders/worldEdges.glsl';
import { regionalNormal } from '../../core/regionalNormal';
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

export type WaterShaderValue = number | WaterTuningSpec['baseColor'];

/** Three.js water program constants derived from {@link WaterTuningSpec}. */
export function waterShaderValues(t: WaterTuningSpec = WORLD_WATER_TUNING) {
  return {
    WATER_UV_METRES: t.uvMetres,
    FLOW_PHASE_RATE: t.flowPhaseRate,
    FLOW_ALONG_FREQ: t.flowAlongFreq,
    FLOW_ACROSS_FREQ: t.flowAcrossFreq,
    FLOW_STRIDE_M: t.flowStrideMeters,
    TOKSVIG_DIST_M: t.toksvigDistMeters,
    FALL_VERT_MIN: t.fallVertMin,
    FALL_VERT_MAX: t.fallVertMax,
    DEFAULT_CAUSTICS_STRENGTH: t.defaultCausticsStrength,
    DEFAULT_GOD_RAY_STRENGTH: t.defaultGodRayStrength,
    WATER_F0: ((t.ior - 1) / (t.ior + 1)) ** 2,
    WATER_MIN_ALPHA: t.minSurfaceAlpha,
    WATER_ROUGHNESS: t.roughness,
    WATER_EXTINCTION_RGB: t.extinctionPerMeter,
    WATER_MARINE_EXTINCTION_RGB: t.marineExtinctionPerMeter,
    WATER_SHALLOW_SCATTER_RGB: t.shallowScatter,
    WATER_DEEP_SCATTER_RGB: t.deepScatter,
    WATER_SSS_TINT_RGB: t.sssTint,
    DEFAULT_CLARITY: t.defaultClarity,
    TOKSVIG_ROUGHNESS_GAIN: t.toksvigRoughnessGain,
    STREAK_ALONG_FREQ: t.streakAlongFreq,
    STREAK_ACROSS_FREQ: t.streakAcrossFreq,
    STREAK_HIGHLIGHT_GAIN: t.streakHighlightGain,
    RAPIDS_SLOPE_MIN: t.rapidsSlopeMin,
    RAPIDS_SLOPE_MAX: t.rapidsSlopeMax,
    RAPIDS_FLOW_MIN: t.rapidsFlowMin,
    RAPIDS_FLOW_MAX: t.rapidsFlowMax,
    RAPIDS_MACRO_FREQ: t.rapidsMacroFreq,
    RAPIDS_DETAIL_FREQ: t.rapidsDetailFreq,
    RAPIDS_THRESHOLD_MIN: t.rapidsThresholdMin,
    RAPIDS_THRESHOLD_MAX: t.rapidsThresholdMax,
    CONTACT_FOAM_DEPTH_M: t.contactFoamDepthM,
    DEFAULT_FOAM_STRENGTH: t.defaultFoamStrength,
    CASCADE_CORE_ALPHA_MIN: t.cascadeCoreAlphaMin,
    CASCADE_CORE_ALPHA_MAX: t.cascadeCoreAlphaMax,
    WATER_IOR: t.ior,
    BLOOM_SAFE_MAX_LUM: t.bloomSafeMaxLum,
  } as const;
}

export type WaterShaderKey = keyof ReturnType<typeof waterShaderValues>;

const THREE_EXCLUDED_WATER_KEYS: ReadonlySet<WaterShaderKey> = new Set<WaterShaderKey>([
  'FLOW_ALONG_FREQ',
  'FLOW_ACROSS_FREQ',
  'FLOW_STRIDE_M',
  'WATER_EXTINCTION_RGB',
  'WATER_SHALLOW_SCATTER_RGB',
  'WATER_DEEP_SCATTER_RGB',
  'WATER_SSS_TINT_RGB',
  'DEFAULT_CLARITY',
  'TOKSVIG_DIST_M',
  'TOKSVIG_ROUGHNESS_GAIN',
  'WATER_ROUGHNESS',
  'STREAK_ALONG_FREQ',
  'STREAK_ACROSS_FREQ',
  'STREAK_HIGHLIGHT_GAIN',
  'RAPIDS_DETAIL_FREQ',
]);

function fmtWater(value: WaterShaderValue): string {
  return typeof value === 'number' ? fmtFloat(value) : fmtVec3(value);
}

function buildWaterTuningHeader(water: WaterTuningSpec): string {
  const values = waterShaderValues(water);
  return defineBlock([
    ...(Object.keys(values) as WaterShaderKey[])
      .filter((key) => !THREE_EXCLUDED_WATER_KEYS.has(key))
      .map((key) => [`ASHFOX_${key}`, fmtWater(values[key])] as const),
    ['ASHFOX_WET_DRY_CUTOFF', fmtFloat(WETNESS_TUNING.skyExposureDryCutoff)],
    ['ASHFOX_WET_RIPPLE_FREQ', fmtFloat(WETNESS_TUNING.rippleFrequency)],
    ['ASHFOX_WET_RIPPLE_SPEED', fmtFloat(WETNESS_TUNING.rippleSpeed)],
  ]);
}

function terrainEdgeHeader(quality: LookQualitySpec, families: readonly SurfaceFamily[]): string {
  const t = SURFACE_TUNING;
  const e = WORLD_FACE_EDGE;
  const kinds = WEATHERING_CLASSES;
  if (!families.length) throw new Error('Terrain needs a resolved surface family');
  const indices = families.map((f) => kinds.indexOf(f.weatheringClass));
  const response = families.map((f) => 'vec4(' + f.response.map(fmtFloat).join(',') + ')');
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
    ['ASHFOX_SURFACE_CLASS_COUNT', String(families.length)],
    [
      'ASHFOX_FOLIAGE_MASK',
      families.reduce((mask, f, i) => (f.foliage ? mask | (1 << i) : mask), 0) + 'u',
    ],
    ['ASHFOX_WEATHER_IDS', 'int[](' + indices.join(',') + ')'],
    ['ASHFOX_WEATHER_RESPONSE', 'vec4[](' + response.join(',') + ')'],
  ]);
}

function buildPomTuningHeader(
  water: WaterTuningSpec,
  quality: LookQualitySpec = STOCK_QUALITY.balanced,
): string {
  // A material of one array defines its own capacity, ahead of this block.
  const capacity = `#ifndef ASHFOX_SURFACE_LAYER_CAPACITY\n${defineBlock([
    ['ASHFOX_SURFACE_LAYER_CAPACITY', String(MAX_ASHFOX_SURFACE_LAYERS)],
  ])}#endif\n`;
  return (
    capacity +
    defineBlock([
      ['ASHFOX_POM_STEPS', String(quality.pomSteps)],
      ['ASHFOX_POM_SHADOW_STEPS', String(quality.pomShadowSteps)],
      ['ASHFOX_POM_DEPTH_WRITE', quality.pomSteps > 0 ? '1' : '0'],
      ['ASHFOX_POM_MID_TIER_MAX_M', fmtFloat(water.pomMidTierMaxM)],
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
    ])
  );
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
  const { tintScale, tintMax } = deriveLightBakeRanges(bake);
  return defineBlock([
    ['ASHFOX_LIGHT_BAKE_TINT_SCALE', fmtFloat(tintScale)],
    ['ASHFOX_LIGHT_BAKE_TINT_MAX', fmtFloat(tintMax)],
  ]);
}

/** Padded bilinear mip sampling blended in premultiplied alpha space, returning straight albedo. */
export function foliageSampler(): string {
  return `
vec4 ashfoxFoliageLevel(vec2 pixels, float level) {
  vec2 levelUv = pixels / vec2(textureSize(map, 0));
  return textureLod(map, levelUv, level);
}
vec4 ashfoxFoliageSample(vec2 atlasUv) {
  vec2 pixels = atlasUv * vec2(textureSize(map, 0));
  float footprint = max(length(dFdx(pixels)), length(dFdy(pixels)));
  float lod = min(log2(max(footprint, 1.0)), ${FOLIAGE_MAX_LOD}.0);
  float lo = floor(lod);
  vec4 a = ashfoxFoliageLevel(pixels, lo);
  vec4 b = ashfoxFoliageLevel(pixels, ceil(lod));
  float coverage = mix(a.a, b.a, lod - lo);
  vec3 rgb = mix(a.rgb * a.a, b.rgb * b.a, lod - lo);
  return vec4(rgb / max(coverage, 0.00001), coverage);
}`;
}

const patchFoliageMap = (shader: THREE.WebGLProgramParametersWithUniforms): void => {
  if (typeof shader.fragmentShader !== 'string') return;
  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <map_pars_fragment>',
      `#include <map_pars_fragment>\n#ifdef USE_MAP\n${foliageSampler()}\n#endif`,
    )
    .replace(
      '#include <map_fragment>',
      '\n#ifdef USE_MAP\n diffuseColor *= ashfoxFoliageSample(vMapUv);\n#endif',
    );
};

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

const AERIAL_SECTIONS = parseGlslSections(worldAerialGlsl);
const waterMedium = AERIAL_SECTIONS.water_medium! + '\n';
const FLORA_SECTIONS = parseGlslSections(worldFloraGlsl);
const ATLAS_SECTIONS = parseGlslSections(atlasPomGlsl);
const POM_SECTIONS = parseGlslSections(worldPomGlsl);

// Decoding an axis can make Metal contract the shadow bias with the position
// addition. Apply the sign after scaling to preserve the native rounding.
const arrayShadowVertex = THREE.ShaderChunk.shadowmap_vertex.replace(
  /shadowWorldNormal \* ((?:directional|point)LightShadows\[ i \]\.shadowNormalBias)/gu,
  '(ashfoxAxisBias ? sign(shadowWorldNormal) * (abs(shadowWorldNormal) * $1) : shadowWorldNormal * $1)',
);
const SHADOW_BAKE_SECTIONS = parseGlslSections(worldShadowBakeGlsl);

const fog = AERIAL_SECTIONS.fog! + '\n';
const SHARED_NOISE = AERIAL_SECTIONS.noise!;
const SHARED_SURFACE = AERIAL_SECTIONS.surface_pars!;
const SHARED_WETNESS = AERIAL_SECTIONS.wetness!;
const SHARED_SURFACE_FILM = `${SHARED_NOISE}\n${SHARED_SURFACE}\n${SHARED_WETNESS}\n${surfaceFilmGlsl}`;
export const WORLD_AERIAL_VERT_PARS = AERIAL_SECTIONS.vert_pars!;
export const WORLD_AERIAL_VERT_BODY = AERIAL_SECTIONS.vert_body!;
const SNOW_DEFINES = [
  'uniform vec4 uAshfoxSnowMaterial;',
  '#define ASHFOX_SNOW_ALBEDO uAshfoxSnowMaterial.rgb',
  '#define ASHFOX_SNOW_ROUGHNESS uAshfoxSnowMaterial.a',
  `#define ASHFOX_WET_FLOOR ${fmtFloat(WETNESS_TUNING.wetRoughnessFloor)}`,
].join('\n');
const WEATHER_PARS = `${SNOW_DEFINES}\n${AERIAL_SECTIONS.weather_pars!}`;
export const WORLD_AERIAL_FRAG_PARS = `${waterMedium}${fog}${SHARED_SURFACE_FILM}\n${WEATHER_PARS}\n${AERIAL_SECTIONS.room_lookup!}\n${AERIAL_SECTIONS.frag_pars!}`;
// r185 samples the same view integral for each direct light and both indirect
// lobes. The coat has a separate normal and retains its own EnvironmentBRDF.
const terrainLighting = THREE.ShaderChunk.lights_physical_pars_fragment
  .replace(/vec2 dfgV = texture2D\( dfgLUT, [^;]+;/u, 'vec2 dfgV = ashfoxViewDfg;')
  .replace(
    /(#endif\s+)float dotNV = [^;]+;\s+vec2 fab = texture2D\( dfgLUT, [^;]+;/u,
    '$1vec2 fab = ashfoxViewDfg;',
  )
  .replace(
    /(computeMultiscattering\w*\( geometryNormal, geometryViewDir, material\.diffuseColor,)/gu,
    'if (material.metalness > 0.0) $1',
  );

// Replace r185's additive geometric estimate for the base lobe. Derivatives
// must run before per-fragment cutouts and after every normal edit.
const physicalSurface = THREE.ShaderChunk.lights_physical_fragment
  .replace(
    /vec3 dxy =[\s\S]*?material\.roughness = min\( material\.roughness, 1\.0 \);/u,
    'material.roughness = ashfoxSurface.roughness;',
  )
  .replace(
    'material.clearcoatRoughness += geometryRoughness;',
    'material.clearcoatRoughness = ashfoxLobe(material.clearcoatRoughness, ashfoxSurface.kernel);',
  );

function closePhysicalSurface(source: string, weather = '') {
  const anchor = '#include <lights_physical_fragment>';
  if (!source.includes(anchor)) return source.replace('// @ashfox:weather', () => weather);
  const alpha = source.includes(WORLD_FLORA_FADE_FRAG_BODY)
    ? WORLD_FLORA_FADE_FRAG_BODY
    : '#include <alphatest_fragment>';
  return source
    .replace('#include <clipping_planes_fragment>', '')
    .replace(alpha, '')
    .replace('#include <alphahash_fragment>', '')
    .replace(
      anchor,
      () => `${weather || '// @ashfox:weather'}
AshfoxSurface ashfoxSurface = finalizeSurface(normal, roughnessFactor);
normal = ashfoxSurface.normal;
#include <clipping_planes_fragment>
${alpha}
#include <alphahash_fragment>
${physicalSurface}`,
    );
}

const closed = new Map<string, string>();
function closeWorldSurface(source: string) {
  let out = closed.get(source);
  if (out === undefined) closed.set(source, (out = closeWorld(source)));
  return out;
}
function closeWorld(source: string) {
  const weather = AERIAL_SECTIONS.wetness_body! + '\n' + AERIAL_SECTIONS.surface_weather!;
  return closePhysicalSurface(source, weather).replace(
    '#include <lights_fragment_begin>',
    `${AERIAL_SECTIONS.film_specular!}\n#include <lights_fragment_begin>`,
  );
}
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
const terrains = new Map<string, ThreeShaderSources>();
export function patchThreeTerrainArrayShaderSource(
  ...args: Parameters<typeof patchTerrainSource>
): ThreeShaderSources {
  const key = JSON.stringify(args);
  let out = terrains.get(key);
  if (!out) terrains.set(key, (out = patchTerrainSource(...args)));
  return out;
}
function patchTerrainSource(
  vertexShader: string,
  fragmentShader: string,
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
  quality: LookQualitySpec = STOCK_QUALITY.balanced,
  families: readonly SurfaceFamily[] = [],
  layers?: number,
): ThreeShaderSources {
  const edges =
    terrainEdgeHeader(quality, families) +
    (layers ? '#define ASHFOX_ATLAS_COUNT ' + layers + '\n' : '');
  const atlas = layers ? ATLAS_SECTIONS.atlas_surface! : '';
  const vertPars = edges + regionalNormal + POM_SECTIONS.arr_vert_pars!;
  const screen = fragmentShader.includes('// @ashfox:surface-inputs');
  const header =
    edges + buildPomTuningHeader(waterTuning, screen ? { ...quality, pomShadowSteps: 0 } : quality);
  const fragPars = `${atlas}\n${POM_SECTIONS.arr_frag_pars!}\n${ATLAS_SECTIONS.pom_shared!}\n${POM_SECTIONS.terrain_surface!}\n${worldEdgesGlsl}`;
  const fragSetup =
    quality.pomSteps > 0
      ? POM_SECTIONS.arr_frag_setup!
      : POM_SECTIONS.arr_frag_setup!.replace(
          /\/\/ @ashfox:frag-depth-start[\s\S]*?\/\/ @ashfox:frag-depth-end\n?/u,
          '',
        );
  if (screen) {
    return {
      vertexShader: vertexShader
        .replace('// @ashfox:surface-vertex', POM_SECTIONS.arr_vert_body!)
        .replace('// @ashfox:surface-varyings', edges + POM_SECTIONS.arr_vert_pars!),
      fragmentShader: fragmentShader
        .replace('// @ashfox:surface-pars', header + '\n' + fragPars)
        .replace(
          '// @ashfox:surface-inputs',
          [
            fragSetup,
            POM_SECTIONS.arr_rough_frag,
            POM_SECTIONS.arr_metal_frag,
            POM_SECTIONS.arr_norm_begin_frag,
            POM_SECTIONS.arr_norm_frag,
          ].join('\n'),
        ),
    };
  }
  return {
    vertexShader: vertexShader
      .replace('#include <common>', `#include <common>\n${vertPars}`)
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
objectNormal = ashfoxNormal(objectNormal);`,
      )
      .replace(
        '#include <shadowmap_vertex>',
        `#ifdef ASHFOX_INSTANCE_AXIS_BIAS
bool ashfoxAxisBias = normal.x >= 8.0;
#ifndef ASHFOX_POM_BEYOND_FADE
ashfoxAxisBias = ashfoxAxisBias && !uAshfoxOpenAir;
#endif
${arrayShadowVertex}
#else
#include <shadowmap_vertex>
#endif`,
      )
      .replace('#include <worldpos_vertex>', POM_SECTIONS.arr_vert_body!),
    fragmentShader: closePhysicalSurface(
      fragmentShader
        .replace(
          layers ? '#include <roughnessmap_pars_fragment>' : '#include <common>',
          (include) => include + '\n' + fragPars,
        )
        .replace('#include <common>', (include) => `${include}\n${header}\n${SHARED_SURFACE_FILM}`)
        .replace('#include <logdepthbuf_fragment>', fragSetup)
        .replace('#include <map_fragment>', POM_SECTIONS.arr_map_frag!)
        .replace('#include <roughnessmap_fragment>', POM_SECTIONS.arr_rough_frag!)
        .replace('#include <metalnessmap_fragment>', POM_SECTIONS.arr_metal_frag!)
        .replace('#include <normal_fragment_begin>', POM_SECTIONS.arr_norm_begin_frag!)
        .replace('#include <normal_fragment_maps>', POM_SECTIONS.arr_norm_frag!)
        .replace(
          '#include <lights_physical_pars_fragment>',
          POM_SECTIONS.arr_direct_pars!.replace(
            '#include <lights_physical_pars_fragment>',
            () => terrainLighting,
          ),
        )
        .replace('#include <lights_physical_fragment>', POM_SECTIONS.arr_physical_frag!)
        .replace('#include <opaque_fragment>', POM_SECTIONS.arr_coat_frag!)
        .replace('#include <aomap_fragment>', POM_SECTIONS.arr_ao_frag!)
        .replace('#include <emissivemap_fragment>', POM_SECTIONS.arr_emissive_frag!),
    ),
  };
}

function patchAtlasPom(
  vertexShader: string,
  fragmentShader: string,
  water: WaterTuningSpec,
  quality: LookQualitySpec,
  layers?: number,
  families?: readonly SurfaceFamily[],
): ThreeShaderSources {
  if (layers)
    return patchThreeTerrainArrayShaderSource(
      vertexShader,
      fragmentShader,
      water,
      quality,
      families,
      layers,
    );
  const attribute = POM_BOUNDS_ATTRIBUTE.toLowerCase();
  const screen = fragmentShader.includes('// @ashfox:atlas-setup');
  const tuning = buildPomTuningHeader(water, screen ? { ...quality, pomShadowSteps: 0 } : quality);
  const header = [
    '#define ASHFOX_ATLAS_POM',
    ATLAS_SECTIONS.atlas_pars,
    ATLAS_SECTIONS.pom_shared,
  ].join('\n');
  const bounds = 'attribute vec4 ' + attribute + ';\nflat varying vec4 vAshfoxBounds;';
  if (screen) {
    return {
      vertexShader: vertexShader
        .replace('// @ashfox:surface-varyings', bounds)
        .replace('// @ashfox:surface-vertex', 'vAshfoxBounds = ' + attribute + ';'),
      fragmentShader: fragmentShader
        .replace('// @ashfox:surface-pars', tuning + '\n' + header)
        .replace('// @ashfox:atlas-setup', ATLAS_SECTIONS.atlas_setup!),
    };
  }
  return {
    vertexShader: vertexShader
      .replace('#include <common>', '#include <common>\n' + bounds)
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvAshfoxBounds = ' + attribute + ';'),
    fragmentShader: closePhysicalSurface(fragmentShader)
      .replace(
        '#include <lights_physical_pars_fragment>',
        tuning + '\n' + SHARED_SURFACE_FILM + '\n' + POM_SECTIONS.arr_direct_pars!,
      )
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

const WORLD_SKY_FRAG_WITH_CLOUDS = worldSkyFragGlsl.replace(
  '// @section clouds',
  `// @section clouds\n${cloudDensityGlsl}`,
);
const SHADOW_BAKE_PCSS_WITH_CLOUDS = SHADOW_BAKE_SECTIONS.pcss_pars!.replace(
  '#if defined( USE_SHADOWMAP ) && defined( ASHFOX_CSM_PCSS )',
  `#if defined( USE_SHADOWMAP ) && defined( ASHFOX_CSM_PCSS )\n${cloudDensityGlsl}`,
);

/** r185 GLSL program wrappers around the shader-core generated blocks, plus their tuning headers. */
export const THREE_V185_SHADERS: ThreeShaderBridge = Object.freeze({
  cards: cardsGlsl,
  crowdSkin: crowdSkinGlsl,
  worldSkyVert: worldSkyVertGlsl,
  worldSkyFrag: waterMedium + WORLD_SKY_FRAG_WITH_CLOUDS,
  worldWaterVert: regionalNormal + worldWaterVertGlsl,
  worldWaterFrag: waterMedium + fog + cloudDensityGlsl + '\n' + worldWaterFragGlsl,
  effectVert,
  effectFrag: waterMedium + effectFrag,
  worldParticlesVert: worldParticlesVertGlsl,
  worldParticlesFrag: waterMedium + worldParticlesFragGlsl,
  worldWeatherVert: worldWeatherVertGlsl,
  worldWeatherFrag: waterMedium + worldWeatherFragGlsl,
  patchScatterGrid,
  aerial: Object.freeze({
    waterMedium,
    surfaceFilm: SHARED_SURFACE_FILM,
    vertPars: WORLD_AERIAL_VERT_PARS,
    vertBody: WORLD_AERIAL_VERT_BODY,
    fragPars: WORLD_AERIAL_FRAG_PARS,
    weather: AERIAL_SECTIONS.surface_weather!,
    weatherPars: WEATHER_PARS,
    closeWorldSurface,
    lightsBody: WORLD_AERIAL_LIGHTS_BODY,
    fragBody: WORLD_AERIAL_FRAG_BODY,
  }),
  flora: Object.freeze({
    patchMap: patchFoliageMap,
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
    pcssPars: SHADOW_BAKE_PCSS_WITH_CLOUDS,
    bakeVertPars: SHADOW_BAKE_SECTIONS.bake_vert_pars!,
    bakeVertBody: SHADOW_BAKE_SECTIONS.bake_vert_body!.replaceAll(
      'ASHFOX_TINT_BITS',
      String(WORLD_FACE_EDGE.tintBits),
    ),
    bakeFragPars: SHADOW_BAKE_SECTIONS.bake_frag_pars!,
    bakeFragBody: SHADOW_BAKE_SECTIONS.bake_frag_body!,
  }),
  waterHeader: buildWaterTuningHeader,
  particlesHeader: buildParticlesTuningHeader,
  lightBakeHeader: buildLightBakeHeader,
  patchAtlasPom,
  patchTerrainArray: patchThreeTerrainArrayShaderSource,
});
