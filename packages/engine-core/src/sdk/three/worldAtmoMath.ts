import { WORLD_ATMO_TUNING } from '../../settings';

export interface WorldAtmoStageInput {
  readonly stage?: string;
  readonly skyColor?: string;
  readonly horizonColor?: string;
  readonly fogColor?: string;
  readonly fogDensity?: number;
  readonly ambientRgb?: readonly [number, number, number];
  readonly sunAzimuthDeg?: number;
  readonly sunElevationDeg?: number;
}

export interface WorldAtmoStateInput {
  readonly defaultStage?: string;
  readonly timeStages?: readonly WorldAtmoStageInput[];
}

export interface ResolvedWorldAtmoStage {
  readonly stage: string;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: readonly [number, number, number];
  readonly sunAzimuthDeg: number;
  readonly sunElevationDeg: number;
  readonly cloudCoverage: number;
}

export interface ComputedWorldSunParams {
  readonly daylight: number;
  readonly warmth: number;
  readonly sunDir: readonly [number, number, number];
  readonly lightDir: readonly [number, number, number];
  readonly sunHex: string;
  readonly sunIntensity: number;
  readonly hemiIntensity: number;
}

export const WORLD_FLORA_VERT_PARS = [
  '#ifndef USE_UV1',
  'attribute vec2 uv1;',
  '#endif',
  'uniform float uFloraTime;',
  'uniform float uFloraAmp;',
  'uniform float uFloraFreq;',
].join('\n');

export const WORLD_FLORA_VERT_BODY = [
  '#include <begin_vertex>',
  'float tSway = uv1.y;',
  'if (tSway > 0.0) {',
  '  float hPacked = floor(uv1.x);',
  '  float phase01 = uv1.x - hPacked;',
  '  float bladeH = max(0.15, hPacked * 0.015625);',
  '  #ifdef USE_INSTANCING',
  '    mat4 floraM = modelMatrix * instanceMatrix;',
  '  #else',
  '    mat4 floraM = modelMatrix;',
  '  #endif',
  '  float instPhase = fract(floraM[3].x * 0.11 + floraM[3].z * 0.08);',
  '  float rootPhase = fract(phase01 + instPhase) * 6.2831853;',
  '  float tWind = uFloraTime * uFloraFreq;',
  '  float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));',
  '  float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);',
  '  float bendW = tSway * tSway;',
  '  float yArm = bladeH * tSway;',
  '  vec2 rawDisp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (uFloraAmp * bladeH * bendW);',
  '  float maxHoriz = 0.34 * yArm;',
  '  float rawLen = length(rawDisp);',
  '  vec2 dispXZ = rawDisp * (maxHoriz / (maxHoriz + rawLen));',
  '  float dyWorld = -yArm + sqrt(max(0.0, yArm * yArm - dot(dispXZ, dispXZ)));',
  '  vec3 worldDisp = vec3(dispXZ.x, dyWorld, dispXZ.y);',
  '  vec3 c0 = floraM[0].xyz;',
  '  vec3 c1 = floraM[1].xyz;',
  '  vec3 c2 = floraM[2].xyz;',
  '  transformed += vec3(',
  '    dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),',
  '    dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),',
  '    dot(worldDisp, c2) / max(1e-8, dot(c2, c2))',
  '  );',
  '}',
].join('\n');

export const WORLD_FLORA_FADE_VERT_PARS = 'varying float vAshfoxFloraFade;';

export const WORLD_FLORA_FADE_VERT_BODY = [
  'vec4 ashfoxFloraMv = vec4(transformed, 1.0);',
  '#ifdef USE_INSTANCING',
  'ashfoxFloraMv = instanceMatrix * ashfoxFloraMv;',
  '#endif',
  'float ashfoxFloraDist = length((modelViewMatrix * ashfoxFloraMv).xyz);',
  'vAshfoxFloraFade = 1.0 - smoothstep(76.0, 96.0, ashfoxFloraDist);',
].join('\n');

export const WORLD_FLORA_FADE_FRAG_PARS = 'varying float vAshfoxFloraFade;';

export const WORLD_FLORA_FADE_FRAG_BODY = [
  'if (vAshfoxFloraFade <= 0.002) discard;',
  'if (vAshfoxFloraFade < 0.999) {',
  '  float ashfoxDither = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);',
  '  if (vAshfoxFloraFade <= ashfoxDither) discard;',
  '  diffuseColor.a *= vAshfoxFloraFade;',
  '}',
  '#include <alphatest_fragment>',
].join('\n');

export const WORLD_FOLIAGE_NORM_FRAG = [
  'float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;',
  '#ifdef FLAT_SHADED',
  '\tvec3 fdx = dFdx( vViewPosition );',
  '\tvec3 fdy = dFdy( vViewPosition );',
  '\tvec3 normal = normalize( cross( fdx, fdy ) );',
  '#else',
  '\tvec3 normal = normalize( vNormal );',
  '#endif',
  '#if defined( USE_NORMALMAP_TANGENTSPACE ) || defined( USE_CLEARCOAT_NORMALMAP ) || defined( USE_ANISOTROPY )',
  '\t#ifdef USE_TANGENT',
  '\t\tmat3 tbn = mat3( normalize( vTangent ), normalize( vBitangent ), normal );',
  '\t#else',
  '\t\tmat3 tbn = getTangentFrame( - vViewPosition, normal,',
  '\t\t#if defined( USE_NORMALMAP )',
  '\t\t\tvNormalMapUv',
  '\t\t#elif defined( USE_CLEARCOAT_NORMALMAP )',
  '\t\t\tvClearcoatNormalMapUv',
  '\t\t#else',
  '\t\t\tvUv',
  '\t\t#endif',
  '\t\t);',
  '\t#endif',
  '#endif',
  '#ifdef USE_CLEARCOAT_NORMALMAP',
  '\t#ifdef USE_TANGENT',
  '\t\tmat3 tbn2 = mat3( normalize( vTangent ), normalize( vBitangent ), normal );',
  '\t#else',
  '\t\tmat3 tbn2 = getTangentFrame( - vViewPosition, normal, vClearcoatNormalMapUv );',
  '\t#endif',
  '#endif',
  'vec3 nonPerturbedNormal = normal;',
].join('\n');

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const degToRad = (deg: number): number => (deg * Math.PI) / 180;

const parseHexBytes = (hex: string): readonly [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1]!, 16) : 0xffffff;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

const toHex = (r: number, g: number, b: number): string =>
  `#${[r, g, b]
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

const mixSrgbHex = (a: string, b: string, t: number): string => {
  const pa = parseHexBytes(a);
  const pb = parseHexBytes(b);
  const k = clamp01(t);
  return toHex(lerp(pa[0], pb[0], k), lerp(pa[1], pb[1], k), lerp(pa[2], pb[2], k));
};

/**
 * Resolves the canonical world stage directly from authored `worldState` with zero
 * viewer-only overrides or preview hacks.
 */
export const resolveWorldAtmoStage = (
  worldState?: WorldAtmoStateInput | null,
  stageName?: string,
): ResolvedWorldAtmoStage => {
  const T = WORLD_ATMO_TUNING;
  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];
  const named = (name?: string) => (name ? stages.find((s) => s.stage === name) : undefined);
  const s = named(stageName) ?? named(worldState?.defaultStage) ?? named('noon') ?? stages[0];
  const skyColor = s?.skyColor || T.fallbackSkyColor;
  const horizonColor = s?.horizonColor || T.fallbackHorizonColor;
  const rawFog = s?.fogColor || T.fallbackFogColor;
  const fogColor = mixSrgbHex(rawFog, horizonColor, 0.32);
  const amb = s?.ambientRgb ?? T.fallbackAmbientRgb;
  return {
    stage: s?.stage || worldState?.defaultStage || 'noon',
    skyColor,
    horizonColor,
    fogColor,
    fogDensity: typeof s?.fogDensity === 'number' ? s.fogDensity : T.fallbackFogDensity,
    ambientRgb: [amb[0] ?? 0.88, amb[1] ?? 0.91, amb[2] ?? 0.96],
    sunAzimuthDeg: typeof s?.sunAzimuthDeg === 'number' ? s.sunAzimuthDeg : T.fallbackSunAzimuthDeg,
    sunElevationDeg:
      typeof s?.sunElevationDeg === 'number' ? s.sunElevationDeg : T.fallbackSunElevationDeg,
    cloudCoverage: T.cloudCoverage,
  };
};

const dirFromAngles = (azDeg: number, elDeg: number): readonly [number, number, number] => {
  const az = degToRad(azDeg);
  const el = degToRad(elDeg);
  const cosEl = Math.cos(el);
  const x = Math.sin(az) * cosEl;
  const y = Math.sin(el);
  const z = Math.cos(az) * cosEl;
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
};

/** Computes solar vectors, golden-hour warmth, and GI fill intensities from a stage. */
export const computeWorldSunParams = (stage: ResolvedWorldAtmoStage): ComputedWorldSunParams => {
  const T = WORLD_ATMO_TUNING;
  const daylight = clamp01((stage.sunElevationDeg + 6) / 24);
  const lightEl =
    stage.sunElevationDeg >= 0 ? stage.sunElevationDeg : Math.max(18, -stage.sunElevationDeg + 10);
  const warmth = 1 - clamp01((lightEl - 12) / 42);
  let sunHex = mixSrgbHex('#fff5e4', '#ffba73', warmth * 0.72);
  if (daylight < 1) sunHex = mixSrgbHex('#9ab0e6', sunHex, daylight);
  const [ax, ay, az] = stage.ambientRgb;
  const ambLuma = clamp01(0.2126 * ax + 0.7152 * ay + 0.0722 * az);
  return {
    daylight,
    warmth,
    sunDir: dirFromAngles(stage.sunAzimuthDeg, stage.sunElevationDeg),
    lightDir: dirFromAngles(stage.sunAzimuthDeg, lightEl),
    sunHex,
    sunIntensity: lerp(T.sunNightIntensity, T.sunDayIntensity + (1 - warmth) * 0.45, daylight),
    hemiIntensity:
      lerp(T.hemiNightIntensity, T.hemiDayIntensity, daylight) * (0.72 + 0.32 * ambLuma),
  };
};

/** Computes effective exponential fog density from authored density and weather multiplier. */
export const computeWorldFogDensity = (
  _worldSize: number,
  fogDensity: number,
  weatherMultiplier = 1,
): number => Math.max(0, fogDensity) * Math.max(0.1, weatherMultiplier);
