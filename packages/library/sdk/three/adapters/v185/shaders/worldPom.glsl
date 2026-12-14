// @section arr_vert_pars
#if ASHFOX_FACE_DATA
#if !defined(ASHFOX_HAS_SKY_ACCESS) && !defined(ASHFOX_HAS_SKY_EXPOSURE)
attribute vec4 _sky_edge;
#endif
#ifndef ASHFOX_HAS_LIGHT_BAKE
attribute vec4 _light_st;
#endif
#endif
uniform float uAshfoxTerrainUvScale;
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
#if ASHFOX_FACE_DATA
flat varying uvec4 vAshfoxKinds;
varying vec4 vAshfoxFace;
#endif
varying vec2 vAshfoxTerrainUv;
varying vec2 vAshfoxTerrainUv1;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;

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
#if ASHFOX_FACE_DATA
vec2 bytes = round(_sky_edge.zw * 255.0);
uint word = uint(dot(bytes, vec2(1.0, 256.0)));
uvec4 shifts = uvec4(0u, 1u, 2u, 3u) * ASHFOX_EDGE_BITS;
vAshfoxKinds = (uvec4(word) >> shifts) & ((1u << ASHFOX_EDGE_BITS) - 1u);
bool contact = any(equal(vAshfoxKinds, uvec4(ASHFOX_GROUND))) || any(equal(vAshfoxKinds, uvec4(ASHFOX_WATER)));
// 0 = unclassified geometry, 1 = dry face, 2 = contact gradient candidate.
float faceState = min(_light_st.z, _light_st.w) > 0.0 ? (contact ? 2.0 : 1.0) : 0.0;
vAshfoxFace = vec4(_light_st.zw, faceState, _sky_edge.y);
#endif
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
vAshfoxTView = vec3(dot(ashfoxCamVec, ashfoxVoxelT), dot(ashfoxCamVec, ashfoxVoxelB), dot(ashfoxCamVec, ashfoxWorldN));
vAshfoxViewT = normalize((viewMatrix * vec4(ashfoxVoxelT, 0.0)).xyz);
vAshfoxViewB = normalize((viewMatrix * vec4(ashfoxVoxelB, 0.0)).xyz);

// @section arr_frag_pars
#define ASHFOX_TERRAIN_FLAGS
uniform highp sampler2DArray uAshfoxTerrainBaseArr;
uniform highp sampler2DArray uAshfoxTerrainOrmhArr;
uniform highp sampler2DArray uAshfoxTerrainNormArr;
uniform float uAshfoxHasOrmhArr;
uniform float uAshfoxHasNormArr;
uniform vec4 uAshfoxPomDepth[(ASHFOX_SURFACE_LAYER_CAPACITY + 3) / 4];
uniform float uAshfoxSunElevation;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;
uniform int uAshfoxEmissiveCount;
uniform float uAshfoxEmissiveLayers[8];
uniform vec3 uAshfoxEmissiveColors[8];
uniform vec4 uAshfoxSurfaceLayers[ASHFOX_SURFACE_LAYER_CAPACITY];
uniform vec4 uAshfoxSurfaceClasses[ASHFOX_SURFACE_CLASS_COUNT];
varying vec3 vAshfoxWorldPos;
varying vec3 vAshfoxWorldNormal;
#if ASHFOX_FACE_DATA
flat varying uvec4 vAshfoxKinds;
varying vec4 vAshfoxFace;
#endif
varying vec2 vAshfoxTerrainUv;
varying vec2 vAshfoxTerrainUv1;
varying vec3 vAshfoxTView;
varying vec3 vAshfoxViewT;
varying vec3 vAshfoxViewB;

// @section pom_shared
#ifdef ASHFOX_ATLAS_POM
float ashfoxTerrainHeight(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  return 1.0 - textureGrad(roughnessMap, uv, gradX, gradY).a;
}
float ashfoxPomFetch(vec2 uv, float layer) {
  return texelFetch(roughnessMap, ivec2(uv * vec2(textureSize(roughnessMap, 0))), 0).a;
}
#else
float ashfoxPomFetch(vec2 uv, float layer) {
  vec2 size = vec2(textureSize(uAshfoxTerrainOrmhArr, 0).xy);
  return texelFetch(uAshfoxTerrainOrmhArr, ivec3(ivec2(uv * size), int(layer)), 0).a;
}

// Mask-zero layers keep the baseline level-zero march and implicit texture filtering.
float ashfoxTerrainHeight(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  return 1.0 - (varied
    ? textureGrad(uAshfoxTerrainOrmhArr, vec3(uv, layer), gradX, gradY).a
    : textureLod(uAshfoxTerrainOrmhArr, vec3(uv, layer), 0.0).a);
}

#endif
#if ASHFOX_POM_STEPS > 0
vec4 ashfoxTileBounds(vec2 uv) {
  vec2 lo = floor(uv);
  return vec4(lo, lo + 1.0 - 0.0001);
}

// xy is the hit UV, z the depth below the top of the layer.
vec3 ashfoxTerrainPomUv(vec2 baseUv, vec2 gradX, vec2 gradY, vec3 tView, float layer, float depth, bool varied, vec4 bounds) {
  vec2 travel = -tView.xy * (depth / tView.z);
  vec2 tile = floor(baseUv);
  vec2 local = baseUv - tile;
  vec4 localBounds = bounds - tile.xyxy;
  float stride = 1.0 / float(ASHFOX_POM_STEPS);
  vec2 advance = travel * stride;
  float hi = 1.0;
  float above = 1.0;
  float below = 0.0;
  for (int i = 1; i <= ASHFOX_POM_STEPS; ++i) {
    vec2 uv = ashfoxPomClamp(local, advance * float(i), depth, localBounds);
    float h = ashfoxPomFetch(uv, layer);
    hi = float(i) * stride;
    below = hi + h - 1.0;
    if (below >= 0.0) break;
    above = -below;
  }
  if (hi == stride) above = max(0.0, stride - below);
  stride *= 0.5;
  vec2 midUv = ashfoxPomClamp(baseUv, travel * (hi - stride), depth, bounds);
  float mid = hi - stride - ashfoxTerrainHeight(midUv, layer, gradX, gradY, varied);
  if (mid >= 0.0) {
    hi -= stride;
    below = mid;
  } else {
    above = -mid;
  }
  float hit = hi - stride * below / max(above + below, 0.00001);
  return vec3(ashfoxPomClamp(baseUv, travel * hit, depth, bounds), hit);
}

#if ASHFOX_POM_SHADOW_STEPS > 0
float ashfoxPomSun(vec3 hit, vec2 origin, vec3 light, float layer, float depth, float fade, vec4 bounds) {
  if (light.z <= 0.0 || uAshfoxSunElevation <= 0.0) return 1.0;
  if (hit.z <= 0.0) return 1.0;
  float obstruction = 0.0;
  float stride = hit.z / (light.z * float(ASHFOX_POM_SHADOW_STEPS));
  vec2 advance = light.xy * (stride * depth);
  float rise = hit.z / float(ASHFOX_POM_SHADOW_STEPS);
  vec2 tile = floor(origin);
  vec2 local = origin - tile;
  vec4 localBounds = bounds - tile.xyxy;
  for (int i = 1; i <= ASHFOX_POM_SHADOW_STEPS; ++i) {
    float t = float(i) * stride;
    vec2 offsetUv = hit.xy - origin + advance * float(i);
    vec2 uv = ashfoxPomClamp(local, offsetUv, depth, localBounds);
    float sampled = ashfoxPomFetch(uv, layer);
    float ray = 1.0 - hit.z + float(i) * rise;
    obstruction = max(obstruction, ashfoxPomShadowStep(sampled, ray, t));
  }
  return ashfoxPomTransmission(obstruction, fade, light.z);
}
#endif
#endif

// @section terrain_surface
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

// Interpolate the linear vector across merged faces before measuring distance and angle.
float ashfoxDist = length(vAshfoxTView);
bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, float(textureSize(uAshfoxTerrainBaseArr, 0).z - 1));
int ashfoxLayerIdx = min(int(ashfoxArrLayer), ASHFOX_SURFACE_LAYER_CAPACITY - 1);
vec4 ashfoxLayerMeta = uAshfoxSurfaceLayers[ashfoxLayerIdx];
#if ASHFOX_FACE_DATA
vec4 edgeDist = max(vec4(0.0), vec4(vAshfoxTerrainUv, vAshfoxFace.xy - vAshfoxTerrainUv).xzyw);
bool hasFace = vAshfoxFace.z >= 0.5;
uvec4 edgeKinds = hasFace ? vAshfoxKinds : uvec4(ASHFOX_CONTINUE);
bool nearEdge = any(lessThan(edgeDist, vec4(ASHFOX_EDGE_WIDTH)));
float ashfoxCavity = nearEdge ? ashfoxEdgeBand(ashfoxNearest(edgeDist, edgeKinds, ASHFOX_CONCAVE), ASHFOX_BORDER_WIDTH) : 0.0;
#if ASHFOX_BORDERS
float frame = 1e4;
if (nearEdge && ashfoxLayerMeta.z >= 0.0) {
  frame = min(ashfoxNearest(edgeDist, edgeKinds, ASHFOX_OPEN),
    min(ashfoxNearest(edgeDist, edgeKinds, ASHFOX_MATERIAL), ashfoxNearest(edgeDist, edgeKinds, ASHFOX_CONVEX)));
}
if (ashfoxLayerMeta.z >= 0.0 && frame < ASHFOX_BORDER_WIDTH) {
  ashfoxArrLayer = ashfoxLayerMeta.z;
  ashfoxLayerIdx = int(ashfoxArrLayer);
  ashfoxLayerMeta = uAshfoxSurfaceLayers[ashfoxLayerIdx];
}
#endif
#if ASHFOX_BEVEL
vec3 ashfoxBevel = nearEdge ? ashfoxEdgeBevel(edgeDist, uvec4(equal(edgeKinds, uvec4(ASHFOX_CONVEX)))) : vec3(0.0);
vec3 ashfoxEdgeTilt = ashfoxTilt(ashfoxBevel.xy);
#endif
#if ASHFOX_WEATHERING
vec4 ashfoxWeather = hasFace ? ashfoxWeatherResponse(edgeDist, edgeKinds, ashfoxCavity, int(ashfoxLayerMeta.y)) : vec4(0.0);
#endif
#endif
vec4 ashfoxClassOptics = uAshfoxSurfaceClasses[int(ashfoxLayerMeta.y)];
uint ashfoxSurfaceFlags = uint(ashfoxLayerMeta.x);
// On axial voxel faces the three planar weights are one-hot. Use the
// same signed world axes as the tangent frame for all texture channels.
vec2 ashfoxArrBaseUv = vAshfoxTerrainUv;
if ((ashfoxSurfaceFlags & 32u) != 0u) {
  vec3 projected = mat3(viewMatrix) * vAshfoxWorldPos;
  ashfoxArrBaseUv = vec2(dot(projected, vAshfoxViewT), dot(projected, vAshfoxViewB));
}
vec2 ashfoxUvDx = dFdx(ashfoxArrBaseUv);
vec2 ashfoxUvDy = dFdy(ashfoxArrBaseUv);
vec2 ashfoxStochUv = ashfoxArrBaseUv;
vec2 ashfoxUvGradX = ashfoxUvDx;
vec2 ashfoxUvGradY = ashfoxUvDy;
vec3 ashfoxRotTView = vAshfoxTView / max(ashfoxDist, 0.0001);
mat2 ashfoxUvTransform = mat2(1.0);
uint ashfoxVarMask = ashfoxSurfaceFlags & 7u;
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
    ashfoxRotTView.xy = ashfoxUvTransform * ashfoxRotTView.xy;
  }
  ashfoxStochUv = ashfoxStochasticUv(ashfoxArrBaseUv, ashfoxHash, ashfoxVarMask);
}
#endif
bool ashfoxBlendEdge = ashfoxVaries && ashfoxBlockWeight < 1.0;
vec2 ashfoxSampleUv = ashfoxStochUv;
vec2 ashfoxEdgeUv = ashfoxArrBaseUv;
#if ASHFOX_POM_STEPS > 0
float ashfoxSunTransmission = 1.0;
float ashfoxPomFade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, ashfoxDist);
float ashfoxTileSize = float(textureSize(uAshfoxTerrainBaseArr, 0).x);
ashfoxPomFade *= ashfoxPomEdgeFade(vAshfoxWorldPos, normalize(vAshfoxWorldNormal), ashfoxTileSize);
float ashfoxLayerDepth = uAshfoxPomDepth[ashfoxLayerIdx / 4][ashfoxLayerIdx % 4];
float ashfoxPomScale = ashfoxPomDepth(ashfoxLayerDepth, ashfoxRotTView.z) * ashfoxPomFade;
if (ashfoxPomScale > 0.0) {
  vec3 hit = ashfoxTerrainPomUv(ashfoxStochUv, ashfoxUvGradX, ashfoxUvGradY, ashfoxRotTView, ashfoxArrLayer, ashfoxPomScale, ashfoxVaries, ashfoxTileBounds(ashfoxStochUv));
  ashfoxSampleUv = hit.xy;
  #if ASHFOX_POM_SHADOW_STEPS > 0 && NUM_DIR_LIGHTS > 0
    vec3 sun = directionalLights[0].direction;
    vec3 tangentSun = vec3(dot(sun, vAshfoxViewT), dot(sun, vAshfoxViewB), dot(sun, normalize(vNormal)));
    vec3 rotSun = vec3(ashfoxUvTransform * tangentSun.xy, tangentSun.z);
    ashfoxSunTransmission = ashfoxPomSun(hit, ashfoxStochUv, rotSun, ashfoxArrLayer, ashfoxPomScale, ashfoxPomFade, ashfoxTileBounds(ashfoxStochUv));
  #endif
  if (ashfoxBlendEdge) {
    // Reuse the hit in the unrotated basis instead of marching the edge twice.
    vec2 edgeOffset = (hit.xy - ashfoxStochUv) * ashfoxUvTransform;
    ashfoxEdgeUv = ashfoxPomClamp(ashfoxArrBaseUv, edgeOffset, ashfoxPomScale, ashfoxTileBounds(ashfoxArrBaseUv));
  }
}
#endif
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
#if ASHFOX_BEVEL
  diffuseColor.rgb *= 1.0 + ashfoxBevel.z - ASHFOX_CAVITY_SHADE * ashfoxCavity;
#endif
#if ASHFOX_WEATHERING
  diffuseColor.rgb *= 1.0 + ashfoxWeather.rgb;
#endif
#endif

// @section arr_rough_frag
float roughnessFactor = roughness * ashfoxOrmh.g;
roughnessFactor += ashfoxMacro.z;
#if ASHFOX_WEATHERING
roughnessFactor += ashfoxWeather.a;
#endif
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

#if ASHFOX_BEVEL
if (ashfoxBevel.z > 0.0) normal = normalize(normal + ASHFOX_BEVEL_STRENGTH * ashfoxEdgeTilt);
#endif

// @section arr_direct_pars
#include <lights_physical_pars_fragment>
#if ASHFOX_SURFACE_CLEARCOAT
vec2 ashfoxCoat;
vec3 ashfoxCoatDirect = vec3(0.0);

// Keep r185 base lighting intact. Only the direct lobe uses the class roughness.
void ashfoxTerrainDirect(const in IncidentLight incident, const in vec3 position,
    const in vec3 n, const in vec3 v, const in vec3 coatNormal,
    const in PhysicalMaterial surface, inout ReflectedLight reflected) {
  RE_Direct_Physical(incident, position, n, v, coatNormal, surface, reflected);
  if (ashfoxCoat.x > 0.0) {
    float nl = dot(n, incident.direction);
    if (nl > 0.0 && any(greaterThan(incident.color, vec3(0.0)))) {
      vec3 h = normalize(incident.direction + v);
      float alpha = pow2(ashfoxCoat.y);
      float f = F_Schlick(0.04, 1.0, saturate(dot(v, h)));
      float vis = V_GGX_SmithCorrelated(alpha, nl, saturate(dot(n, v)));
      float d = D_GGX(alpha, saturate(dot(n, h)));
      ashfoxCoatDirect += incident.color * (nl * f * vis * d);
    }
  }
}
#undef RE_Direct
#define RE_Direct ashfoxTerrainDirect
#endif

// @section arr_physical_frag
#if ASHFOX_SURFACE_CLEARCOAT
ashfoxCoat = ashfoxClassOptics.zw;
#endif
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
  float ashfoxCrevice = ashfoxPomAo(ashfoxOrmh.r);
  reflectedLight.indirectDiffuse *= ashfoxCrevice;
  reflectedLight.indirectSpecular *= ashfoxCrevice;
}

// @section arr_coat_frag
#if ASHFOX_SURFACE_CLEARCOAT
if (ashfoxCoat.x > 0.0) {
  float fresnel = F_Schlick(0.04, 1.0, saturate(dot(normal, geometryViewDir)));
  outgoingLight = outgoingLight * (1.0 - ashfoxCoat.x * fresnel) + ashfoxCoatDirect * ashfoxCoat.x;
}
#endif
#include <opaque_fragment>

// @section arr_emissive_frag
#include <emissivemap_fragment>
for (int i = 0; i < 8; i++) {
  if (i >= uAshfoxEmissiveCount) break;
  if (abs(ashfoxArrLayer - uAshfoxEmissiveLayers[i]) < 0.25) {
    totalEmissiveRadiance += uAshfoxEmissiveColors[i] * diffuseColor.rgb;
    break;
  }
}
