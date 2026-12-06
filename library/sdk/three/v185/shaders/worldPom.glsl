// @section pom_frag_pars
uniform sampler2D uAshfoxHeightMap;
uniform float uAshfoxHasHeightMap;
uniform float uAshfoxPomEnable;
uniform float uAshfoxPomScale;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;

vec2 ashfoxComputePomUv(vec2 baseUv, vec3 viewVec, vec3 viewN) {
#ifdef ASHFOX_NO_POM
  return baseUv;
#else
  float dist = length(viewVec);
  if (uAshfoxPomEnable < 0.5 || uAshfoxHasHeightMap < 0.5 || uAshfoxPomScale <= 0.0001 || dist > uAshfoxPomFadeEnd) return baseUv;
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
  float numLayers = mix(4.0, 8.0, 1.0 - clamp(abs(dot(V, viewN)), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  float scale = uAshfoxPomScale * fade;
  vec2 deltaUv = ((tView.xy / tView.z) * scale) / numLayers;
  vec2 curUv = baseUv;
  float curH = 1.0 - texture2D(uAshfoxHeightMap, curUv).r;
  for (int i = 0; i < 8; i++) {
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

// @section pom_frag_setup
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

// @section pom_map_frag
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, ashfoxPomUv );
  #ifdef DECODE_VIDEO_TEXTURE
    sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif

// @section pom_rough_frag
float roughnessFactor = roughness;
#ifdef USE_ROUGHNESSMAP
  vec4 texelRoughness = texture2D( roughnessMap, ashfoxPomUv );
  roughnessFactor *= texelRoughness.g;
#endif

// @section pom_metal_frag
float metalnessFactor = metalness;
#ifdef USE_METALNESSMAP
  vec4 texelMetalness = texture2D( metalnessMap, ashfoxPomUv );
  metalnessFactor *= texelMetalness.b;
#endif

// @section pom_norm_frag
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

// @section arr_vert_pars
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv1;

// @section arr_vert_body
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

// @section arr_frag_pars
uniform highp sampler2DArray uAshfoxTerrainBaseArr;
uniform highp sampler2DArray uAshfoxTerrainOrmhArr;
uniform highp sampler2DArray uAshfoxTerrainNormArr;
uniform float uAshfoxHasOrmhArr;
uniform float uAshfoxHasNormArr;
uniform float uAshfoxHasOrient;
uniform float uAshfoxPomEnable;
uniform ivec2 uAshfoxLayerOrientMask;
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
  bool doOrient,
  float dist
) {
#ifdef ASHFOX_NO_POM
  return baseUv;
#else
  float fade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, dist);
  if (uAshfoxPomEnable < 0.5 || uAshfoxHasOrmhArr < 0.5 || uAshfoxPomScale <= 0.0001 || fade <= 0.002) return baseUv;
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
  float numLayers = mix(4.0, 6.0, 1.0 - clamp(abs(dot(V, viewN)), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  vec2 deltaUv = ((tView.xy / tView.z) * (uAshfoxPomScale * fade)) / numLayers;
  vec2 rDdx = doOrient ? rotMat * ddx : ddx;
  vec2 rDdy = doOrient ? rotMat * ddy : ddy;
  vec2 texSize = vec2(textureSize(uAshfoxTerrainOrmhArr, 0).xy);
  vec2 dxPx = rDdx * texSize;
  vec2 dyPx = rDdy * texSize;
  float mipLevel = max(0.0, 0.5 * log2(max(max(dot(dxPx, dxPx), dot(dyPx, dyPx)), 1e-6)));
  vec2 curUv = baseUv;
  float curH = 1.0 - textureLod(uAshfoxTerrainOrmhArr, vec3(ashfoxOrientLocalUv(curUv, cell, rotMat, doOrient), layer), mipLevel).a;
  for (int i = 0; i < 6; i++) {
    if (float(i) >= numLayers || curLayer >= curH) break;
    curUv -= deltaUv;
    curLayer += layerDepth;
    curH = 1.0 - textureLod(uAshfoxTerrainOrmhArr, vec3(ashfoxOrientLocalUv(curUv, cell, rotMat, doOrient), layer), mipLevel).a;
  }
  vec2 prevUv = curUv + deltaUv;
  float afterH = curH - curLayer;
  float beforeH = (1.0 - textureLod(uAshfoxTerrainOrmhArr, vec3(ashfoxOrientLocalUv(prevUv, cell, rotMat, doOrient), layer), mipLevel).a) - (curLayer - layerDepth);
  float weight = clamp(-afterH / max(beforeH - afterH, 0.0001), 0.0, 1.0);
  vec2 finalUv = mix(curUv, prevUv, weight);
  return baseUv + clamp(finalUv - baseUv, vec2(-0.02), vec2(0.02));
#endif
}

// @section arr_frag_setup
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
float ashfoxDist = length(vViewPosition);
bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, 63.0);
int ashfoxArrLayerI = int(ashfoxArrLayer);
uint ashfoxLayerBit = ashfoxArrLayerI < 32
  ? ((uint(uAshfoxLayerOrientMask.x) >> uint(ashfoxArrLayerI)) & 1u)
  : ((uint(uAshfoxLayerOrientMask.y) >> uint(ashfoxArrLayerI - 32)) & 1u);
bool ashfoxDoOrient = (uAshfoxHasOrient > 0.5) && !ashfoxFarTier && (ashfoxLayerBit != 0u) && (abs(vAshfoxWorldNormal.y) > 0.6);
vec2 ashfoxCell = floor(ashfoxArrBaseUv + 1e-4);
mat2 ashfoxRotMat = ashfoxDoOrient ? ashfoxCellDihedral(ashfoxCell) : mat2(1.0, 0.0, 0.0, 1.0);
vec2 ashfoxDdx = dFdx(ashfoxArrBaseUv);
vec2 ashfoxDdy = dFdy(ashfoxArrBaseUv);
vec2 ashfoxPomUv = (uAshfoxPomEnable > 0.5 && ashfoxDist <= uAshfoxPomFadeEnd && uAshfoxHasOrmhArr > 0.5)
  ? ashfoxTerrainPomUv(ashfoxArrBaseUv, ashfoxDdx, ashfoxDdy, vViewPosition, ashfoxArrN, ashfoxArrLayer, ashfoxCell, ashfoxRotMat, ashfoxDoOrient, ashfoxDist)
  : ashfoxArrBaseUv;
vec2 ashfoxSampleUv = ashfoxOrientLocalUv(ashfoxPomUv, ashfoxCell, ashfoxRotMat, ashfoxDoOrient);
vec2 ashfoxGradX = ashfoxDoOrient ? ashfoxRotMat * ashfoxDdx : ashfoxDdx;
vec2 ashfoxGradY = ashfoxDoOrient ? ashfoxRotMat * ashfoxDdy : ashfoxDdy;
vec4 ashfoxOrmh = uAshfoxHasOrmhArr > 0.5
  ? textureGrad(uAshfoxTerrainOrmhArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxGradX, ashfoxGradY)
  : vec4(1.0, 0.88, 0.0, 0.5);
float ashfoxMacro24 = ashfoxSmoothNoise(vAshfoxWorldPos.xz / max(uAshfoxMacroScales.x, 1.0) + vAshfoxWorldPos.y * 0.015) * 2.0 - 1.0;
float ashfoxMacro96 = ashfoxSmoothNoise(vAshfoxWorldPos.xz / max(uAshfoxMacroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
float ashfoxMacroVal = clamp(0.65 * ashfoxMacro24 + 0.35 * ashfoxMacro96, -1.0, 1.0);

// @section arr_map_frag
#ifdef USE_MAP
  vec4 sampledDiffuseColor = textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxGradX, ashfoxGradY);
  vec3 ashfoxMacroTint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), ashfoxMacroVal * 0.5 + 0.5);
  sampledDiffuseColor.rgb *= (1.0 + 0.07 * ashfoxMacroVal) * ashfoxMacroTint;
  diffuseColor *= sampledDiffuseColor;
#endif

// @section arr_rough_frag
float roughnessFactor = roughness * ashfoxOrmh.g;
roughnessFactor = clamp(roughnessFactor * (1.0 - 0.06 * ashfoxMacroVal), 0.08, 0.98);

// @section arr_metal_frag
float metalnessFactor = metalness * ashfoxOrmh.b;

// @section arr_norm_frag
#ifdef USE_NORMALMAP_TANGENTSPACE
  if (!ashfoxFarTier && uAshfoxHasNormArr > 0.5) {
    vec3 mapN = textureGrad(uAshfoxTerrainNormArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxGradX, ashfoxGradY).xyz * 2.0 - 1.0;
    if (ashfoxDoOrient) mapN.xy = transpose(ashfoxRotMat) * mapN.xy;
    mapN.xy *= normalScale;
    normal = normalize( tbn * mapN );
  }
#endif

// @section arr_ao_frag
#include <aomap_fragment>
if (uAshfoxHasOrmhArr > 0.5) {
  reflectedLight.indirectDiffuse *= mix(1.0, ashfoxOrmh.r, 0.55);
}
