// @section arr_vert_pars
uniform float uAshfoxTerrainUvScale;
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv;
varying vec2 vAshfoxTerrainUv1;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;
varying float vAshfoxCamDist;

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
uniform vec4 uAshfoxSurfaceLayers[ASHFOX_SURFACE_LAYER_CAPACITY];
uniform vec2 uAshfoxSurfaceClasses[ASHFOX_SURFACE_CLASS_COUNT];
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
varying vec2 vAshfoxTerrainUv;
varying vec2 vAshfoxTerrainUv1;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;
varying float vAshfoxCamDist;

// Mask-zero layers keep the baseline level-zero march and implicit texture filtering.
float ashfoxTerrainHeight(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  return 1.0 - (varied
    ? textureGrad(uAshfoxTerrainOrmhArr, vec3(uv, layer), gradX, gradY).a
    : textureLod(uAshfoxTerrainOrmhArr, vec3(uv, layer), 0.0).a);
}

vec2 ashfoxTerrainPomUv(vec2 baseUv, vec2 gradX, vec2 gradY, vec3 tView, float layer, float pomScale, bool varied) {
  float numLayers = mix(2.0, 3.0, 1.0 - clamp(abs(tView.z), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  vec2 deltaUv = ((tView.xy / tView.z) * pomScale) / numLayers;
  vec2 curUv = baseUv;
  float curH = ashfoxTerrainHeight(curUv, layer, gradX, gradY, varied);
  for (int i = 0; i < 3; i++) {
    if (float(i) >= numLayers || curLayer >= curH) break;
    curUv -= deltaUv;
    curLayer += layerDepth;
    curH = ashfoxTerrainHeight(curUv, layer, gradX, gradY, varied);
  }
  vec2 prevUv = curUv + deltaUv;
  float afterH = curH - curLayer;
  float beforeH = ashfoxTerrainHeight(prevUv, layer, gradX, gradY, varied) - (curLayer - layerDepth);
  float denom = beforeH - afterH;
  float weight = clamp(-afterH / max(denom, 0.0001), 0.0, 1.0);
  vec2 finalUv = mix(curUv, prevUv, weight);
  return baseUv + clamp(finalUv - baseUv, vec2(-0.02), vec2(0.02));
}

// Use the same untransformed mapping on both sides of an integer world edge.
float ashfoxBlockBlend(vec3 cellPos, vec3 worldNormal) {
  vec3 fracPos = fract(cellPos);
  vec3 edge = min(fracPos, 1.0 - fracPos);
  // Ignore the constant axis of a cardinal face, including half-block planes.
  edge = mix(edge, vec3(0.5), step(vec3(0.9999), abs(worldNormal)));
  return smoothstep(0.0, 0.08, min(edge.x, min(edge.y, edge.z)));
}

vec4 ashfoxTerrainOrmh(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  if (uAshfoxHasOrmhArr < 0.5) return vec4(1.0, 0.88, 0.0, 0.5);
  return varied
    ? textureGrad(uAshfoxTerrainOrmhArr, vec3(uv, layer), gradX, gradY)
    : texture(uAshfoxTerrainOrmhArr, vec3(uv, layer));
}

#ifdef USE_NORMALMAP_TANGENTSPACE
vec3 ashfoxDecodeTerrainNormal(vec3 texel, vec2 scale) {
  vec3 mapN = texel * 2.0 - 1.0;
  mapN.xy *= scale;
  return mapN;
}

vec3 ashfoxTerrainTangentNormal(vec2 uv, float layer, vec2 gradX, vec2 gradY, vec2 scale) {
  return ashfoxDecodeTerrainNormal(textureGrad(uAshfoxTerrainNormArr, vec3(uv, layer), gradX, gradY).xyz, scale);
}
#endif

// @section arr_frag_setup
#include <logdepthbuf_fragment>
vec2 ashfoxArrBaseUv = vAshfoxTerrainUv;
vec2 ashfoxUvDx = dFdx(ashfoxArrBaseUv);
vec2 ashfoxUvDy = dFdy(ashfoxArrBaseUv);
float ashfoxDist = vAshfoxCamDist;
bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, float(textureSize(uAshfoxTerrainBaseArr, 0).z - 1));
int ashfoxLayerIdx = min(int(ashfoxArrLayer), ASHFOX_SURFACE_LAYER_CAPACITY - 1);
vec4 ashfoxLayerMeta = uAshfoxSurfaceLayers[ashfoxLayerIdx];
vec2 ashfoxClassOptics = uAshfoxSurfaceClasses[int(ashfoxLayerMeta.y)];
vec2 ashfoxStochUv = ashfoxArrBaseUv;
vec2 ashfoxUvGradX = ashfoxUvDx;
vec2 ashfoxUvGradY = ashfoxUvDy;
vec3 ashfoxRotTView = vAshfoxTView;
mat2 ashfoxUvTransform = mat2(1.0);
uint ashfoxVarMask = uint(ashfoxLayerMeta.x);
bool ashfoxVaries = ashfoxVarMask != 0u;
float ashfoxF0 = ashfoxVaries && ashfoxClassOptics.x >= 0.0 ? ashfoxClassOptics.x : 0.04;
float ashfoxBlockWeight = 0.0;
#if ASHFOX_SURFACE_VARIATION
if (ashfoxVaries) {
  vec3 ashfoxWorldNormal = normalize(vAshfoxWorldNormal);
  vec3 ashfoxCellPos = vAshfoxWorldPos - ashfoxWorldNormal * 0.5;
  ashfoxBlockWeight = ashfoxBlockBlend(ashfoxCellPos, ashfoxWorldNormal);
  uint ashfoxHash = ashfoxBlockHash(ivec3(floor(ashfoxCellPos)));
  // Offset-only layers keep the original gradients and tangent basis.
  if ((ashfoxVarMask & ASHFOX_SURFACE_ORIENTATION_MASK) != 0u) {
    ashfoxUvTransform = mat2(
      ashfoxUvLinear(vec2(1.0, 0.0), ashfoxHash, ashfoxVarMask, 0.0),
      ashfoxUvLinear(vec2(0.0, 1.0), ashfoxHash, ashfoxVarMask, 0.0)
    );
    ashfoxUvGradX = ashfoxUvTransform * ashfoxUvDx;
    ashfoxUvGradY = ashfoxUvTransform * ashfoxUvDy;
    ashfoxRotTView.xy = ashfoxUvTransform * vAshfoxTView.xy;
  }
  ashfoxStochUv = ashfoxStochasticUv(ashfoxArrBaseUv, ashfoxHash, ashfoxVarMask);
}
#endif
float ashfoxPomFade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, ashfoxDist);
bool ashfoxMarch = uAshfoxPomEnable >= 0.5 && uAshfoxHasOrmhArr >= 0.5 && uAshfoxPomScale > 0.0001 && ashfoxPomFade > 0.002;
float ashfoxPomScale = uAshfoxPomScale * ashfoxPomFade;
vec2 ashfoxSampleUv = ashfoxMarch
  ? ashfoxTerrainPomUv(ashfoxStochUv, ashfoxUvGradX, ashfoxUvGradY, ashfoxRotTView, ashfoxArrLayer, ashfoxPomScale, ashfoxVaries)
  : ashfoxStochUv;
bool ashfoxBlendEdge = ashfoxVaries && ashfoxBlockWeight < 1.0;
vec2 ashfoxEdgeUv = ashfoxBlendEdge && ashfoxMarch
  ? ashfoxTerrainPomUv(ashfoxArrBaseUv, ashfoxUvDx, ashfoxUvDy, vAshfoxTView, ashfoxArrLayer, ashfoxPomScale, true)
  : ashfoxArrBaseUv;
vec4 ashfoxOrmh = ashfoxTerrainOrmh(ashfoxSampleUv, ashfoxArrLayer, ashfoxUvGradX, ashfoxUvGradY, ashfoxVaries);
if (ashfoxBlendEdge) {
  vec4 edgeOrmh = ashfoxTerrainOrmh(ashfoxEdgeUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy, true);
  ashfoxOrmh = mix(edgeOrmh, ashfoxOrmh, ashfoxBlockWeight);
}
vec3 ashfoxMacro = ashfoxMacroVariation(vAshfoxWorldPos);
#if ASHFOX_SURFACE_DETAIL
vec3 ashfoxDetailView = cameraPosition - vAshfoxWorldPos;
float ashfoxDetailDistanceSq = dot(ashfoxDetailView, ashfoxDetailView);
float ashfoxDetailFade = ashfoxVaries && ashfoxDetailDistanceSq < ASHFOX_SURFACE_DETAIL_FADE_M * ASHFOX_SURFACE_DETAIL_FADE_M
  ? 1.0 - smoothstep(2.0, ASHFOX_SURFACE_DETAIL_FADE_M, sqrt(ashfoxDetailDistanceSq))
  : 0.0;
float ashfoxDetailAmp = ashfoxClassOptics.y * ashfoxDetailFade;
vec3 ashfoxSurfaceDetail = ashfoxDetailAmp > 0.0005
  ? ashfoxDetailSurface(vAshfoxWorldPos, ashfoxDetailAmp, ASHFOX_DETAIL_SCALE_M)
  : vec3(0.0);
float ashfoxMicroRough = ashfoxSurfaceDetail.z;
#endif

// @section arr_map_frag
#ifdef USE_MAP
  vec4 sampledDiffuseColor = ashfoxVaries
    ? textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxUvGradX, ashfoxUvGradY)
    : texture(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer));
  if (ashfoxBlendEdge) {
    vec4 edgeColor = textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxEdgeUv, ashfoxArrLayer), ashfoxUvDx, ashfoxUvDy);
    sampledDiffuseColor = mix(edgeColor, sampledDiffuseColor, ashfoxBlockWeight);
  }
  sampledDiffuseColor.rgb *= (1.0 + ashfoxMacro.x) * vec3(1.0 + ashfoxMacro.y, 1.0, 1.0 - ashfoxMacro.y);
  diffuseColor *= sampledDiffuseColor;
#endif

// @section arr_rough_frag
float roughnessFactor = roughness * ashfoxOrmh.g;
roughnessFactor += ashfoxMacro.z;
#if ASHFOX_SURFACE_DETAIL
  roughnessFactor += ashfoxMicroRough;
#endif
roughnessFactor = clamp(roughnessFactor, 0.08, 0.98);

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
if (!ashfoxVaries) {
#ifdef USE_NORMALMAP_TANGENTSPACE
  // Keep the implicit fetch and projection in the same branch for mask-zero layers.
  if (!ashfoxFarTier && uAshfoxHasNormArr > 0.5) {
    vec3 mapN = ashfoxDecodeTerrainNormal(texture(uAshfoxTerrainNormArr, vec3(ashfoxSampleUv, ashfoxArrLayer)).xyz, normalScale);
    mat3 ashfoxTbn = mat3(normalize(vAshfoxViewT), normalize(vAshfoxViewB), normal);
    normal = normalize(ashfoxTbn * mapN);
  }
#endif
} else {
#if ASHFOX_SURFACE_DETAIL
  vec3 ashfoxTangent = normalize(vAshfoxViewT);
  vec3 ashfoxBitangent = normalize(vAshfoxViewB);
#endif
#ifdef USE_NORMALMAP_TANGENTSPACE
  if (!ashfoxFarTier && uAshfoxHasNormArr > 0.5) {
#if !ASHFOX_SURFACE_DETAIL
    vec3 ashfoxTangent = normalize(vAshfoxViewT);
    vec3 ashfoxBitangent = normalize(vAshfoxViewB);
#endif
    vec3 sampledNormal = ashfoxTerrainTangentNormal(ashfoxSampleUv, ashfoxArrLayer, ashfoxUvGradX, ashfoxUvGradY, normalScale);
    // The transpose maps the sampled normal back to the untransformed tangent frame.
    sampledNormal.xy = sampledNormal.xy * ashfoxUvTransform;
    if (ashfoxBlendEdge) {
      vec3 edgeNormal = ashfoxTerrainTangentNormal(ashfoxEdgeUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy, normalScale);
      sampledNormal = mix(edgeNormal, sampledNormal, ashfoxBlockWeight);
    }
    normal = normalize(mat3(ashfoxTangent, ashfoxBitangent, normal) * sampledNormal);
  }
#endif
#if ASHFOX_SURFACE_DETAIL
  if (ashfoxDetailAmp > 0.0005) {
    vec3 ashfoxDetailPerturb = ashfoxTangent * ashfoxSurfaceDetail.x + ashfoxBitangent * ashfoxSurfaceDetail.y;
    normal = normalize(normal + ashfoxDetailPerturb);
  }
#endif
}

// @section arr_physical_frag
#include <lights_physical_fragment>
// Apply class F0 directly to the dielectric term and retain unit grazing reflectance.
if (ashfoxVaries) {
#ifdef USE_TRANSMISSION
  float ashfoxSqrtF0 = sqrt(ashfoxF0);
  material.ior = (1.0 + ashfoxSqrtF0) / (1.0 - ashfoxSqrtF0);
#endif
  material.specularColor = vec3(ashfoxF0);
  material.specularF90 = 1.0;
  material.specularColorBlended = mix(material.specularColor, diffuseColor.rgb, metalnessFactor);
}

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
