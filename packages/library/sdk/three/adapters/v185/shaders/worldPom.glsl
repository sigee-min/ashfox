// @section arr_vert_pars
#ifdef ASHFOX_ATLAS_COUNT
attribute float ashfoxAtlasLayer;
attribute vec4 _pom_bounds;
flat varying vec4 vAshfoxBounds;
uniform vec4 uAshfoxRects[ASHFOX_ATLAS_COUNT];
#endif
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
flat varying vec2 vAshfoxProjZ;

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
#ifdef ASHFOX_ATLAS_COUNT
  vec4 rect = ashfoxAtlasLayer < 0.0 ? vec4(0.,0.,1.,1.) : uAshfoxRects[int(ashfoxAtlasLayer)];
  vAshfoxTerrainUv = (vMapUv - rect.xy) / rect.zw;
  vAshfoxBounds = (_pom_bounds - rect.xyxy) / rect.zwzw;
  vAshfoxTerrainUv1 = vec2(1.0, ashfoxAtlasLayer);
  ashfoxWorldN = inverseTransformDirection(transformedNormal, viewMatrix);
  vAshfoxWorldNormal = ashfoxWorldN;
#else
  vAshfoxTerrainUv = uv * uAshfoxTerrainUvScale;
#endif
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
#ifndef ASHFOX_ATLAS_COUNT
#ifdef ASHFOX_SCATTER_COLS
  vec2 grid = vec2(ASHFOX_SCATTER_COLS,ASHFOX_SCATTER_ROWS);
  vec2 cell = floor(uv * grid);
  vAshfoxTerrainUv1 = vec2(1.,dot(cell,vec2(1.,grid.x))/255.);
  vAshfoxTerrainUv = uv * grid - cell;
#elif defined(USE_UV1)
  vAshfoxTerrainUv1 = uv1;
#else
  vAshfoxTerrainUv1 = vec2( 1.0, 0.0 );
#endif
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
#if (defined(ASHFOX_ATLAS_COUNT) || defined(ASHFOX_SCATTER_COLS)) && defined(USE_TANGENT)
  ashfoxVoxelT = inverseTransformDirection(transformedTangent, viewMatrix);
  ashfoxVoxelB = normalize(cross(ashfoxWorldN, ashfoxVoxelT)) * tangent.w;
#endif
vec3 ashfoxCamVec = cameraPosition - ashfoxArrWp.xyz;
vAshfoxTView = vec3(dot(ashfoxCamVec, ashfoxVoxelT), dot(ashfoxCamVec, ashfoxVoxelB), dot(ashfoxCamVec, ashfoxWorldN));
vAshfoxViewT = normalize((viewMatrix * vec4(ashfoxVoxelT, 0.0)).xyz);
vAshfoxViewB = normalize((viewMatrix * vec4(ashfoxVoxelB, 0.0)).xyz);
vAshfoxProjZ = vec2(projectionMatrix[2][2], projectionMatrix[3][2]);

// @section arr_frag_pars
#define ASHFOX_TERRAIN_FLAGS
#ifndef ASHFOX_ATLAS_COUNT
uniform highp sampler2DArray uAshfoxTerrainBaseArr;
uniform highp sampler2DArray uAshfoxTerrainOrmhArr;
uniform highp sampler2DArray uAshfoxTerrainNormArr;
#endif
uniform float uAshfoxHasOrmhArr;
uniform float uAshfoxHasNormArr;
uniform vec4 uAshfoxPomDepth[(ASHFOX_SURFACE_LAYER_CAPACITY + 3) / 4];
uniform float uAshfoxSunElevation;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;
uniform float uAshfoxPomProjScale;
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
flat varying vec2 vAshfoxProjZ;

// @section terrain_surface
vec4 ashfoxSampleOrmhTap(vec2 uv, float layer, vec2 gradX, vec2 gradY) {
#ifdef ASHFOX_ATLAS_COUNT
  return ashfoxAtlasSample(roughnessMap, uv, layer, gradX, gradY);
#else
  return textureGrad(uAshfoxTerrainOrmhArr, vec3(uv, layer), gradX, gradY);
#endif
}

vec4 ashfoxTerrainOrmh(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  if (uAshfoxHasOrmhArr < 0.5) return vec4(1.0, 0.88, 0.0, 0.5);
#ifdef ASHFOX_ATLAS_COUNT
  return ashfoxAtlasSample(roughnessMap, uv, layer, gradX, gradY);
#else
  return textureGrad(uAshfoxTerrainOrmhArr, vec3(uv, layer), gradX, gradY);
#endif
}

#ifdef USE_NORMALMAP_TANGENTSPACE
vec3 ashfoxDecodeTerrainNormal(vec3 texel, vec2 scale) {
  vec3 mapN = texel * 2.0 - 1.0;
  mapN.xy *= scale;
  return mapN;
}

vec3 ashfoxTerrainTangentNormal(vec2 uv, float layer, vec2 gradX, vec2 gradY, vec2 scale) {
#ifdef ASHFOX_ATLAS_COUNT
  return ashfoxDecodeTerrainNormal(ashfoxAtlasSample(normalMap, uv, layer, gradX, gradY).xyz, scale);
#else
  return ashfoxDecodeTerrainNormal(textureGrad(uAshfoxTerrainNormArr, vec3(uv, layer), gradX, gradY).xyz, scale);
#endif
}
#endif

#if ASHFOX_POM_STEPS > 0
#if ASHFOX_POM_STEPS <= 6
  #define ASHFOX_POM_MAX_STEPS 12
  #define ASHFOX_POM_STEP_SCALE 0.9
  #define ASHFOX_POM_MAX_REFINE 2
#elif ASHFOX_POM_STEPS <= 8
  #define ASHFOX_POM_MAX_STEPS 20
  #define ASHFOX_POM_STEP_SCALE 1.0
  #define ASHFOX_POM_MAX_REFINE 2
#else
  #define ASHFOX_POM_MAX_STEPS 32
  #define ASHFOX_POM_STEP_SCALE 1.1
  #define ASHFOX_POM_MAX_REFINE 3
#endif

// Fast local mip-0 height fetch using hardware textureLod cache (matches Godot/Unity).
float ashfoxFastPomFetch(vec2 uv, int layerIdx, ivec2 texSize) {
#if defined(ASHFOX_ATLAS_COUNT) || defined(ASHFOX_ATLAS_POM)
  return ashfoxPomFetch(uv, float(layerIdx));
#else
  return textureLod(uAshfoxTerrainOrmhArr, vec3(uv, float(layerIdx)), 0.0).a;
#endif
}

// Adaptive depth-writing POM march: up to 12/20/32 tier steps scaled by screen-space parallax footprint.
vec3 ashfoxRefinedTerrainPomUv(vec2 baseUv, vec2 gradX, vec2 gradY, vec3 tView, float layer, float depth, bool varied, vec4 bounds) {
  float safeVz = max(tView.z, 0.15);
  vec2 travel = -tView.xy * (depth / safeVz);
  ivec2 texSize = ivec2(1);
#if !defined(ASHFOX_ATLAS_COUNT) && !defined(ASHFOX_ATLAS_POM)
  texSize = textureSize(uAshfoxTerrainOrmhArr, 0).xy;
#else
  texSize = textureSize(roughnessMap, 0);
#endif
  vec2 texSizeF = vec2(texSize);
  float travelPx = length(travel * texSizeF);
  if (travelPx < 0.25) return vec3(baseUv, 0.0);

  vec2 tile = floor(baseUv);
  vec2 local = baseUv - tile;
  vec4 localBounds = bounds - tile.xyxy;
  int iLayer = int(layer);
  float h0 = ashfoxFastPomFetch(local, iLayer, texSize);
  if (h0 >= 0.998) return vec3(baseUv, 0.0);

  float footPx = max(length(gradX), length(gradY)) * max(texSizeF.x, texSizeF.y);
  int minSteps = footPx >= 1.25 ? 2 : 3;
  float desiredSteps = footPx >= 1.0 ? travelPx / footPx : travelPx * ASHFOX_POM_STEP_SCALE;
  int steps = clamp(int(ceil(desiredSteps)), minSteps, ASHFOX_POM_MAX_STEPS);

  vec2 loB = max(local - vec2(depth), localBounds.xy);
  vec2 hiB = min(local + vec2(depth), localBounds.zw);
  float stride = 1.0 / float(steps);
  float coarseStride = stride * 2.0;
  vec2 advance = travel * coarseStride;
  float hi = 1.0;
  float lo = 0.0;
  float above = max(1.0 - h0, 0.00001);
  float below = 0.0;
  // Coarse 2x-stride march cuts linear taps in half while keeping the full 12/20/32 effective resolution.
  int coarseMax = (steps + 1) / 2;
  for (int i = 1; i <= (ASHFOX_POM_MAX_STEPS + 1) / 2; ++i) {
    if (i > coarseMax) break;
    hi = min(1.0, float(i) * coarseStride);
    vec2 uv = clamp(local + advance * float(i), loB, hiB);
    float h = ashfoxFastPomFetch(uv, iLayer, texSize);
    below = hi - (1.0 - h);
    if (below >= 0.0) {
      lo = max(0.0, hi - coarseStride);
      break;
    }
    above = -below;
    lo = hi;
  }
  int refineSteps = (footPx >= 1.0 || travelPx < 2.5) ? 1 : ASHFOX_POM_MAX_REFINE + 1;
  for (int b = 0; b < ASHFOX_POM_MAX_REFINE + 1; ++b) {
    if (b >= refineSteps) break;
    float mid = 0.5 * (lo + hi);
    vec2 midUv = clamp(local + travel * mid, loB, hiB);
    float midDiff = mid - (1.0 - ashfoxFastPomFetch(midUv, iLayer, texSize));
    if (midDiff >= 0.0) {
      hi = mid;
      below = midDiff;
    } else {
      lo = mid;
      above = -midDiff;
    }
  }
  float hit = clamp(mix(lo, hi, above / max(above + below, 0.00001)), 0.0, 1.0);
  return vec3(ashfoxPomClamp(baseUv, travel * hit, depth, bounds), hit);
}
#endif

// @section arr_frag_setup
#include <logdepthbuf_fragment>

// Interpolate the linear vector across merged faces before measuring distance and angle.
float ashfoxDist = length(vAshfoxTView);
bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;
#ifdef ASHFOX_ATLAS_COUNT
float ashfoxArrLayer = round(vAshfoxTerrainUv1.y);
#else
float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, float(textureSize(uAshfoxTerrainBaseArr, 0).z - 1));
#endif
int ashfoxLayerIdx = clamp(int(ashfoxArrLayer), 0, ASHFOX_SURFACE_LAYER_CAPACITY - 1);
vec4 ashfoxLayerMeta = ashfoxArrLayer < 0.0 ? vec4(0.,0.,-1.,0.) : uAshfoxSurfaceLayers[ashfoxLayerIdx];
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
float ashfoxWorldFootM = max(length(dFdx(vAshfoxWorldPos)), length(dFdy(vAshfoxWorldPos)));
float ashfoxBevelAa = 1.0 - smoothstep(0.02, 0.09, ashfoxWorldFootM);
#if ASHFOX_BEVEL
vec3 ashfoxBevel = nearEdge ? ashfoxEdgeBevel(edgeDist, uvec4(equal(edgeKinds, uvec4(ASHFOX_CONVEX)))) : vec3(0.0);
ashfoxBevel.z *= ashfoxBevelAa;
vec2 ashfoxBevelTiltUv = nearEdge ? ashfoxPomExposedBevel(edgeDist, edgeKinds, ASHFOX_CONVEX, ASHFOX_EDGE_WIDTH * 0.4375, 0.65) * ashfoxBevelAa : vec2(0.0);
vec3 ashfoxEdgeTilt = ashfoxTilt(ashfoxBevelTiltUv);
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
vec3 ashfoxWorldNormal = normalize(vAshfoxWorldNormal);
vec2 ashfoxHexBaseUv = ashfoxHexPlaneUv(vAshfoxWorldPos, ashfoxWorldNormal);
vec2 ashfoxHexDx = dFdx(ashfoxHexBaseUv);
vec2 ashfoxHexDy = dFdy(ashfoxHexBaseUv);
vec2 ashfoxUvDx = dFdx(ashfoxArrBaseUv);
vec2 ashfoxUvDy = dFdy(ashfoxArrBaseUv);
vec2 ashfoxTapUv0 = ashfoxArrBaseUv;
vec2 ashfoxTapUv1 = ashfoxArrBaseUv;
vec2 ashfoxTapUv2 = ashfoxArrBaseUv;
vec2 ashfoxTapDx0 = ashfoxUvDx;
vec2 ashfoxTapDy0 = ashfoxUvDy;
vec2 ashfoxTapDx1 = ashfoxUvDx;
vec2 ashfoxTapDy1 = ashfoxUvDy;
vec2 ashfoxTapDx2 = ashfoxUvDx;
vec2 ashfoxTapDy2 = ashfoxUvDy;
vec4 ashfoxTapLin0 = vec4(1.0, 0.0, 0.0, 1.0);
vec4 ashfoxTapLin1 = vec4(1.0, 0.0, 0.0, 1.0);
vec4 ashfoxTapLin2 = vec4(1.0, 0.0, 0.0, 1.0);
vec3 ashfoxHexW = vec3(1.0, 0.0, 0.0);
vec2 ashfoxDomUv = ashfoxArrBaseUv;
vec2 ashfoxDomDx = ashfoxUvDx;
vec2 ashfoxDomDy = ashfoxUvDy;
vec4 ashfoxDomLin = vec4(1.0, 0.0, 0.0, 1.0);
vec3 ashfoxRotTView = vAshfoxTView / max(ashfoxDist, 0.0001);
uint ashfoxVarMask = ashfoxSurfaceFlags & 7u;
bool ashfoxVaries = false;
#if ASHFOX_SURFACE_VARIATION
if (ashfoxVarMask != 0u) {
  ashfoxVaries = true;
  ivec2 ashfoxV1, ashfoxV2, ashfoxV3;
  ashfoxHexLattice(ashfoxHexBaseUv, ashfoxV1, ashfoxV2, ashfoxV3, ashfoxHexW);
  int ashfoxPlane = ashfoxHexPlaneId(ashfoxWorldNormal);
  ashfoxTapUv0 = ashfoxHexTap(ashfoxHexBaseUv, ashfoxHexDx, ashfoxHexDy, ashfoxV1, ashfoxPlane, ashfoxVarMask, ashfoxTapDx0, ashfoxTapDy0, ashfoxTapLin0);
  ashfoxTapUv1 = ashfoxHexTap(ashfoxHexBaseUv, ashfoxHexDx, ashfoxHexDy, ashfoxV2, ashfoxPlane, ashfoxVarMask, ashfoxTapDx1, ashfoxTapDy1, ashfoxTapLin1);
  ashfoxTapUv2 = ashfoxHexTap(ashfoxHexBaseUv, ashfoxHexDx, ashfoxHexDy, ashfoxV3, ashfoxPlane, ashfoxVarMask, ashfoxTapDx2, ashfoxTapDy2, ashfoxTapLin2);
  if (ashfoxHexW.x >= ashfoxHexW.y && ashfoxHexW.x >= ashfoxHexW.z) {
    ashfoxDomUv = ashfoxTapUv0; ashfoxDomDx = ashfoxTapDx0; ashfoxDomDy = ashfoxTapDy0; ashfoxDomLin = ashfoxTapLin0;
  } else if (ashfoxHexW.y >= ashfoxHexW.z) {
    ashfoxDomUv = ashfoxTapUv1; ashfoxDomDx = ashfoxTapDx1; ashfoxDomDy = ashfoxTapDy1; ashfoxDomLin = ashfoxTapLin1;
  } else {
    ashfoxDomUv = ashfoxTapUv2; ashfoxDomDx = ashfoxTapDx2; ashfoxDomDy = ashfoxTapDy2; ashfoxDomLin = ashfoxTapLin2;
  }
  ashfoxRotTView.xy = ashfoxLinMul(ashfoxDomLin, ashfoxRotTView.xy);
}
#endif
float ashfoxF0 = ashfoxVaries && ashfoxClassOptics.x >= 0.0 ? ashfoxClassOptics.x : 0.04;
float ashfoxNormAlpha = 0.0;
ashfoxSunTransmission = 1.0;
float ashfoxPomActiveFade = 0.0;
float ashfoxPomDepthM = 0.0;
float ashfoxPomRayOffsetM = 0.0;
vec2 ashfoxSampleUv = ashfoxDomUv;
#if ASHFOX_POM_STEPS > 0
#ifdef ASHFOX_ATLAS_COUNT
vec2 ashfoxTileSize = vec2(textureSize(roughnessMap,0)) * uAshfoxRects[ashfoxLayerIdx].zw;
vec2 ashfoxLocal = fract(vAshfoxTerrainUv);
vec2 ashfoxEdge = min(ashfoxLocal - vAshfoxBounds.xy,vAshfoxBounds.zw - ashfoxLocal) * ashfoxTileSize;
float ashfoxLayerDepth = ashfoxArrLayer < 0.0 ? 0.0 : uAshfoxAtlasDepth;
float ashfoxPomBaseFade = ashfoxPomDistanceFade(ashfoxDist, uAshfoxPomFadeStart, uAshfoxPomFadeEnd) * ashfoxPomDispFade(ashfoxDist, ashfoxLayerDepth, uAshfoxPomProjScale, isOrthographic ? 1 : 0);
float ashfoxPomFade = ashfoxPomBaseFade * smoothstep(1.0,2.0,min(ashfoxEdge.x,ashfoxEdge.y));
#else
float ashfoxTileSize = float(textureSize(uAshfoxTerrainBaseArr, 0).x);
float ashfoxLayerDepth = uAshfoxPomDepth[ashfoxLayerIdx / 4][ashfoxLayerIdx % 4];
float ashfoxPomBaseFade = ashfoxPomDistanceFade(ashfoxDist, uAshfoxPomFadeStart, uAshfoxPomFadeEnd) * ashfoxPomDispFade(ashfoxDist, ashfoxLayerDepth, uAshfoxPomProjScale, isOrthographic ? 1 : 0);
float ashfoxPomFade = ashfoxPomBaseFade * ashfoxPomEdgeFade(vAshfoxWorldPos, ashfoxWorldNormal, ashfoxTileSize);
#endif
ashfoxPomActiveFade = ashfoxPomFade;
ashfoxPomDepthM = ashfoxLayerDepth;
float ashfoxPomScale = ashfoxPomDepth(ashfoxLayerDepth, ashfoxRotTView.z) * ashfoxPomFade;
if (ashfoxPomScale > 0.0 || ashfoxPomBaseFade > 0.02) {
  vec3 hit = ashfoxPomScale > 0.0
    ? ashfoxRefinedTerrainPomUv(ashfoxDomUv, ashfoxDomDx, ashfoxDomDy, ashfoxRotTView, ashfoxArrLayer, ashfoxPomScale, ashfoxVaries, ashfoxTileBounds(ashfoxDomUv))
    : vec3(ashfoxDomUv, 1.0 - ashfoxFastPomFetch(fract(ashfoxDomUv), int(ashfoxArrLayer), ivec2(max(ashfoxTileSize, 1.0))));
  ashfoxSampleUv = hit.xy;
  ashfoxPomRayOffsetM = ashfoxPomScale > 0.0 ? ashfoxPomDepthOffsetM(hit.z, ashfoxPomScale, ashfoxRotTView.z) : 0.0;
  #if ASHFOX_POM_SHADOW_STEPS > 0 && NUM_DIR_LIGHTS > 0
    if (hit.z > 0.004) {
      vec3 sun = directionalLights[0].direction;
      float sunNdot = dot(sun, normalize(vNormal));
      if (sunNdot > 0.02) {
        vec3 tangentSun = vec3(dot(sun, vAshfoxViewT), dot(sun, vAshfoxViewB), sunNdot);
        vec3 rotSun = vec3(ashfoxLinMul(ashfoxDomLin, tangentSun.xy), tangentSun.z);
#ifdef ASHFOX_ATLAS_COUNT
        float ashfoxShadowBase = ashfoxPomFade;
#else
        float ashfoxShadowBase = ashfoxPomBaseFade;
#endif
        float ashfoxShadowAa = 1.0 - smoothstep(0.015, 0.055, ashfoxWorldFootM);
        float ashfoxShadowFade = ashfoxShadowBase * ashfoxPomGrazingShadowFade(ashfoxRotTView.z, rotSun.z) * ashfoxShadowAa;
        if (ashfoxShadowFade > 0.02) {
          float ashfoxShadowDepth = max(ashfoxPomScale, ashfoxPomDepth(ashfoxLayerDepth, ashfoxRotTView.z) * ashfoxShadowBase);
          float ashfoxBaseTrans = ashfoxPomSun(hit, ashfoxDomUv, rotSun, ashfoxArrLayer, ashfoxShadowDepth, ashfoxShadowFade, ashfoxTileBounds(ashfoxDomUv));
          float ashfoxContactTrans = ashfoxPomContactShadow(1.0 - ashfoxBaseTrans, hit.z, rotSun.z, ashfoxShadowDepth * 0.5, ashfoxShadowFade);
          ashfoxSunTransmission = min(ashfoxBaseTrans, ashfoxContactTrans);
        }
      }
    }
  #endif
  if (ashfoxVaries && ashfoxPomScale > 0.0) {
    vec2 ashfoxFacePomOffset = ashfoxLinMulT(ashfoxDomLin, hit.xy - ashfoxDomUv);
    ashfoxTapUv0 += ashfoxLinMul(ashfoxTapLin0, ashfoxFacePomOffset);
    ashfoxTapUv1 += ashfoxLinMul(ashfoxTapLin1, ashfoxFacePomOffset);
    ashfoxTapUv2 += ashfoxLinMul(ashfoxTapLin2, ashfoxFacePomOffset);
  }
}
// @ashfox:frag-depth-start
#if defined(ASHFOX_POM_DEPTH_WRITE) && ASHFOX_POM_DEPTH_WRITE && !defined(USE_LOGDEPTHBUF)
float ashfoxOutDepth = gl_FragCoord.z;
if (ashfoxPomRayOffsetM > 0.0) {
  #ifdef USE_REVERSED_DEPTH_BUFFER
    const int ashfoxRevDepth = 1;
  #else
    const int ashfoxRevDepth = 0;
  #endif
  ashfoxOutDepth = ashfoxPomProjectedDepth(max(vViewPosition.z, 0.001), ashfoxPomRayOffsetM, vAshfoxProjZ.x, vAshfoxProjZ.y, ashfoxRevDepth, isOrthographic ? 1 : 0);
}
gl_FragDepth = ashfoxOutDepth;
#endif
// @ashfox:frag-depth-end
#endif
vec4 ashfoxOrmh;
if (!ashfoxVaries || uAshfoxHasOrmhArr < 0.5) {
  ashfoxOrmh = ashfoxTerrainOrmh(ashfoxSampleUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy, false);
} else {
  ashfoxOrmh = vec4(0.0);
  if (ashfoxHexW.x > 0.0005) ashfoxOrmh += ashfoxHexW.x * ashfoxSampleOrmhTap(ashfoxTapUv0, ashfoxArrLayer, ashfoxTapDx0, ashfoxTapDy0);
  if (ashfoxHexW.y > 0.0005) ashfoxOrmh += ashfoxHexW.y * ashfoxSampleOrmhTap(ashfoxTapUv1, ashfoxArrLayer, ashfoxTapDx1, ashfoxTapDy1);
  if (ashfoxHexW.z > 0.0005) ashfoxOrmh += ashfoxHexW.z * ashfoxSampleOrmhTap(ashfoxTapUv2, ashfoxArrLayer, ashfoxTapDx2, ashfoxTapDy2);
}
vec3 ashfoxMacro = ashfoxMacroVariation(vAshfoxWorldPos);
float ashfoxMacroCrevice = uAshfoxHasOrmhArr > 0.5
  ? clamp((1.0 - ashfoxOrmh.r) * 0.62 + (1.0 - smoothstep(0.16, 0.72, ashfoxOrmh.a)) * 0.38, 0.0, 1.0)
  : 0.0;
float ashfoxMacroField = ashfoxMacro.x / max(ASHFOX_MACRO_ALBEDO_AMP, 0.001);
float ashfoxMacroMoisture = 1.0 - smoothstep(-0.62, 0.18, ashfoxMacroField);
float ashfoxMacroGrime = clamp(ashfoxMacroMoisture * 0.65 + (1.0 - smoothstep(-0.35, 0.45, ashfoxMacroField)) * 0.35, 0.0, 1.0) * ashfoxMacroCrevice;
float ashfoxMacroMoss = ashfoxMacroMoisture * ashfoxMacroCrevice * smoothstep(0.28, 0.86, ashfoxWorldNormal.y);
#if ASHFOX_SURFACE_DETAIL
vec3 ashfoxDetailView = cameraPosition - vAshfoxWorldPos;
float ashfoxDetailDistanceSq = dot(ashfoxDetailView, ashfoxDetailView);
float ashfoxDetailAa = 1.0 - smoothstep(ASHFOX_DETAIL_SCALE_M * 0.25, ASHFOX_DETAIL_SCALE_M * 0.85, ashfoxWorldFootM);
float ashfoxDetailFade = ashfoxDetailDistanceSq < ASHFOX_SURFACE_DETAIL_FADE_M * ASHFOX_SURFACE_DETAIL_FADE_M
  ? (1.0 - smoothstep(2.0, ASHFOX_SURFACE_DETAIL_FADE_M, sqrt(ashfoxDetailDistanceSq))) * ashfoxDetailAa
  : 0.0;
float ashfoxDetailAmp = min(0.18, ashfoxClassOptics.y * 1.25) * ashfoxDetailFade;
vec3 ashfoxSurfaceDetail = ashfoxDetailAmp > 0.0005
  ? ashfoxDetailSurface(vAshfoxWorldPos, ashfoxDetailAmp, ASHFOX_DETAIL_SCALE_M)
  : vec3(0.0);
float ashfoxMicroRough = ashfoxSurfaceDetail.z;
#endif

// @section arr_map_frag
#ifdef USE_MAP
  vec4 sampledDiffuseColor = vec4(0.0);
#ifdef ASHFOX_ATLAS_COUNT
  if (!ashfoxVaries) {
    sampledDiffuseColor = ashfoxAtlasSample(map, ashfoxSampleUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy);
  } else {
    if (ashfoxHexW.x > 0.0005) sampledDiffuseColor += ashfoxHexW.x * ashfoxAtlasSample(map, ashfoxTapUv0, ashfoxArrLayer, ashfoxTapDx0, ashfoxTapDy0);
    if (ashfoxHexW.y > 0.0005) sampledDiffuseColor += ashfoxHexW.y * ashfoxAtlasSample(map, ashfoxTapUv1, ashfoxArrLayer, ashfoxTapDx1, ashfoxTapDy1);
    if (ashfoxHexW.z > 0.0005) sampledDiffuseColor += ashfoxHexW.z * ashfoxAtlasSample(map, ashfoxTapUv2, ashfoxArrLayer, ashfoxTapDx2, ashfoxTapDy2);
  }
#else
  if (!ashfoxVaries) {
    sampledDiffuseColor = textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxUvDx, ashfoxUvDy);
  } else {
    if (ashfoxHexW.x > 0.0005) sampledDiffuseColor += ashfoxHexW.x * textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxTapUv0, ashfoxArrLayer), ashfoxTapDx0, ashfoxTapDy0);
    if (ashfoxHexW.y > 0.0005) sampledDiffuseColor += ashfoxHexW.y * textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxTapUv1, ashfoxArrLayer), ashfoxTapDx1, ashfoxTapDy1);
    if (ashfoxHexW.z > 0.0005) sampledDiffuseColor += ashfoxHexW.z * textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxTapUv2, ashfoxArrLayer), ashfoxTapDx2, ashfoxTapDy2);
  }
#endif
  sampledDiffuseColor.rgb *= (1.0 + ashfoxMacro.x * 1.45) * vec3(1.0 + ashfoxMacro.y, 1.0, 1.0 - ashfoxMacro.y);
  // Continuous world-space multi-block grime, dampness & moss across chunk seams (zero per-block repeat).
  sampledDiffuseColor.rgb *= 1.0 - ashfoxMacroGrime * 0.34;
  sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, sampledDiffuseColor.rgb * vec3(0.52, 0.88, 0.4), ashfoxMacroMoss * 0.56);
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
roughnessFactor += ashfoxMacro.z - ashfoxMacroGrime * 0.12 + ashfoxMacroMoss * 0.16;
#if ASHFOX_BEVEL
roughnessFactor -= ashfoxBevel.z * 0.65;
#endif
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
#ifdef ASHFOX_ATLAS_COUNT
    vec4 ashfoxNormSample = ashfoxAtlasSample(normalMap, ashfoxSampleUv, ashfoxArrLayer, ashfoxUvDx, ashfoxUvDy);
    ashfoxNormAlpha = ashfoxNormSample.a;
    vec3 mapN = ashfoxDecodeTerrainNormal(ashfoxNormSample.xyz, normalScale);
#else
    vec4 ashfoxNormSample = textureGrad(uAshfoxTerrainNormArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxUvDx, ashfoxUvDy);
    ashfoxNormAlpha = ashfoxNormSample.a;
    vec3 mapN = ashfoxDecodeTerrainNormal(ashfoxNormSample.xyz, normalScale);
    #endif
    mat3 ashfoxTbn = mat3(normalize(vAshfoxViewT), normalize(vAshfoxViewB), normal);
    normal = normalize(ashfoxTbn * mapN);
  }
#endif
#if ASHFOX_SURFACE_DETAIL
  if (ashfoxDetailAmp > 0.0005) {
    vec3 ashfoxDetailPerturb = normalize(vAshfoxViewT) * ashfoxSurfaceDetail.x + normalize(vAshfoxViewB) * ashfoxSurfaceDetail.y;
    normal = normalize(normal + ashfoxDetailPerturb);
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
    vec3 sampledNormal = vec3(0.0);
    float sampledNormAlpha = 0.0;
    if (ashfoxHexW.x > 0.0005) {
#ifdef ASHFOX_ATLAS_COUNT
      vec4 n0s = ashfoxAtlasSample(normalMap, ashfoxTapUv0, ashfoxArrLayer, ashfoxTapDx0, ashfoxTapDy0);
#else
      vec4 n0s = textureGrad(uAshfoxTerrainNormArr, vec3(ashfoxTapUv0, ashfoxArrLayer), ashfoxTapDx0, ashfoxTapDy0);
#endif
      vec3 n0 = ashfoxDecodeTerrainNormal(n0s.xyz, normalScale);
      n0.xy = ashfoxLinMulT(ashfoxTapLin0, n0.xy);
      sampledNormal += ashfoxHexW.x * n0;
      sampledNormAlpha += ashfoxHexW.x * n0s.a;
    }
    if (ashfoxHexW.y > 0.0005) {
#ifdef ASHFOX_ATLAS_COUNT
      vec4 n1s = ashfoxAtlasSample(normalMap, ashfoxTapUv1, ashfoxArrLayer, ashfoxTapDx1, ashfoxTapDy1);
#else
      vec4 n1s = textureGrad(uAshfoxTerrainNormArr, vec3(ashfoxTapUv1, ashfoxArrLayer), ashfoxTapDx1, ashfoxTapDy1);
#endif
      vec3 n1 = ashfoxDecodeTerrainNormal(n1s.xyz, normalScale);
      n1.xy = ashfoxLinMulT(ashfoxTapLin1, n1.xy);
      sampledNormal += ashfoxHexW.y * n1;
      sampledNormAlpha += ashfoxHexW.y * n1s.a;
    }
    if (ashfoxHexW.z > 0.0005) {
#ifdef ASHFOX_ATLAS_COUNT
      vec4 n2s = ashfoxAtlasSample(normalMap, ashfoxTapUv2, ashfoxArrLayer, ashfoxTapDx2, ashfoxTapDy2);
#else
      vec4 n2s = textureGrad(uAshfoxTerrainNormArr, vec3(ashfoxTapUv2, ashfoxArrLayer), ashfoxTapDx2, ashfoxTapDy2);
#endif
      vec3 n2 = ashfoxDecodeTerrainNormal(n2s.xyz, normalScale);
      n2.xy = ashfoxLinMulT(ashfoxTapLin2, n2.xy);
      sampledNormal += ashfoxHexW.z * n2;
      sampledNormAlpha += ashfoxHexW.z * n2s.a;
    }
    ashfoxNormAlpha = sampledNormAlpha;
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

#if ASHFOX_POM_STEPS > 0
if (!ashfoxFarTier && uAshfoxHasOrmhArr > 0.5 && ashfoxPomRayOffsetM > 0.0005 && ashfoxPomActiveFade > 0.05 && ashfoxPomDepthM > 0.0005) {
  vec2 ashfoxTileSz = vec2(ashfoxTileSize);
  if (max(length(ashfoxUvDx), length(ashfoxUvDy)) * max(ashfoxTileSz.x, ashfoxTileSz.y) < 0.75) {
    vec2 ashfoxTexelUv = vec2(1.0) / max(ashfoxTileSz, vec2(1.0));
    vec2 ashfoxLocalHit = fract(ashfoxSampleUv);
    vec2 ashfoxMinUv = ashfoxTexelUv * 0.5;
    vec2 ashfoxMaxUv = vec2(1.0) - ashfoxMinUv;
    ivec2 ashfoxHSize = ivec2(max(ashfoxTileSz, vec2(1.0)));
    int ashfoxHLayer = int(ashfoxArrLayer);
    float ashfoxHL = ashfoxFastPomFetch(clamp(ashfoxLocalHit - vec2(ashfoxTexelUv.x, 0.0), ashfoxMinUv, ashfoxMaxUv), ashfoxHLayer, ashfoxHSize);
    float ashfoxHR = ashfoxFastPomFetch(clamp(ashfoxLocalHit + vec2(ashfoxTexelUv.x, 0.0), ashfoxMinUv, ashfoxMaxUv), ashfoxHLayer, ashfoxHSize);
    float ashfoxHD = ashfoxFastPomFetch(clamp(ashfoxLocalHit - vec2(0.0, ashfoxTexelUv.y), ashfoxMinUv, ashfoxMaxUv), ashfoxHLayer, ashfoxHSize);
    float ashfoxHU = ashfoxFastPomFetch(clamp(ashfoxLocalHit + vec2(0.0, ashfoxTexelUv.y), ashfoxMinUv, ashfoxMaxUv), ashfoxHLayer, ashfoxHSize);
    vec2 ashfoxHGrad = ashfoxPomHeightGradient(ashfoxHL, ashfoxHR, ashfoxHD, ashfoxHU, max(ashfoxTexelUv.x, ashfoxTexelUv.y), ashfoxPomDepthM, ashfoxPomActiveFade);
    if (ashfoxVaries) ashfoxHGrad = ashfoxLinMulT(ashfoxDomLin, ashfoxHGrad);
    normal = normalize(normal + normalize(vAshfoxViewT) * (ashfoxHGrad.x * 0.45) + normalize(vAshfoxViewB) * (ashfoxHGrad.y * 0.45));
  }
}
#endif

#if ASHFOX_BEVEL
if (ashfoxBevel.z > 0.0) normal = normalize(normal + ASHFOX_BEVEL_STRENGTH * ashfoxEdgeTilt);
#endif

// @section arr_direct_pars
#include <lights_physical_pars_fragment>
#if defined(ASHFOX_SURFACE_CLEARCOAT) && ASHFOX_SURFACE_CLEARCOAT
vec2 ashfoxCoat;
vec3 ashfoxCoatDirect = vec3(0.0);
#endif
uniform float uAshfoxWetRoughnessFloor;
float ashfoxDirectAo = 1.0;
float ashfoxSunTransmission = 1.0;
float ashfoxWetFilmGrain = 0.5;
float ashfoxWetFilmPorosity = 0.5;
float ashfoxWetFilmBasin = 0.0;

// Subpixel geometric specular AA (Toksvig/Kaplanyan variance filtering).
// Keeps close wet stone/wood razor-sharp while preventing distant aliasing sparkle.
float ashfoxSpecularAaRoughness(float rough, vec3 n) {
  vec3 dndx = dFdx(n);
  vec3 dndy = dFdy(n);
  float variance = 0.25 * (dot(dndx, dndx) + dot(dndy, dndy));
  float kernelRough = min(2.0 * variance, 0.16);
  float alpha = rough * rough;
  return clamp(sqrt(sqrt(min(alpha * alpha + kernelRough, 1.0))), 0.04, 0.98);
}

// Keep r185 base lighting intact. Apply directional POM height self-shadowing to primary sun,
// subpixel specular AA, and an energy-conserving narrow wet water-film GGX lobe.
void ashfoxTerrainDirect(const in IncidentLight incident, const in vec3 position,
    const in vec3 n, const in vec3 v, const in vec3 coatNormal,
    const in PhysicalMaterial surface, inout ReflectedLight reflected) {
  IncidentLight lit = incident;
#if NUM_DIR_LIGHTS > 0
  if (dot(lit.direction, directionalLights[0].direction) > 0.999) {
    lit.color *= ashfoxSunTransmission;
  }
#endif
  PhysicalMaterial aaSurface = surface;
  aaSurface.roughness = ashfoxSpecularAaRoughness(surface.roughness, n);
  float wetFilm = smoothstep(0.50, 0.08, surface.roughness) * (1.0 - surface.metalness);
  vec3 prevDiffuse = reflected.directDiffuse;
  RE_Direct_Physical(lit, position, n, v, coatNormal, aaSurface, reflected);
  if (wetFilm > 0.01) {
    float nl = saturate(dot(n, lit.direction));
    if (nl > 0.0 && any(greaterThan(lit.color, vec3(0.0)))) {
      vec3 h = normalize(lit.direction + v);
      float nv = saturate(dot(n, v));
      float vh = saturate(dot(v, h));
      float floorRough = clamp(uAshfoxWetRoughnessFloor, 0.0, 1.0);
      // Shared wet mineral roughness rule: grain & porosity keep damp masonry textured above floor;
      // basins/puddles drop toward the resolved floor (safe GGX epsilon 0.02 preserves explicit 0 contrast).
      float dampOffset = mix(0.02, 0.16, clamp(ashfoxWetFilmGrain * (0.4 + 0.6 * ashfoxWetFilmPorosity), 0.0, 1.0));
      float filmFloor = mix(floorRough + dampOffset, floorRough, clamp(ashfoxWetFilmBasin, 0.0, 1.0));
      float filmRough = max(aaSurface.roughness * 0.42, max(filmFloor, 0.02));
      float filmAlpha = pow2(filmRough);
      // Dielectric water film F0 = 0.02 coupled with diffuse energy conservation (no milky wash).
      float f = F_Schlick(0.02, 1.0, vh) * wetFilm;
      float vis = V_GGX_SmithCorrelated(filmAlpha, nl, nv);
      float d = D_GGX(filmAlpha, saturate(dot(n, h)));
      reflected.directDiffuse = prevDiffuse + (reflected.directDiffuse - prevDiffuse) * (1.0 - f);
      reflected.directSpecular += lit.color * (nl * f * vis * d);
    }
  }
#if defined(ASHFOX_SURFACE_CLEARCOAT) && ASHFOX_SURFACE_CLEARCOAT
  if (ashfoxCoat.x > 0.0) {
    float nl = dot(n, lit.direction);
    if (nl > 0.0 && any(greaterThan(lit.color, vec3(0.0)))) {
      vec3 h = normalize(lit.direction + v);
      float alpha = pow2(ashfoxCoat.y);
      float f = F_Schlick(0.04, 1.0, saturate(dot(v, h)));
      float vis = V_GGX_SmithCorrelated(alpha, nl, saturate(dot(n, v)));
      float d = D_GGX(alpha, saturate(dot(n, h)));
      ashfoxCoatDirect += lit.color * (nl * f * vis * d);
    }
  }
#endif
}
#undef RE_Direct
#define RE_Direct ashfoxTerrainDirect

// @section arr_physical_frag
ashfoxDirectAo = uAshfoxHasOrmhArr > 0.5 ? ashfoxOrmh.r : 1.0;
ashfoxWetFilmGrain = uAshfoxHasOrmhArr > 0.5 ? clamp(ashfoxOrmh.a, 0.0, 1.0) : 0.5;
ashfoxWetFilmPorosity = (ashfoxSurfaceFlags & 64u) != 0u
  ? float((ashfoxSurfaceFlags >> 7u) & 255u) / 255.0
  : (1.0 - metalnessFactor) * clamp(roughnessFactor, 0.15, 1.0);
ashfoxWetFilmBasin = (ashfoxSurfaceFlags & 64u) != 0u
  ? clamp(ashfoxNormAlpha, 0.0, 1.0) * (1.0 - smoothstep(0.24, 0.62, ashfoxWetFilmGrain))
  : 0.0;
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
#ifndef ASHFOX_ATLAS_COUNT
#include <aomap_fragment>
#endif
if (uAshfoxHasOrmhArr > 0.5) {
  float ashfoxRecess = 1.0 - smoothstep(0.30, 0.80, ashfoxOrmh.a);
  float ashfoxDirBounce = mix(1.0, mix(0.62, 1.0, ashfoxSunTransmission), ashfoxRecess);
  float ashfoxCav = mix(1.0, ashfoxPomCavityAmbient(ashfoxOrmh.r, ashfoxOrmh.a, ashfoxSunTransmission), 0.55);
  float ashfoxCrevice = max(0.32, ashfoxPomAo(ashfoxOrmh.r) * ashfoxCav * ashfoxDirBounce);
  // Couple sky specular energy to cavity visibility & wet surface gloss so wet ridges gleam while joints stay deep.
  float ashfoxWetSpecMask = smoothstep(0.50, 0.08, material.roughness) * (1.0 - material.metalness);
  reflectedLight.indirectDiffuse *= ashfoxCrevice;
  reflectedLight.indirectSpecular *= mix(1.0, ashfoxCrevice, mix(0.65, 0.85, ashfoxWetSpecMask));
}

// @section arr_coat_frag
#if ASHFOX_SURFACE_CLEARCOAT
if (ashfoxCoat.x > 0.0) {
  float fresnel = F_Schlick(0.04, 1.0, saturate(dot(normal, geometryViewDir)));
  outgoingLight = outgoingLight * (1.0 - ashfoxCoat.x * fresnel) + ashfoxCoatDirect * ashfoxCoat.x;
}
#endif
#if NUM_DIR_LIGHTS > 0
if (uAshfoxHasOrmhArr > 0.5 && !ashfoxFarTier) {
  float ashfoxRim = ashfoxPomBacklitRim(normal, geometryViewDir, directionalLights[0].direction, ashfoxOrmh.a, ashfoxOrmh.r);
  if (ashfoxRim > 0.001) {
    float ashfoxRimVis = mix(0.25, 1.0, ashfoxSunTransmission);
    outgoingLight += directionalLights[0].color * (ashfoxRim * ashfoxRimVis) * mix(vec3(1.0), diffuseColor.rgb, 0.35);
  }
}
#endif
#include <opaque_fragment>

// @section arr_emissive_frag
#ifdef ASHFOX_ATLAS_COUNT
#ifdef USE_EMISSIVEMAP
  totalEmissiveRadiance *= sampledDiffuseColor.rgb;
#endif
#else
#include <emissivemap_fragment>
for (int i = 0; i < 8; i++) {
  if (i >= uAshfoxEmissiveCount) break;
  if (abs(ashfoxArrLayer - uAshfoxEmissiveLayers[i]) < 0.25) {
    totalEmissiveRadiance += uAshfoxEmissiveColors[i] * diffuseColor.rgb;
    break;
  }
}
#endif
