// @section arr_vert_pars
uniform vec2 uAshfoxMacroScales;
uniform float uAshfoxTerrainUvScale;
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv;
varying vec2 vAshfoxTerrainUv1;
varying float vAshfoxMacroVal;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;
varying float vAshfoxCamDist;

// @ashfox:generated-start terrainPom
// Generated from library/sdk/shader-core/terrainPom.core.glsl (glsl); do not edit.
// Terrain macro variation: vertex-hoisted 24m/96m value noise shared by every terrain-array path.
float ashfoxCellHash(vec2 c) {
  return fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453123);
}

float ashfoxSmoothNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxCellHash(i);
  float b = ashfoxCellHash(i + vec2(1.0, 0.0));
  float c = ashfoxCellHash(i + vec2(0.0, 1.0));
  float d = ashfoxCellHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxMacroValue(vec3 worldPos, vec2 macroScales) {
  float m24 = ashfoxSmoothNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float m96 = ashfoxSmoothNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  return clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
}
// @ashfox:generated-end terrainPom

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
vAshfoxTerrainUv = uv * uAshfoxTerrainUvScale;
#ifdef USE_UV1
  vAshfoxTerrainUv1 = uv1;
#else
  vAshfoxTerrainUv1 = vec2( 1.0, 0.0 );
#endif
vAshfoxMacroVal = ashfoxMacroValue(vAshfoxWorldPos, uAshfoxMacroScales);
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
uniform int uAshfoxEmissiveCount;
uniform float uAshfoxEmissiveLayers[8];
uniform vec3 uAshfoxEmissiveColors[8];
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv;
varying vec2 vAshfoxTerrainUv1;
varying float vAshfoxMacroVal;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;
varying float vAshfoxCamDist;

vec2 ashfoxTerrainPomUv(vec2 baseUv, vec3 tView, float layer, float dist) {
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
}

// @section arr_frag_setup
#include <logdepthbuf_fragment>
vec2 ashfoxArrBaseUv = vAshfoxTerrainUv;
float ashfoxDist = vAshfoxCamDist;
bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, float(textureSize(uAshfoxTerrainBaseArr, 0).z - 1));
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

// @section arr_emissive_frag
#include <emissivemap_fragment>
for (int i = 0; i < 8; i++) {
  if (i >= uAshfoxEmissiveCount) break;
  if (abs(ashfoxArrLayer - uAshfoxEmissiveLayers[i]) < 0.25) {
    totalEmissiveRadiance += uAshfoxEmissiveColors[i] * diffuseColor.rgb;
    break;
  }
}
