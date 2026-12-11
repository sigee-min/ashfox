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
uniform vec4 uAshfoxSurfaceClasses[ASHFOX_SURFACE_CLASS_COUNT];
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

vec2 ashfoxTerrainPomUv(vec2 baseUv, vec2 gradX, vec2 gradY, vec3 tView, float layer, float dist, bool varied) {
  float fade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, dist);
  if (uAshfoxPomEnable < 0.5 || uAshfoxHasOrmhArr < 0.5 || uAshfoxPomScale <= 0.0001 || fade <= 0.002) return baseUv;
  float numLayers = mix(2.0, 3.0, 1.0 - clamp(abs(tView.z), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  vec2 deltaUv = ((tView.xy / tView.z) * (uAshfoxPomScale * fade)) / numLayers;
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
vec3 ashfoxTerrainNormal(vec2 uv, float layer, vec2 gradX, vec2 gradY, vec2 scale, mat3 basis, bool varied) {
  vec3 mapN = varied
    ? textureGrad(uAshfoxTerrainNormArr, vec3(uv, layer), gradX, gradY).xyz
    : texture(uAshfoxTerrainNormArr, vec3(uv, layer)).xyz;
  mapN = mapN * 2.0 - 1.0;
  mapN.xy *= scale;
  return basis * mapN;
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
int ashfoxLayerIdx = clamp(int(ashfoxArrLayer + 0.5), 0, ASHFOX_SURFACE_LAYER_CAPACITY - 1);
vec4 ashfoxLayerMeta = uAshfoxSurfaceLayers[ashfoxLayerIdx];
int ashfoxClassIdx = clamp(int(ashfoxLayerMeta.y + 0.5), 0, ASHFOX_SURFACE_CLASS_COUNT - 1);
vec4 ashfoxClassOptics = uAshfoxSurfaceClasses[ashfoxClassIdx];
vec2 ashfoxStochUv = ashfoxArrBaseUv;
vec2 ashfoxUvGradX = ashfoxUvDx;
vec2 ashfoxUvGradY = ashfoxUvDy;
vec3 ashfoxRotTView = vAshfoxTView;
vec3 ashfoxRotViewT = vAshfoxViewT;
vec3 ashfoxRotViewB = vAshfoxViewB;
uint ashfoxVarMask = uint(floor(ashfoxLayerMeta.x + 0.5));
bool ashfoxVaries = ashfoxVarMask != 0u;
float ashfoxBlockWeight = 0.0;
#if ASHFOX_SURFACE_VARIATION
if (ashfoxVaries) {
  vec3 ashfoxWorldNormal = normalize(vAshfoxWorldNormal);
  vec3 ashfoxCellPos = vAshfoxWorldPos - ashfoxWorldNormal * 0.5;
  ashfoxBlockWeight = ashfoxBlockBlend(ashfoxCellPos, ashfoxWorldNormal);
  uint ashfoxHash = ashfoxBlockHash(ivec3(floor(ashfoxCellPos)));
  ashfoxStochUv = ashfoxStochasticUvGrad(ashfoxArrBaseUv, ashfoxUvDx, ashfoxUvDy, ashfoxHash, ashfoxVarMask, ashfoxUvGradX, ashfoxUvGradY);
  vec2 ashfoxUAxis = ashfoxUvLinear(vec2(1.0, 0.0), ashfoxHash, ashfoxVarMask, 0.0);
  vec2 ashfoxVAxis = ashfoxUvLinear(vec2(0.0, 1.0), ashfoxHash, ashfoxVarMask, 0.0);
  ashfoxRotTView = vec3(
    ashfoxUAxis.x * vAshfoxTView.x + ashfoxVAxis.x * vAshfoxTView.y,
    ashfoxUAxis.y * vAshfoxTView.x + ashfoxVAxis.y * vAshfoxTView.y,
    vAshfoxTView.z
  );
  ashfoxRotViewT = ashfoxUAxis.x * vAshfoxViewT + ashfoxVAxis.x * vAshfoxViewB;
  ashfoxRotViewB = ashfoxUAxis.y * vAshfoxViewT + ashfoxVAxis.y * vAshfoxViewB;
}
#endif
vec2 ashfoxSampleUv = ashfoxTerrainPomUv(ashfoxStochUv, ashfoxUvGradX, ashfoxUvGradY, ashfoxRotTView, ashfoxArrLayer, ashfoxDist, ashfoxVaries);
bool ashfoxBlendEdge = ashfoxVaries && ashfoxBlockWeight < 1.0;
vec2 ashfoxEdgeUv = ashfoxBlendEdge
  ? ashfoxTerrainPomUv(ashfoxArrBaseUv, ashfoxUvDx, ashfoxUvDy, vAshfoxTView, ashfoxArrLayer, ashfoxDist, true)
  : ashfoxArrBaseUv;
vec4 ashfoxOrmh = ashfoxTerrainOrmh(ashfoxSampleUv, ashfoxArrLayer, ashfoxUvGradX, ashfoxUvGradY, ashfoxVaries);
if (ashfoxBlendEdge) {
  vec4 edgeOrmh = ashfoxTerrainOrmh(ashfoxEdgeUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy, true);
  ashfoxOrmh = mix(edgeOrmh, ashfoxOrmh, ashfoxBlockWeight);
}
vec3 ashfoxMacro = ashfoxMacroVariation(vAshfoxWorldPos);
#if ASHFOX_SURFACE_DETAIL
float ashfoxDetailFade = ashfoxVaries
  ? 1.0 - smoothstep(2.0, ASHFOX_SURFACE_DETAIL_FADE_M, length(cameraPosition - vAshfoxWorldPos))
  : 0.0;
float ashfoxDetailAmp = ashfoxClassOptics.w * ashfoxDetailFade;
vec3 ashfoxDetailN = ashfoxDetailAmp > 0.0005
  ? ashfoxDetailNormal(vAshfoxWorldPos, ashfoxDetailAmp)
  : vec3(0.0, 0.0, 1.0);
float ashfoxMicroRough = ashfoxDetailAmp > 0.0005
  ? (ashfoxValueNoise((vAshfoxWorldPos.xz + vAshfoxWorldPos.y * vec2(0.37, 0.61)) / ASHFOX_DETAIL_SCALE_M + vec2(11.7, 5.3)) * 2.0 - 1.0) * ashfoxDetailAmp
  : 0.0;
#else
float ashfoxDetailAmp = 0.0;
vec3 ashfoxDetailN = vec3(0.0, 0.0, 1.0);
float ashfoxMicroRough = 0.0;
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
roughnessFactor = clamp(roughnessFactor + ashfoxMacro.z + ashfoxMicroRough, 0.08, 0.98);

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
    mat3 ashfoxTbn = mat3(normalize(ashfoxRotViewT), normalize(ashfoxRotViewB), normal);
    vec3 sampledNormal = ashfoxTerrainNormal(ashfoxSampleUv, ashfoxArrLayer, ashfoxUvGradX, ashfoxUvGradY, normalScale, ashfoxTbn, ashfoxVaries);
    if (ashfoxBlendEdge) {
      mat3 edgeTbn = mat3(normalize(vAshfoxViewT), normalize(vAshfoxViewB), normal);
      vec3 edgeNormal = ashfoxTerrainNormal(ashfoxEdgeUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy, normalScale, edgeTbn, true);
      sampledNormal = mix(edgeNormal, sampledNormal, ashfoxBlockWeight);
    }
    normal = normalize(sampledNormal);
  }
#endif
#if ASHFOX_SURFACE_DETAIL
  if (ashfoxDetailAmp > 0.0005) {
    vec3 ashfoxDetailPerturb = normalize( vAshfoxViewT ) * ashfoxDetailN.x + normalize( vAshfoxViewB ) * ashfoxDetailN.y;
    normal = normalize( normal + ashfoxDetailPerturb );
  }
#endif

// @section arr_physical_frag
#include <lights_physical_fragment>
// Three's dielectric IOR path keeps the grazing response at unit intensity.
float ashfoxF0 = ashfoxVaries && ashfoxClassOptics.x >= 0.0 ? ashfoxClassOptics.x : 0.04;
#ifdef IOR
  float ashfoxSqrtF0 = sqrt(ashfoxF0);
  material.ior = (1.0 + ashfoxSqrtF0) / (1.0 - ashfoxSqrtF0);
  ashfoxF0 = ashfoxVaries ? pow2((material.ior - 1.0) / (material.ior + 1.0)) : 0.04;
#endif
material.specularColor = vec3(ashfoxF0);
material.specularF90 = 1.0;
material.specularColorBlended = mix(material.specularColor, diffuseColor.rgb, metalnessFactor);
#ifdef USE_CLEARCOAT
  material.clearcoat = ashfoxVaries ? saturate(ashfoxClassOptics.y) : 0.0;
  material.clearcoatRoughness = min(max(ashfoxClassOptics.z, 0.0525) + geometryRoughness, 1.0);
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
