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
  float invMax = 1.0 / sqrt(maxLenSq);
  vec3 V = normalize(viewVec);
  vec3 tView = vec3(
    dot(V, tanU * invMax),
    dot(V, tanV * invMax),
    max(abs(dot(V, viewN)), 0.25)
  );
  float numLayers = mix(2.0, 3.0, 1.0 - clamp(abs(dot(V, viewN)), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  float scale = uAshfoxPomScale * fade;
  vec2 deltaUv = ((tView.xy / tView.z) * scale) / numLayers;
  vec2 curUv = baseUv;
  float curH = 1.0 - texture2D(uAshfoxHeightMap, curUv).r;
  for (int i = 0; i < 3; i++) {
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
vec3 ashfoxPomN = normalize(vNormal);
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
uniform vec2 uAshfoxMacroScales;
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv1;
varying float vAshfoxMacroVal;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;
varying float vAshfoxCamDist;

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
vec3 ashfoxWorldN = normalize( mat3( modelMatrix ) * ashfoxArrWn );
vAshfoxWorldNormal = ashfoxWorldN;
#ifdef USE_UV1
  vAshfoxTerrainUv1 = uv1;
#elif defined( USE_AOMAP )
  vAshfoxTerrainUv1 = vAoMapUv;
#else
  vAshfoxTerrainUv1 = vec2( 1.0, 0.0 );
#endif
float ashfoxM24 = ashfoxSmoothNoise(vAshfoxWorldPos.xz / max(uAshfoxMacroScales.x, 1.0) + vAshfoxWorldPos.y * 0.015) * 2.0 - 1.0;
float ashfoxM96 = ashfoxSmoothNoise(vAshfoxWorldPos.xz / max(uAshfoxMacroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
vAshfoxMacroVal = clamp(0.65 * ashfoxM24 + 0.35 * ashfoxM96, -1.0, 1.0);
vec3 ashfoxAbsN = abs(ashfoxWorldN);
vec3 ashfoxVoxelT;
vec3 ashfoxVoxelB;
if (ashfoxAbsN.y >= ashfoxAbsN.x && ashfoxAbsN.y >= ashfoxAbsN.z) {
  ashfoxVoxelT = vec3(1.0, 0.0, 0.0);
  ashfoxVoxelB = vec3(0.0, 0.0, 1.0);
} else if (ashfoxAbsN.x >= ashfoxAbsN.z) {
  ashfoxVoxelT = vec3(0.0, 0.0, ashfoxWorldN.x >= 0.0 ? -1.0 : 1.0);
  ashfoxVoxelB = vec3(0.0, -1.0, 0.0);
} else {
  ashfoxVoxelT = vec3(ashfoxWorldN.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
  ashfoxVoxelB = vec3(0.0, -1.0, 0.0);
}
vec3 ashfoxCamVec = cameraPosition - ashfoxArrWp.xyz;
vAshfoxCamDist = length(ashfoxCamVec);
vec3 ashfoxCamDir = ashfoxCamVec / max(vAshfoxCamDist, 0.0001);
vAshfoxTView = vec3(dot(ashfoxCamDir, ashfoxVoxelT), dot(ashfoxCamDir, ashfoxVoxelB), max(abs(dot(ashfoxCamDir, ashfoxWorldN)), 0.25));
vAshfoxViewT = normalize((viewMatrix * vec4(ashfoxVoxelT, 0.0)).xyz);
vAshfoxViewB = normalize((viewMatrix * vec4(ashfoxVoxelB, 0.0)).xyz);

// @section arr_frag_pars
uniform highp sampler2DArray uAshfoxTerrainBaseArr;
uniform highp sampler2DArray uAshfoxTerrainOrmhArr;
uniform highp sampler2DArray uAshfoxTerrainNormArr;
uniform float uAshfoxHasOrmhArr;
uniform float uAshfoxHasNormArr;
uniform float uAshfoxPomEnable;
uniform float uAshfoxPomScale;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv1;
varying float vAshfoxMacroVal;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;
varying float vAshfoxCamDist;

vec2 ashfoxTerrainPomUv(vec2 baseUv, vec3 tView, float layer, float dist) {
#ifdef ASHFOX_NO_POM
  return baseUv;
#else
  float fade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, dist);
  if (uAshfoxPomEnable < 0.5 || uAshfoxHasOrmhArr < 0.5 || uAshfoxPomScale <= 0.0001 || fade <= 0.002) return baseUv;
  float numLayers = mix(2.0, 3.0, 1.0 - clamp(abs(tView.z), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  vec2 deltaUv = ((tView.xy / tView.z) * (uAshfoxPomScale * fade)) / numLayers;
  vec2 curUv = baseUv;
  float curH = 1.0 - textureLod(uAshfoxTerrainOrmhArr, vec3(curUv, layer), 0.0).a;
  for (int i = 0; i < 3; i++) {
    if (float(i) >= numLayers || curLayer >= curH) break;
    curUv -= deltaUv;
    curLayer += layerDepth;
    curH = 1.0 - textureLod(uAshfoxTerrainOrmhArr, vec3(curUv, layer), 0.0).a;
  }
  vec2 prevUv = curUv + deltaUv;
  float afterH = curH - curLayer;
  float beforeH = (1.0 - textureLod(uAshfoxTerrainOrmhArr, vec3(prevUv, layer), 0.0).a) - (curLayer - layerDepth);
  float denom = beforeH - afterH;
  float weight = clamp(-afterH / max(denom, 0.0001), 0.0, 1.0);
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
float ashfoxDist = vAshfoxCamDist;
bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, 63.0);
vec2 ashfoxSampleUv = (uAshfoxPomEnable > 0.5 && ashfoxDist <= uAshfoxPomFadeEnd && uAshfoxHasOrmhArr > 0.5)
  ? ashfoxTerrainPomUv(ashfoxArrBaseUv, vAshfoxTView, ashfoxArrLayer, ashfoxDist)
  : ashfoxArrBaseUv;
vec4 ashfoxOrmh = uAshfoxHasOrmhArr > 0.5
  ? texture(uAshfoxTerrainOrmhArr, vec3(ashfoxSampleUv, ashfoxArrLayer))
  : vec4(1.0, 0.88, 0.0, 0.5);
float ashfoxMacroVal = vAshfoxMacroVal;

// @section arr_map_frag
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer));
  vec3 ashfoxMacroTint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), ashfoxMacroVal * 0.5 + 0.5);
  sampledDiffuseColor.rgb *= (1.0 + 0.07 * ashfoxMacroVal) * ashfoxMacroTint;
  diffuseColor *= sampledDiffuseColor;
#endif

// @section arr_rough_frag
float roughnessFactor = roughness * ashfoxOrmh.g;
roughnessFactor = clamp(roughnessFactor * (1.0 - 0.06 * ashfoxMacroVal), 0.08, 0.98);

// @section arr_metal_frag
float metalnessFactor = metalness * ashfoxOrmh.b;

// @section arr_norm_begin_frag
float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;
vec3 normal = normalize( vNormal );
#ifdef DOUBLE_SIDED
  normal *= faceDirection;
#endif
vec3 nonPerturbedNormal = normal;

// @section arr_norm_frag
#ifdef USE_NORMALMAP_TANGENTSPACE
  if (!ashfoxFarTier && uAshfoxHasNormArr > 0.5) {
    vec3 mapN = texture(uAshfoxTerrainNormArr, vec3(ashfoxSampleUv, ashfoxArrLayer)).xyz * 2.0 - 1.0;
    mapN.xy *= normalScale;
    mat3 ashfoxTbn = mat3( normalize( vAshfoxViewT ), normalize( vAshfoxViewB ), normal );
    normal = normalize( ashfoxTbn * mapN );
  }
#endif

// @section arr_ao_frag
#include <aomap_fragment>
if (uAshfoxHasOrmhArr > 0.5) {
  reflectedLight.indirectDiffuse *= mix(1.0, ashfoxOrmh.r, 0.55);
}
