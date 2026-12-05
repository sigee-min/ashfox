import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;

/**
 * Distance-faded Parallax Occlusion Mapping (0–18m smooth fade-out) shader chunks
 * for Three.js `MeshStandardMaterial` surfaces carrying a height map (`heightPng`).
 * Materials without a height map never receive this injection.
 */
export const WORLD_POM_FRAG_PARS = /* glsl */ `
uniform sampler2D uAshfoxHeightMap;
uniform float uAshfoxHasHeightMap;
uniform float uAshfoxPomScale;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;

vec2 ashfoxComputePomUv(vec2 baseUv, vec3 viewVec, vec3 viewN) {
#ifdef ASHFOX_NO_POM
  return baseUv;
#else
  if (uAshfoxHasHeightMap < 0.5 || uAshfoxPomScale <= 0.0001) return baseUv;
  float dist = length(viewVec);
  float fade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, dist);
  if (fade <= 0.002) return baseUv;
  vec3 dp1 = dFdx(-viewVec);
  vec3 dp2 = dFdy(-viewVec);
  vec2 duv1 = dFdx(baseUv);
  vec2 duv2 = dFdy(baseUv);
  vec3 dp2perp = cross(dp2, viewN);
  vec3 dp1perp = cross(viewN, dp1);
  vec3 tanU = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 tanV = dp2perp * duv1.y + dp1perp * duv2.y;
  float maxLenSq = max(dot(tanU, tanU), dot(tanV, tanV));
  if (maxLenSq <= 1e-10) return baseUv;
  float invMax = inversesqrt(maxLenSq);
  vec3 V = normalize(viewVec);
  vec3 tView = vec3(
    dot(V, tanU * invMax),
    dot(V, tanV * invMax),
    max(abs(dot(V, viewN)), 0.25)
  );
  float numLayers = mix(4.0, 10.0, 1.0 - clamp(abs(dot(V, viewN)), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  float scale = uAshfoxPomScale * fade;
  vec2 deltaUv = ((tView.xy / tView.z) * scale) / numLayers;
  vec2 curUv = baseUv;
  float curH = 1.0 - texture2D(uAshfoxHeightMap, curUv).r;
  for (int i = 0; i < 10; i++) {
    if (float(i) >= numLayers || curLayer >= curH) break;
    curUv -= deltaUv;
    curLayer += layerDepth;
    curH = 1.0 - texture2D(uAshfoxHeightMap, curUv).r;
  }
  vec2 prevUv = curUv + deltaUv;
  float afterH = curH - curLayer;
  float beforeH = (1.0 - texture2D(uAshfoxHeightMap, prevUv).r) - (curLayer - layerDepth);
  float denom = beforeH - afterH;
  float weight = clamp(-afterH / max(denom, 0.0001), 0.0, 1.0);
  vec2 finalUv = mix(curUv, prevUv, weight);
  return baseUv + clamp(finalUv - baseUv, vec2(-0.02), vec2(0.02));
#endif
}
`.trim();

export const WORLD_POM_FRAG_SETUP = /* glsl */ `
#include <logdepthbuf_fragment>
vec2 ashfoxPomBaseUv = vec2(0.0);
#ifdef USE_MAP
  ashfoxPomBaseUv = vMapUv;
#elif defined(USE_NORMALMAP)
  ashfoxPomBaseUv = vNormalMapUv;
#elif defined(USE_UV)
  ashfoxPomBaseUv = vUv;
#endif
#ifdef FLAT_SHADED
  vec3 ashfoxPomN = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
#else
  vec3 ashfoxPomN = normalize(vNormal);
#endif
vec2 ashfoxPomUv = ashfoxComputePomUv(ashfoxPomBaseUv, vViewPosition, ashfoxPomN);
`.trim();

/** Injects distance-faded POM (`0-18m`) GLSL into a compiled Three.js `MeshStandardMaterial` shader. */
export const patchThreePomShaderSource = (fragmentShader: string): string => {
  const withPars = fragmentShader.replace(
    '#include <common>',
    `#include <common>\n${WORLD_POM_FRAG_PARS}`,
  );
  const withSetup = withPars.replace('#include <logdepthbuf_fragment>', WORLD_POM_FRAG_SETUP);
  return withSetup
    .replace('#include <map_fragment>', THREE_POM_MAP_FRAGMENT)
    .replace('#include <roughnessmap_fragment>', THREE_POM_ROUGHNESS_FRAGMENT)
    .replace('#include <metalnessmap_fragment>', THREE_POM_METALNESS_FRAGMENT)
    .replace('#include <normal_fragment_maps>', THREE_POM_NORMAL_FRAGMENT);
};

const THREE_POM_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, ashfoxPomUv );
  #ifdef DECODE_VIDEO_TEXTURE
    sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif
`.trim();

const THREE_POM_ROUGHNESS_FRAGMENT = /* glsl */ `
float roughnessFactor = roughness;
#ifdef USE_ROUGHNESSMAP
  vec4 texelRoughness = texture2D( roughnessMap, ashfoxPomUv );
  roughnessFactor *= texelRoughness.g;
#endif
`.trim();

const THREE_POM_METALNESS_FRAGMENT = /* glsl */ `
float metalnessFactor = metalness;
#ifdef USE_METALNESSMAP
  vec4 texelMetalness = texture2D( metalnessMap, ashfoxPomUv );
  metalnessFactor *= texelMetalness.b;
#endif
`.trim();

const THREE_POM_NORMAL_FRAGMENT = /* glsl */ `
#ifdef USE_NORMALMAP_OBJECTSPACE
  normal = texture2D( normalMap, ashfoxPomUv ).xyz * 2.0 - 1.0;
  #ifdef FLIP_SIDED
    normal = - normal;
  #endif
  #ifdef DOUBLE_SIDED
    normal = normal * faceDirection;
  #endif
  normal = normalize( normalMatrix * normal );
#elif defined( USE_NORMALMAP_TANGENTSPACE )
  vec3 mapN = texture2D( normalMap, ashfoxPomUv ).xyz * 2.0 - 1.0;
  #if defined( USE_PACKED_NORMALMAP )
    mapN = vec3( mapN.xy, sqrt( saturate( 1.0 - dot( mapN.xy, mapN.xy ) ) ) );
  #endif
  mapN.xy *= normalScale;
  normal = normalize( tbn * mapN );
#elif defined( USE_BUMPMAP )
  normal = perturbNormalArb( - vViewPosition, normal, dHdxy_fwd(), faceDirection );
#endif
`.trim();

const WORLD_TERRAIN_ARRAY_VERT_PARS = /* glsl */ `
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv1;
`.trim();

const WORLD_TERRAIN_ARRAY_VERT_BODY = /* glsl */ `
#include <worldpos_vertex>
vec4 ashfoxArrWp = vec4( transformed, 1.0 );
#ifdef USE_BATCHING
  ashfoxArrWp = batchingMatrix * ashfoxArrWp;
#endif
#ifdef USE_INSTANCING
  ashfoxArrWp = instanceMatrix * ashfoxArrWp;
#endif
ashfoxArrWp = modelMatrix * ashfoxArrWp;
vAshfoxWorldPos = ashfoxArrWp.xyz;
vec3 ashfoxArrWn = objectNormal;
#ifdef USE_INSTANCING
  ashfoxArrWn = mat3( instanceMatrix ) * ashfoxArrWn;
#endif
vAshfoxWorldNormal = normalize( mat3( modelMatrix ) * ashfoxArrWn );
#ifdef USE_UV1
  vAshfoxTerrainUv1 = uv1;
#elif defined( USE_AOMAP )
  vAshfoxTerrainUv1 = vAoMapUv;
#else
  vAshfoxTerrainUv1 = vec2( 1.0, 0.0 );
#endif
`.trim();

const WORLD_TERRAIN_ARRAY_FRAG_PARS = /* glsl */ `
uniform highp sampler2DArray uAshfoxTerrainBaseArr;
uniform highp sampler2DArray uAshfoxTerrainOrmhArr;
uniform highp sampler2DArray uAshfoxTerrainNormArr;
uniform float uAshfoxHasOrmhArr;
uniform float uAshfoxHasNormArr;
uniform float uAshfoxHasOrient;
uniform float uAshfoxLayerOrient[64];
uniform float uAshfoxPomScale;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;
uniform vec2 uAshfoxMacroScales;
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv1;

float ashfoxCellHash(vec2 c) {
  return fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453123);
}

float ashfoxSmoothNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(ashfoxCellHash(i), ashfoxCellHash(i + vec2(1.0, 0.0)), u.x),
    mix(ashfoxCellHash(i + vec2(0.0, 1.0)), ashfoxCellHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

mat2 ashfoxCellDihedral(vec2 cell) {
  int idx = int(floor(ashfoxCellHash(cell) * 8.0)) & 7;
  bool flip = (idx & 4) != 0;
  int rot = idx & 3;
  mat2 r = mat2(1.0, 0.0, 0.0, 1.0);
  if (rot == 1) r = mat2(0.0, -1.0, 1.0, 0.0);
  else if (rot == 2) r = mat2(-1.0, 0.0, 0.0, -1.0);
  else if (rot == 3) r = mat2(0.0, 1.0, -1.0, 0.0);
  return flip ? r * mat2(-1.0, 0.0, 0.0, 1.0) : r;
}

vec2 ashfoxOrientLocalUv(vec2 uv, vec2 cell, mat2 rotMat, bool doOrient) {
  vec2 local = uv - cell;
  if (!doOrient) return local;
  return rotMat * (local - 0.5) + 0.5;
}

vec2 ashfoxTerrainPomUv(
  vec2 baseUv,
  vec2 ddx,
  vec2 ddy,
  vec3 viewVec,
  vec3 viewN,
  float layer,
  vec2 cell,
  mat2 rotMat,
  bool doOrient
) {
#ifdef ASHFOX_NO_POM
  return baseUv;
#else
  if (uAshfoxHasOrmhArr < 0.5 || uAshfoxPomScale <= 0.0001) return baseUv;
  float dist = length(viewVec);
  float fade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, dist);
  if (fade <= 0.002) return baseUv;
  vec3 dp1 = dFdx(-viewVec);
  vec3 dp2 = dFdy(-viewVec);
  vec3 dp2perp = cross(dp2, viewN);
  vec3 dp1perp = cross(viewN, dp1);
  vec3 tanU = dp2perp * ddx.x + dp1perp * ddy.x;
  vec3 tanV = dp2perp * ddx.y + dp1perp * ddy.y;
  float maxLenSq = max(dot(tanU, tanU), dot(tanV, tanV));
  if (maxLenSq <= 1e-10) return baseUv;
  float invMax = inversesqrt(maxLenSq);
  vec3 V = normalize(viewVec);
  vec3 tView = vec3(dot(V, tanU * invMax), dot(V, tanV * invMax), max(abs(dot(V, viewN)), 0.25));
  float numLayers = mix(4.0, 10.0, 1.0 - clamp(abs(dot(V, viewN)), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  vec2 deltaUv = ((tView.xy / tView.z) * (uAshfoxPomScale * fade)) / numLayers;
  vec2 rDdx = doOrient ? rotMat * ddx : ddx;
  vec2 rDdy = doOrient ? rotMat * ddy : ddy;
  vec2 curUv = baseUv;
  float curH = 1.0 - textureGrad(uAshfoxTerrainOrmhArr, vec3(ashfoxOrientLocalUv(curUv, cell, rotMat, doOrient), layer), rDdx, rDdy).a;
  for (int i = 0; i < 10; i++) {
    if (float(i) >= numLayers || curLayer >= curH) break;
    curUv -= deltaUv;
    curLayer += layerDepth;
    curH = 1.0 - textureGrad(uAshfoxTerrainOrmhArr, vec3(ashfoxOrientLocalUv(curUv, cell, rotMat, doOrient), layer), rDdx, rDdy).a;
  }
  vec2 prevUv = curUv + deltaUv;
  float afterH = curH - curLayer;
  float beforeH = (1.0 - textureGrad(uAshfoxTerrainOrmhArr, vec3(ashfoxOrientLocalUv(prevUv, cell, rotMat, doOrient), layer), rDdx, rDdy).a) - (curLayer - layerDepth);
  float weight = clamp(-afterH / max(beforeH - afterH, 0.0001), 0.0, 1.0);
  vec2 finalUv = mix(curUv, prevUv, weight);
  return baseUv + clamp(finalUv - baseUv, vec2(-0.02), vec2(0.02));
#endif
}
`.trim();

const WORLD_TERRAIN_ARRAY_FRAG_SETUP = /* glsl */ `
#include <logdepthbuf_fragment>
vec2 ashfoxArrBaseUv = vec2(0.0);
#ifdef USE_MAP
  ashfoxArrBaseUv = vMapUv;
#elif defined(USE_NORMALMAP)
  ashfoxArrBaseUv = vNormalMapUv;
#elif defined(USE_UV)
  ashfoxArrBaseUv = vUv;
#endif
#ifdef FLAT_SHADED
  vec3 ashfoxArrN = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
#else
  vec3 ashfoxArrN = normalize(vNormal);
#endif
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, 63.0);
int ashfoxArrLayerI = int(ashfoxArrLayer);
bool ashfoxDoOrient = (uAshfoxHasOrient > 0.5) && (uAshfoxLayerOrient[ashfoxArrLayerI] > 0.5) && (abs(vAshfoxWorldNormal.y) > 0.6);
vec2 ashfoxCell = floor(ashfoxArrBaseUv + 1e-4);
mat2 ashfoxRotMat = ashfoxDoOrient ? ashfoxCellDihedral(ashfoxCell) : mat2(1.0, 0.0, 0.0, 1.0);
vec2 ashfoxDdx = dFdx(ashfoxArrBaseUv);
vec2 ashfoxDdy = dFdy(ashfoxArrBaseUv);
vec2 ashfoxPomUv = ashfoxTerrainPomUv(ashfoxArrBaseUv, ashfoxDdx, ashfoxDdy, vViewPosition, ashfoxArrN, ashfoxArrLayer, ashfoxCell, ashfoxRotMat, ashfoxDoOrient);
vec2 ashfoxSampleUv = ashfoxOrientLocalUv(ashfoxPomUv, ashfoxCell, ashfoxRotMat, ashfoxDoOrient);
vec2 ashfoxGradX = ashfoxDoOrient ? ashfoxRotMat * ashfoxDdx : ashfoxDdx;
vec2 ashfoxGradY = ashfoxDoOrient ? ashfoxRotMat * ashfoxDdy : ashfoxDdy;
vec4 ashfoxOrmh = uAshfoxHasOrmhArr > 0.5
  ? textureGrad(uAshfoxTerrainOrmhArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxGradX, ashfoxGradY)
  : vec4(1.0, 0.88, 0.0, 0.5);
float ashfoxMacro24 = ashfoxSmoothNoise(vAshfoxWorldPos.xz / max(uAshfoxMacroScales.x, 1.0) + vAshfoxWorldPos.y * 0.015) * 2.0 - 1.0;
float ashfoxMacro96 = ashfoxSmoothNoise(vAshfoxWorldPos.xz / max(uAshfoxMacroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
float ashfoxMacroVal = clamp(0.65 * ashfoxMacro24 + 0.35 * ashfoxMacro96, -1.0, 1.0);
`.trim();

const THREE_TERRAIN_ARRAY_MAP_FRAG = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxGradX, ashfoxGradY);
  vec3 ashfoxMacroTint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), ashfoxMacroVal * 0.5 + 0.5);
  sampledDiffuseColor.rgb *= (1.0 + 0.07 * ashfoxMacroVal) * ashfoxMacroTint;
  diffuseColor *= sampledDiffuseColor;
#endif
`.trim();

const THREE_TERRAIN_ARRAY_ROUGH_FRAG = /* glsl */ `
float roughnessFactor = roughness * ashfoxOrmh.g;
roughnessFactor = clamp(roughnessFactor * (1.0 - 0.06 * ashfoxMacroVal), 0.08, 0.98);
`.trim();

const THREE_TERRAIN_ARRAY_METAL_FRAG = /* glsl */ `
float metalnessFactor = metalness * ashfoxOrmh.b;
`.trim();

const THREE_TERRAIN_ARRAY_NORM_FRAG = /* glsl */ `
#ifdef USE_NORMALMAP_TANGENTSPACE
  vec3 mapN = (uAshfoxHasNormArr > 0.5
    ? textureGrad(uAshfoxTerrainNormArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxGradX, ashfoxGradY).xyz
    : vec3(0.5, 0.5, 1.0)) * 2.0 - 1.0;
  if (ashfoxDoOrient) mapN.xy = transpose(ashfoxRotMat) * mapN.xy;
  mapN.xy *= normalScale;
  normal = normalize( tbn * mapN );
#endif
`.trim();

const THREE_TERRAIN_ARRAY_AO_FRAG = /* glsl */ `
#include <aomap_fragment>
if (uAshfoxHasOrmhArr > 0.5) {
  reflectedLight.indirectDiffuse *= mix(1.0, ashfoxOrmh.r, 0.55);
}
`.trim();

/** Patches a Three.js `MeshStandardMaterial` vertex+fragment shader for hardware `sampler2DArray`. */
export const patchThreeTerrainArrayShaderSource = (
  vertexShader: string,
  fragmentShader: string,
): { readonly vertexShader: string; readonly fragmentShader: string } => ({
  vertexShader: vertexShader
    .replace('#include <common>', `#include <common>\n${WORLD_TERRAIN_ARRAY_VERT_PARS}`)
    .replace('#include <worldpos_vertex>', WORLD_TERRAIN_ARRAY_VERT_BODY),
  fragmentShader: fragmentShader
    .replace('#include <common>', `#include <common>\n${WORLD_TERRAIN_ARRAY_FRAG_PARS}`)
    .replace('#include <logdepthbuf_fragment>', WORLD_TERRAIN_ARRAY_FRAG_SETUP)
    .replace('#include <map_fragment>', THREE_TERRAIN_ARRAY_MAP_FRAG)
    .replace('#include <roughnessmap_fragment>', THREE_TERRAIN_ARRAY_ROUGH_FRAG)
    .replace('#include <metalnessmap_fragment>', THREE_TERRAIN_ARRAY_METAL_FRAG)
    .replace('#include <normal_fragment_maps>', THREE_TERRAIN_ARRAY_NORM_FRAG)
    .replace('#include <aomap_fragment>', THREE_TERRAIN_ARRAY_AO_FRAG),
});

export interface AshfoxTerrainArrayMeta {
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly orientableLayers: readonly number[];
  readonly lipLayers: readonly number[];
  readonly pomDepthM?: number;
  readonly macroScaleM?: readonly [number, number];
}

/** Slices a packed RGBA sheet (`cols*tilePx` × `rows*tilePx`) into stacked `Texture2DArray` bytes. */
export const sliceAtlasToArrayBuffer = (
  rgba: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  cols: number,
  tilePx: number,
  layerCount: number,
): Uint8Array => {
  const layerBytes = tilePx * tilePx * 4;
  const out = new Uint8Array(layerBytes * layerCount);
  const rowStride = srcW * 4;
  const tileRowBytes = tilePx * 4;
  for (let layer = 0; layer < layerCount; layer += 1) {
    const x0 = (layer % cols) * tilePx;
    const y0 = Math.floor(layer / cols) * tilePx;
    if (x0 + tilePx > srcW || y0 + tilePx > srcH) continue;
    const dstBase = layer * layerBytes;
    for (let py = 0; py < tilePx; py += 1) {
      const srcOff = (y0 + py) * rowStride + x0 * 4;
      out.set(rgba.subarray(srcOff, srcOff + tileRowBytes), dstBase + py * tileRowBytes);
    }
  }
  return out;
};

/** Builds a 64-entry orientation mask (`1` for rotatable ground tiles, `0` for cliffs/lips). */
export const buildTerrainOrientMask = (
  orientableLayers: readonly number[],
  lipLayers: readonly number[],
): number[] => {
  const mask = new Array<number>(64).fill(0);
  const lips = new Set(lipLayers);
  for (const idx of orientableLayers) {
    if (idx >= 0 && idx < 64 && !lips.has(idx)) mask[idx] = 1;
  }
  return mask;
};

export const THREE_WORLD_POM_HELPERS = [
  `const ASHFOX_POM_FRAG_PARS = ${JSON.stringify(WORLD_POM_FRAG_PARS)};`,
  `const ASHFOX_POM_FRAG_SETUP = ${JSON.stringify(WORLD_POM_FRAG_SETUP)};`,
  `const ASHFOX_POM_MAP_FRAG = ${JSON.stringify(THREE_POM_MAP_FRAGMENT)};`,
  `const ASHFOX_POM_ROUGH_FRAG = ${JSON.stringify(THREE_POM_ROUGHNESS_FRAGMENT)};`,
  `const ASHFOX_POM_METAL_FRAG = ${JSON.stringify(THREE_POM_METALNESS_FRAGMENT)};`,
  `const ASHFOX_POM_NORM_FRAG = ${JSON.stringify(THREE_POM_NORMAL_FRAGMENT)};`,
  `const ASHFOX_ARR_VERT_PARS = ${JSON.stringify(WORLD_TERRAIN_ARRAY_VERT_PARS)};`,
  `const ASHFOX_ARR_VERT_BODY = ${JSON.stringify(WORLD_TERRAIN_ARRAY_VERT_BODY)};`,
  `const ASHFOX_ARR_FRAG_PARS = ${JSON.stringify(WORLD_TERRAIN_ARRAY_FRAG_PARS)};`,
  `const ASHFOX_ARR_FRAG_SETUP = ${JSON.stringify(WORLD_TERRAIN_ARRAY_FRAG_SETUP)};`,
  `const ASHFOX_ARR_MAP_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_MAP_FRAG)};`,
  `const ASHFOX_ARR_ROUGH_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_ROUGH_FRAG)};`,
  `const ASHFOX_ARR_METAL_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_METAL_FRAG)};`,
  `const ASHFOX_ARR_NORM_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_NORM_FRAG)};`,
  `const ASHFOX_ARR_AO_FRAG = ${JSON.stringify(THREE_TERRAIN_ARRAY_AO_FRAG)};`,
  'interface AshfoxTerrainArrayMeta { readonly cols: number; readonly rows: number; readonly tilePx: number; readonly layerCount: number; readonly orientableLayers: readonly number[]; readonly lipLayers: readonly number[]; readonly pomDepthM?: number; readonly macroScaleM?: readonly [number, number]; }',
  'interface AshfoxTerrainArrayBundle { readonly base: THREE.DataArrayTexture; readonly ormh: THREE.DataArrayTexture | null; readonly normal: THREE.DataArrayTexture | null; readonly orientMask: number[]; readonly hasOrient: boolean; readonly macroScales: readonly [number, number]; }',
  'function extractAshfoxTexPixels(tex: THREE.Texture): { readonly data: Uint8Array | Uint8ClampedArray; readonly width: number; readonly height: number } | null {',
  '  const img = tex.image as (CanvasImageSource & { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number; naturalWidth?: number; naturalHeight?: number }) | undefined;',
  '  const w = img?.width || img?.naturalWidth || 0; const h = img?.height || img?.naturalHeight || 0;',
  '  if (!img || w <= 0 || h <= 0) return null;',
  '  if (img.data) return { data: img.data, width: w, height: h };',
  '  if (typeof document === "undefined") return null;',
  '  const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;',
  '  const ctx = canvas.getContext("2d"); if (!ctx) return null;',
  '  ctx.drawImage(img, 0, 0, w, h);',
  '  return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };',
  '}',
  'function buildAshfoxArrayTex(tex: THREE.Texture | null | undefined, meta: AshfoxTerrainArrayMeta, srgb: boolean, root?: THREE.Object3D | null): THREE.DataArrayTexture | null {',
  '  if (!tex) return null;',
  '  const ud = (root?.userData ?? {}) as { __ashfoxArrCache?: Map<string, THREE.DataArrayTexture> };',
  '  const cache = root ? (ud.__ashfoxArrCache ??= new Map<string, THREE.DataArrayTexture>()) : null;',
  '  const img = tex.image as { src?: string } | undefined;',
  '  const key = `${img?.src || tex.uuid}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}`;',
  '  const hit = cache?.get(key); if (hit) return hit;',
  '  const px = extractAshfoxTexPixels(tex); if (!px) return null;',
  '  const { cols, tilePx, layerCount } = meta; const layerBytes = tilePx * tilePx * 4;',
  '  const buf = new Uint8Array(layerBytes * layerCount); const rowStride = px.width * 4; const tileRow = tilePx * 4;',
  '  for (let l = 0; l < layerCount; l++) { const x0 = (l % cols) * tilePx; const y0 = Math.floor(l / cols) * tilePx; if (x0 + tilePx > px.width || y0 + tilePx > px.height) continue; const db = l * layerBytes; for (let y = 0; y < tilePx; y++) { const so = (y0 + y) * rowStride + x0 * 4; buf.set(px.data.subarray(so, so + tileRow), db + y * tileRow); } }',
  '  const arr = new THREE.DataArrayTexture(buf, tilePx, tilePx, layerCount);',
  '  arr.format = THREE.RGBAFormat; arr.type = THREE.UnsignedByteType; arr.wrapS = THREE.RepeatWrapping; arr.wrapT = THREE.RepeatWrapping;',
  '  arr.minFilter = THREE.LinearMipmapLinearFilter; arr.magFilter = THREE.LinearFilter; arr.generateMipmaps = true; arr.anisotropy = 16;',
  '  arr.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace; arr.needsUpdate = true;',
  '  cache?.set(key, arr); return arr;',
  '}',
  'function resolveAshfoxTerrainArray(std: THREE.MeshStandardMaterial, root?: THREE.Object3D | null): AshfoxTerrainArrayBundle | null {',
  '  const meta = (std.userData as { ashfoxTerrainArray?: AshfoxTerrainArrayMeta } | undefined)?.ashfoxTerrainArray;',
  '  if (!meta || !std.map) return null;',
  '  const base = buildAshfoxArrayTex(std.map, meta, true, root); if (!base) return null;',
  '  const ormh = buildAshfoxArrayTex(std.roughnessMap, meta, false, root);',
  '  const normal = buildAshfoxArrayTex(std.normalMap, meta, false, root);',
  '  const orientMask = new Array<number>(64).fill(0); const lips = new Set(meta.lipLayers ?? []);',
  '  for (const idx of meta.orientableLayers ?? []) { if (idx >= 0 && idx < 64 && !lips.has(idx)) orientMask[idx] = 1; }',
  '  const ms = meta.macroScaleM;',
  '  return { base, ormh, normal, orientMask, hasOrient: orientMask.some((v) => v > 0.5), macroScales: [ms?.[0] ?? 24, ms?.[1] ?? 96] };',
  '}',
  'function injectAshfoxTerrainArrayShader(shader: THREE.WebGLProgramParametersWithUniforms, b: AshfoxTerrainArrayBundle): void {',
  '  Object.assign(shader.uniforms, { uAshfoxTerrainBaseArr: { value: b.base }, uAshfoxTerrainOrmhArr: { value: b.ormh ?? b.base }, uAshfoxTerrainNormArr: { value: b.normal ?? b.base }, uAshfoxHasOrmhArr: { value: b.ormh ? 1 : 0 }, uAshfoxHasNormArr: { value: b.normal ? 1 : 0 }, uAshfoxHasOrient: { value: b.hasOrient ? 1 : 0 }, uAshfoxLayerOrient: { value: b.orientMask } });',
  `  shader.uniforms.uAshfoxPomScale = { value: ${f(T.pomHeightScale)} }; shader.uniforms.uAshfoxPomFadeStart = { value: ${f(T.pomFadeStartM)} }; shader.uniforms.uAshfoxPomFadeEnd = { value: ${f(T.pomFadeEndM)} };`,
  '  shader.uniforms.uAshfoxMacroScales = { value: new THREE.Vector2(b.macroScales[0], b.macroScales[1]) };',
  '  shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_ARR_VERT_PARS).replace("#include <worldpos_vertex>", ASHFOX_ARR_VERT_BODY);',
  '  shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_ARR_FRAG_PARS).replace("#include <logdepthbuf_fragment>", ASHFOX_ARR_FRAG_SETUP).replace("#include <map_fragment>", ASHFOX_ARR_MAP_FRAG).replace("#include <roughnessmap_fragment>", ASHFOX_ARR_ROUGH_FRAG).replace("#include <metalnessmap_fragment>", ASHFOX_ARR_METAL_FRAG).replace("#include <normal_fragment_maps>", ASHFOX_ARR_NORM_FRAG).replace("#include <aomap_fragment>", ASHFOX_ARR_AO_FRAG);',
  '}',
  'function resolveAshfoxHeightMap(std: THREE.MeshStandardMaterial, root?: THREE.Object3D | null): THREE.Texture | null {',
  '  const ud = std.userData as { ashfoxHeightMap?: THREE.Texture; heightPng?: THREE.Texture } | undefined;',
  '  if (ud?.ashfoxHeightMap instanceof THREE.Texture) return ud.ashfoxHeightMap;',
  '  if (ud?.heightPng instanceof THREE.Texture) return ud.heightPng;',
  '  if (std.displacementMap) return std.displacementMap;',
  '  if (std.bumpMap) return std.bumpMap;',
  '  const rootTex = (root?.userData as { terrainHeightMap?: THREE.Texture } | undefined)?.terrainHeightMap;',
  '  return rootTex instanceof THREE.Texture && /terrain/i.test(std.name) ? rootTex : null;',
  '}',
  'function injectAshfoxPomShader(shader: THREE.WebGLProgramParametersWithUniforms, heightTex: THREE.Texture): void {',
  `  Object.assign(shader.uniforms, { uAshfoxHeightMap: { value: heightTex }, uAshfoxHasHeightMap: { value: 1 }, uAshfoxPomScale: { value: ${f(T.pomHeightScale)} }, uAshfoxPomFadeStart: { value: ${f(T.pomFadeStartM)} }, uAshfoxPomFadeEnd: { value: ${f(T.pomFadeEndM)} } });`,
  '  shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_POM_FRAG_PARS).replace("#include <logdepthbuf_fragment>", ASHFOX_POM_FRAG_SETUP).replace("#include <map_fragment>", ASHFOX_POM_MAP_FRAG).replace("#include <roughnessmap_fragment>", ASHFOX_POM_ROUGH_FRAG).replace("#include <metalnessmap_fragment>", ASHFOX_POM_METAL_FRAG).replace("#include <normal_fragment_maps>", ASHFOX_POM_NORM_FRAG);',
  '}',
].join('\n');
