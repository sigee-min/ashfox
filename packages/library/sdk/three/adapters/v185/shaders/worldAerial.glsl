// @section noise
#ifndef ASHFOX_SHARED_NOISE
#define ASHFOX_SHARED_NOISE
// @ashfox:generated-start noise
// Generated from packages/library/sdk/shader-core/noise.core.glsl (glsl); do not edit.
// Pure value-noise kernels shared by sky clouds, wetness ripples and terrain detail.
float ashfoxHash21(vec2 p) {
  vec3 p3 = fract(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float ashfoxValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxHash21(i);
  float b = ashfoxHash21(i + vec2(1.0, 0.0));
  float c = ashfoxHash21(i + vec2(0.0, 1.0));
  float d = ashfoxHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxFbm2(vec2 p, float gain) {
  vec2 q = p;
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += amp * ashfoxValueNoise(q);
    q = q * 2.02 + vec2(17.0, 9.2);
    amp *= gain;
  }
  return sum;
}
// @ashfox:generated-end noise
#endif

// @section surface_pars
// @ashfox:generated-start surface
// Generated from packages/library/sdk/shader-core/surface.core.glsl (glsl); do not edit.
// Pure world surface kernels. Tuning arguments are projected from the spec by the emitter.
uint ashfoxBlockHash(ivec3 cell) {
  uint h = uint(ashfoxHash21(vec2(float(cell.x), float(cell.z))) * 65536.0);
  h = h ^ (uint(cell.x) * 73856093u);
  h = h ^ (uint(cell.y) * 19349663u);
  h = h ^ (uint(cell.z) * 83492791u);
  h = (h ^ (h >> 16u)) * 2146121005u;
  h = (h ^ (h >> 15u)) * 2221713035u;
  return h ^ (h >> 16u);
}

// Mask bits: 1 = quarter turns, 2 = mirror, 4 = offset. Pivot is zero for derivatives.
vec2 ashfoxUvLinear(vec2 uv, uint hash, uint mask, float pivot) {
  uint turn = hash & 3u;
  vec2 result = uv;
  if ((mask & 1u) != 0u) {
    if (turn == 1u) { result = vec2(pivot - uv.y, uv.x); }
    if (turn == 2u) { result = vec2(pivot - uv.x, pivot - uv.y); }
    if (turn == 3u) { result = vec2(uv.y, pivot - uv.x); }
  }
  if ((mask & 2u) != 0u && (hash & 4u) != 0u) {
    result.x = pivot - result.x;
  }
  return result;
}

vec2 ashfoxStochasticUv(vec2 uv, uint hash, uint mask) {
  vec2 result = ashfoxUvLinear(uv, hash, mask, 1.0);
  if ((mask & 4u) != 0u) {
    result += vec2(float((hash >> 8u) & 255u), float((hash >> 16u) & 255u)) / 256.0;
  }
  return result;
}

// Return the transformed UV and the two transformed, unwrapped texture gradients.
vec2 ashfoxStochasticUvGrad(vec2 uv, vec2 dx, vec2 dy, uint hash, uint mask, out vec2 gradX, out vec2 gradY) {
  gradX = ashfoxUvLinear(dx, hash, mask, 0.0);
  gradY = ashfoxUvLinear(dy, hash, mask, 0.0);
  return ashfoxStochasticUv(uv, hash, mask);
}

vec2 ashfoxLinMul(vec4 lin, vec2 v) {
  return vec2(lin.x * v.x + lin.z * v.y, lin.y * v.x + lin.w * v.y);
}

vec2 ashfoxLinMulT(vec4 lin, vec2 v) {
  return vec2(lin.x * v.x + lin.y * v.y, lin.z * v.x + lin.w * v.y);
}

int ashfoxHexPlaneId(vec3 worldNormal) {
  vec3 a = abs(worldNormal);
  if (a.y >= a.x && a.y >= a.z) return worldNormal.y >= 0.0 ? 2 : 3;
  if (a.x >= a.z) return worldNormal.x >= 0.0 ? 0 : 1;
  return worldNormal.z >= 0.0 ? 4 : 5;
}

vec2 ashfoxHexPlaneUv(vec3 worldPos, vec3 worldNormal) {
  vec3 a = abs(worldNormal);
  if (a.y >= a.x && a.y >= a.z) return worldPos.xz;
  if (a.x >= a.z) return vec2(worldNormal.x >= 0.0 ? -worldPos.z : worldPos.z, -worldPos.y);
  return vec2(worldNormal.z >= 0.0 ? worldPos.x : -worldPos.x, -worldPos.y);
}

// Skewed equilateral triangular lattice over hexagonal neighborhoods.
// Weights are C5-continuous across every edge, normalized, and invariant across chunk origins and negative coordinates.
void ashfoxHexLattice(vec2 worldUv, out ivec2 v1, out ivec2 v2, out ivec2 v3, out vec3 weights) {
  float freq = 0.85;
  vec2 p = vec2(worldUv.x - worldUv.y * 0.57735027, worldUv.y * 1.15470054) * freq;
  vec2 base = floor(p);
  vec2 f = p - base;
  ivec2 ibase = ivec2(int(base.x), int(base.y));
  vec3 w;
  if (f.x + f.y <= 1.0) {
    v1 = ibase;
    v2 = ibase + ivec2(1, 0);
    v3 = ibase + ivec2(0, 1);
    w = vec3(1.0 - f.x - f.y, f.x, f.y);
  } else {
    v1 = ibase + ivec2(1, 1);
    v2 = ibase + ivec2(1, 0);
    v3 = ibase + ivec2(0, 1);
    w = vec3(f.x + f.y - 1.0, 1.0 - f.y, 1.0 - f.x);
  }
  w = max(w, vec3(0.0, 0.0, 0.0));
  vec3 w2 = w * w;
  w = w2 * w2 * w2;
  weights = w / max(w.x + w.y + w.z, 0.000001);
}

// Deterministic per-vertex stochastic tap: continuous rotation+offset for offset-only natural ground (mask==4u),
// orthogonal quarter-turn/mirror basis for discrete architectural/tile materials.
vec2 ashfoxHexTap(vec2 worldUv, vec2 dx, vec2 dy, ivec2 cell, int plane, uint mask, out vec2 tapDx, out vec2 tapDy, out vec4 lin) {
  uint h = ashfoxBlockHash(ivec3(cell.x, plane, cell.y));
  vec2 offset = vec2(0.0, 0.0);
  if (mask == 4u) {
    float angle = float(h & 1023u) * 0.00613592315;
    float ca = cos(angle);
    float sa = sin(angle);
    lin = vec4(ca, sa, -sa, ca);
    offset = vec2(float((h >> 10u) & 1023u), float((h >> 20u) & 1023u)) / 1024.0;
  } else {
    vec2 c0 = ashfoxUvLinear(vec2(1.0, 0.0), h, mask, 0.0);
    vec2 c1 = ashfoxUvLinear(vec2(0.0, 1.0), h, mask, 0.0);
    lin = vec4(c0.x, c0.y, c1.x, c1.y);
    if ((mask & 4u) != 0u) {
      offset = vec2(float((h >> 8u) & 255u), float((h >> 16u) & 255u)) / 256.0;
    }
  }
  tapDx = ashfoxLinMul(lin, dx);
  tapDy = ashfoxLinMul(lin, dy);
  return ashfoxLinMul(lin, worldUv) + offset;
}

float ashfoxSurfaceMacroSignal(vec3 worldPos, vec2 macroScales) {
  float microNoise = ashfoxValueNoise(worldPos.xz / 6.0 + worldPos.y * 0.03 + vec2(5.7, 13.4)) * 2.0 - 1.0;
  float nearNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float farNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  float microW = 0.35;
  return clamp((1.0 - microW) * (0.65 * nearNoise + 0.35 * farNoise) + microW * microNoise, -1.0, 1.0);
}

// Components: relative albedo value, hue shift, relative roughness.
vec3 ashfoxMacroVariation(vec3 worldPos) {
  float signal = ashfoxSurfaceMacroSignal(worldPos, vec2(24.0, 96.0));
  return signal * vec3(0.07, 0.03, -0.06);
}

float ashfoxEdgeBand(float distanceM, float widthM) {
  return 1.0 - smoothstep(0.0, widthM, max(0.0, distanceM));
}

// Edges ordered -U, +U, -V, +V; kinds 0=none, 1=exposed, 2=contact, 3=ground.
// Only exposed edges bevel. Return tangent-plane tilt XY and highlight weight Z.
vec3 ashfoxEdgeBevel(vec4 edgeDist, uvec4 edgeKind) {
  float widthM = 0.035;
  vec4 band = vec4(
    edgeKind.x == 1u ? ashfoxEdgeBand(edgeDist.x, widthM) : 0.0,
    edgeKind.y == 1u ? ashfoxEdgeBand(edgeDist.y, widthM) : 0.0,
    edgeKind.z == 1u ? ashfoxEdgeBand(edgeDist.z, widthM) : 0.0,
    edgeKind.w == 1u ? ashfoxEdgeBand(edgeDist.w, widthM) : 0.0);
  vec2 tilt = vec2(band.y - band.x, band.w - band.z);
  return vec3(tilt, max(max(band.x, band.y), max(band.z, band.w)) * 0.2);
}

float ashfoxContactBand(float distanceM, uint kind) {
  return kind >= 2u ? ashfoxEdgeBand(distanceM, 0.08) : 0.0;
}

float ashfoxWeatherGradient(float heightM, float extentM, float falloff) {
  return exp(-max(0.0, heightM) * falloff / extentM);
}

// Weights in moss, grime, damp, dust order. Contact and ground height are independent.
vec4 ashfoxWeatherMask(vec4 edgeDist, uvec4 edgeKind, float heightAboveGround, float skyExposure) {
  float contact = max(max(ashfoxContactBand(edgeDist.x, edgeKind.x), ashfoxContactBand(edgeDist.y, edgeKind.y)),
    max(ashfoxContactBand(edgeDist.z, edgeKind.z), ashfoxContactBand(edgeDist.w, edgeKind.w)));
  float sky = clamp(skyExposure, 0.0, 1.0);
  float moss = ashfoxWeatherGradient(heightAboveGround, 0.8, 2.0);
  float grime = ashfoxWeatherGradient(heightAboveGround, 1.2, 1.5);
  float damp = ashfoxWeatherGradient(heightAboveGround, 0.6, 2.0);
  float dust = ashfoxWeatherGradient(heightAboveGround, 2.0, 1.0);
  return vec4(max(contact, moss) * (1.0 - sky), max(contact, grime), max(contact, damp) * (1.0 - sky), dust * sky);
}

// Tangent-plane detail in xy, micro-roughness in z. Both come from the same value-noise cell.
vec3 ashfoxDetailSurface(vec3 worldPos, float classAmp, float detailScale) {
  vec2 p = (worldPos.xz + worldPos.y * vec2(0.37, 0.61)) / detailScale;
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  // Convert the cubic derivative to a slope over one fifth of a noise cell.
  vec2 slope = 1.2 * f * (1.0 - f);
  float a = ashfoxHash21(cell);
  float b = ashfoxHash21(cell + vec2(1.0, 0.0));
  float c = ashfoxHash21(cell + vec2(0.0, 1.0));
  float d = ashfoxHash21(cell + vec2(1.0, 1.0));
  vec2 gradient = slope * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
  float value = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  return vec3(gradient * clamp(classAmp, 0.0, 0.12), (value * 2.0 - 1.0) * classAmp);
}
// @ashfox:generated-end surface
// @ashfox:generated-start terrainPom
// Generated from packages/library/sdk/shader-core/terrainPom.core.glsl (glsl); do not edit.
// Vertex-hoisted terrain macro signal; the surface kernel owns the noise and mixing.
float ashfoxMacroValue(vec3 worldPos, vec2 macroScales) {
  return ashfoxSurfaceMacroSignal(worldPos, macroScales);
}

float ashfoxPomShadowStep(float sampleHeight, float rayHeight, float t) {
  return (sampleHeight - rayHeight) * 3.0 / max(t, 0.05);
}

float ashfoxPomTransmissionFloor() {
  return 0.4;
}

float ashfoxPomTransmission(float obstruction, float fade, float nDotL) {
  if (nDotL <= 0.0) return 1.0;
  return mix(1.0, clamp(1.0 - obstruction, ashfoxPomTransmissionFloor(), 1.0), fade);
}

float ashfoxPomDepth(float depthM, float nDotV) {
  return depthM * smoothstep(0.10, 0.35, nDotV);
}

// Preserve the complete outer texel, then ease into relief across the next.
float ashfoxPomEdgeFade(vec3 cell, vec3 faceNormal, float tileSize) {
  vec3 localPos = fract(cell);
  vec3 edge = min(localPos, 1.0 - localPos);
  edge = mix(edge, vec3(0.5, 0.5, 0.5), step(vec3(0.9999, 0.9999, 0.9999), abs(faceNormal)));
  return smoothstep(1.0, 2.0, min(edge.x, min(edge.y, edge.z)) * tileSize);
}

vec2 ashfoxPomClamp(vec2 origin, vec2 offsetUv, float depth, vec4 bounds) {
  vec2 limitUv = vec2(depth, depth);
  return clamp(origin + offsetUv, max(origin - limitUv, bounds.xy), min(origin + limitUv, bounds.zw));
}

float ashfoxPomAo(float ao) {
  return mix(1.0, clamp(ao, 0.0, 1.0), 0.85);
}

// Gentle angle-aware direct crevice attenuation: exposed faces (ao=1) stay 1.0,
// grazing light deepens cavities slightly more than overhead light.
float ashfoxPomDirectCrevice(float ao, float nDotL) {
  if (nDotL <= 0.0) return 1.0;
  float cavity = 1.0 - clamp(ao, 0.0, 1.0);
  float strength = mix(0.45, 0.18, clamp(nDotL, 0.0, 1.0));
  return clamp(1.0 - cavity * strength, 0.55, 1.0);
}

// Smooth grazing transition for bounded deep POM self-shadowing across oblique view/sun angles.
float ashfoxPomGrazingShadowFade(float nDotV, float nDotL) {
  return smoothstep(0.05, 0.14, nDotV) * smoothstep(0.01, 0.08, nDotL);
}

// Canonical distant POM fade shared across terrain adapters.
float ashfoxPomDistanceFade(float dist, float fadeStart, float fadeEnd) {
  return 1.0 - smoothstep(fadeStart, max(fadeEnd, fadeStart + 0.001), dist);
}

// Bounded deep POM self-shadowing factor for recessed masonry/wood relief under low-angle light.
float ashfoxPomDeepShadow(float baseTransmission, float hitDepth, float nDotL, float fade) {
  if (nDotL <= 0.0 || fade <= 0.0) return 1.0;
  float reliefMask = smoothstep(0.03, 0.34, hitDepth);
  float angleWeight = mix(1.0, 0.45, clamp(nDotL, 0.0, 1.0));
  float occluded = smoothstep(0.0, 0.55, clamp(1.0 - baseTransmission, 0.0, 1.0));
  float deepened = mix(baseTransmission, 0.18, reliefMask * angleWeight * occluded);
  return mix(1.0, max(deepened, 0.18), fade);
}

// Darkens ambient bounce inside recessed mortar/bevel cavities while preserving raised faces.
float ashfoxPomCavityAmbient(float ao, float heightNorm, float sunTransmission) {
  float crevice = 1.0 - clamp(ao, 0.0, 1.0);
  float low = 1.0 - smoothstep(0.14, 0.56, clamp(heightNorm, 0.0, 1.0));
  float occ = clamp(1.0 - sunTransmission, 0.0, 1.0);
  return clamp(1.0 - max(crevice * (0.45 + 0.55 * low), occ * low * 0.55), 0.22, 1.0);
}

// Physical backlit edge rim highlight derived strictly from surface normal, height, and cavity AO.
// Recessed mortar/cracks stay deeply shadowed while raised beveled edges catch low backlight.
float ashfoxPomBacklitRim(vec3 n, vec3 viewDir, vec3 sunDir, float heightNorm, float ao) {
  float backAlign = pow(clamp(dot(-viewDir, sunDir), 0.0, 1.0), 3.0);
  if (backAlign <= 0.001) return 0.0;
  float fresnel = pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 4.0);
  float raisedEdge = smoothstep(0.46, 0.72, clamp(heightNorm, 0.0, 1.0));
  float exposed = smoothstep(0.55, 0.92, clamp(ao, 0.0, 1.0));
  return clamp(backAlign * fresnel * raisedEdge * exposed * 0.28, 0.0, 0.42);
}

// Legacy normal.a = 255 has bit 6 clear and MUST evaluate to basin potential 0.
float ashfoxPomBasinPotential(float normalAlpha, uint surfaceFlags) {
  return (surfaceFlags & 64u) != 0u ? clamp(normalAlpha, 0.0, 1.0) : 0.0;
}

float ashfoxSurfacePorosity(uint surfaceFlags, float fallbackPorosity) {
  return (surfaceFlags & 64u) != 0u
    ? float((surfaceFlags >> 7u) & 255u) / 255.0
    : clamp(fallbackPorosity, 0.0, 1.0);
}

float ashfoxSurfacePuddleAffinity(uint surfaceFlags, float fallbackAffinity) {
  return (surfaceFlags & 64u) != 0u
    ? float((surfaceFlags >> 15u) & 255u) / 255.0
    : clamp(fallbackAffinity, 0.0, 1.0);
}

// Single canonical pooled coverage from static basin potential, surface affinity/porosity,
// runtime wetness, and puddle level. Flat or dry surfaces strictly stay 0.
float ashfoxPooledPuddleCoverage(float basinPotential, float affinity, float porosity, float wetness, float puddleLevel, float upFacing) {
  float w = clamp(wetness, 0.0, 1.0);
  float lvl = clamp(puddleLevel, 0.0, 1.0);
  float pot = clamp(basinPotential, 0.0, 1.0);
  float aff = clamp(affinity, 0.0, 1.0);
  if (w <= 0.001 || lvl <= 0.001 || pot <= 0.001 || aff <= 0.001) return 0.0;
  float up = smoothstep(0.82, 0.97, upFacing);
  float drain = 1.0 - 0.35 * clamp(porosity, 0.0, 1.0);
  float drive = w * lvl * aff * drain;
  float threshold = 1.0 - drive;
  return up * w * smoothstep(threshold - 0.12, threshold + 0.12, pot);
}

// Phase 2 depth-writing POM step tiers: maps base tier steps (0/6/8/16) to 0/12/20/32.
float ashfoxPomEffectiveSteps(float baseSteps) {
  if (baseSteps <= 0.0) return 0.0;
  if (baseSteps <= 6.0) return 12.0;
  if (baseSteps <= 8.0) return 20.0;
  return 32.0;
}

// Bounded view-ray displacement in metres for depth-writing POM (safe at grazing angles).
float ashfoxPomDepthOffsetM(float hitNorm, float depthM, float nDotV) {
  float h = clamp(hitNorm, 0.0, 1.0);
  float d = max(depthM, 0.0);
  if (h <= 0.0 || d <= 0.0) return 0.0;
  float raw = h * d / max(nDotV, 0.15);
  return min(raw, min(d * 4.0, 0.25));
}

// Exact projected fragment depth: reversedDepth 0 = GL [-1,1]->[0,1], 1 = reversed-Z [1..0], 2 = [0..1].
float ashfoxPomProjectedDepth(float viewZ, float deltaRayM, float p22, float p32, int reversedDepth, int isOrtho) {
  float zNew = max(viewZ, 0.001) + max(deltaRayM, 0.0);
  float clipZ = p22 * (-zNew) + p32;
  float clipW = isOrtho != 0 ? 1.0 : zNew;
  float ndcZ = clipZ / clipW;
  return clamp(reversedDepth == 0 ? ndcZ * 0.5 + 0.5 : ndcZ, 0.0, 1.0);
}

// Tangent-space normal slope derived from refined physical height finite differences.
vec2 ashfoxPomHeightGradient(float hL, float hR, float hD, float hU, float texelSizeM, float depthM, float fade) {
  float scale = max(depthM, 0.0) * clamp(fade, 0.0, 1.0) / max(2.0 * max(texelSizeM, 0.001), 0.002);
  return clamp(vec2((hL - hR) * scale, (hD - hU) * scale), vec2(-1.5, -1.5), vec2(1.5, 1.5));
}

// Bounded world-unit micro-bevel tilt strictly on exposed (convex) block edges; shared/concave stay 0.
vec2 ashfoxPomExposedBevel(vec4 edgeDist, uvec4 edgeKinds, uint convexKind, float widthM, float maxTilt) {
  float w = max(widthM, 0.001);
  float cap = max(maxTilt, 0.0);
  float b0 = edgeKinds.x == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.x, 0.0))) : 0.0;
  float b1 = edgeKinds.y == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.y, 0.0))) : 0.0;
  float b2 = edgeKinds.z == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.z, 0.0))) : 0.0;
  float b3 = edgeKinds.w == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.w, 0.0))) : 0.0;
  return clamp(vec2((b1 - b0) * cap, (b3 - b2) * cap), vec2(-cap, -cap), vec2(cap, cap));
}

// Distance-weighted contact self-shadow for recessed ledges near the refined POM hit.
float ashfoxPomContactShadow(float obstruction, float hitDepth, float nDotL, float minT, float fade) {
  if (nDotL <= 0.0 || fade <= 0.0) return 1.0;
  float occ = clamp(obstruction, 0.0, 1.0);
  float nearW = 1.0 - smoothstep(0.01, 0.12, max(minT, 0.0));
  float relief = smoothstep(0.02, 0.28, clamp(hitDepth, 0.0, 1.0));
  float weight = occ * relief * (0.45 + 0.55 * nearW) * 0.82;
  return mix(1.0, clamp(1.0 - weight, 0.14, 1.0), clamp(fade, 0.0, 1.0));
}

// Continuous displacement fade across on-screen relief [0.5, 1.5] px so near and far variants meet with no seam.
float ashfoxPomDispFade(float distM, float reliefDepthM, float projScalePx, int isOrtho) {
  if (projScalePx <= 0.0) return 1.0;
  float denom = isOrtho != 0 ? 1.0 : max(distM, 0.001);
  float dispPx = max(reliefDepthM, 0.0) * projScalePx / denom;
  return smoothstep(0.5, 1.5, dispPx);
}
// @ashfox:generated-end terrainPom

// @section vert_pars
#if defined(ASHFOX_HAS_SKY_ACCESS) || defined(ASHFOX_HAS_SKY_EXPOSURE)
attribute vec4 _sky_edge;
#endif
#ifdef ASHFOX_SCATTER_SKY_EXPOSURE
#ifndef USE_UV1
attribute vec2 uv1;
#endif
#endif
#ifdef ASHFOX_HAS_INST_WET_EXPOSURE
attribute float aAshfoxWetExposure;
#endif
#ifdef ASHFOX_DYNAMIC_WET_EXPOSURE
uniform float uAshfoxEntitySkyExposure;
#endif
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;

// @section fog
uniform vec3 uAerialHorizonBase;
uniform vec3 uAerialHorizonRayleigh;
uniform vec3 uAerialHorizonMie;
uniform vec3 uAerialUpperRayleigh;
uniform vec3 uAerialSunDir;
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialRefY;
uniform float uAerialMistAltitude;
uniform float uAerialMistDensity;
uniform float uCameraSubterraneanFactor;
uniform float uAshfoxUnderwater;
uniform float uAshfoxUnderwaterDensity;
uniform vec3 uAshfoxUnderwaterTint;

// @ashfox:generated-start aerial
// Generated from packages/library/sdk/shader-core/aerial.core.glsl (glsl); do not edit.
// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return clamp(max(1.0 - skyAccess, cameraSubterranean * 0.85), 0.0, 1.0);
}

vec3 ashfoxAerialSubShadow(vec3 scatter, float subMix) {
  return mix(scatter, vec3(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
float ashfoxHeightFogOpticalDepth(float dist, float camY, float worldY, float refY, float density, float heightFalloff) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) { return 0.0; }
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) { return rho * d; }
  float k = max(heightFalloff, 0.0);
  float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(float dist, float camY, float worldY, float refY, float density, float heightFalloff, float mistAltitude, float mistDensity, vec3 skyScatter, float skyAccess, float cameraSubterranean) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04));
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Shared zero-loop physical-sky aerial perspective, height fog, and valley mist (Three, Unity 6, Godot 4).
vec4 ashfoxEvalNativeAerial(vec3 camPos, vec3 worldPos, float refY, float density, float heightFalloff, vec2 valleyMist, vec3 horizonBase, vec3 horizonRayleigh, vec3 horizonMie, vec3 upperRayleigh, vec3 sunDir, float skyAccess, float cameraSubterranean) {
  vec3 ray = worldPos - camPos;
  float dist = length(ray);
  vec3 dir = ray / max(dist, 0.0001);
  float sunLen = length(sunDir);
  vec3 sDir = sunLen > 0.0001 ? sunDir / sunLen : vec3(0.0, 1.0, 0.0);
  float cosTheta = clamp(dot(dir, sDir), -1.0, 1.0);
  float dm = max(clamp(dir.y, 0.001, 1.0) - 0.001, 0.0);
  float phaseR = 0.0596831 * (1.0 + cosTheta * cosTheta);
  // Cornette-Shanks Mie phase with anisotropy g derived from the physical Mie-to-total scattering ratio.
  float mieRatio = length(horizonMie) / max(length(horizonRayleigh) + length(horizonMie), 0.0001);
  float g = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  float g2 = g * g;
  float phaseM = 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
  vec3 rVec = mix(horizonRayleigh, upperRayleigh, clamp(dm / 0.139, 0.0, 1.0));
  vec3 mVec = horizonMie / (1.0 + dm * 38.0);
  vec3 scatter = max(horizonBase + rVec * phaseR + mVec * phaseM, vec3(0.0, 0.0, 0.0));
  return ashfoxEvalAerialFog(dist, camPos.y, worldPos.y, refY, density, heightFalloff, valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean);
}
// @ashfox:generated-end aerial
vec4 worldFog(vec3 worldPos, float access) {
  float distM = length(worldPos - cameraPosition);
  // Bring forward Mie atmospheric glare closer to the camera so backlit masonry picks up subtle haze.
  float mieFade = smoothstep(6.0, 72.0, distM);
  return ashfoxEvalNativeAerial(cameraPosition, worldPos, uAerialRefY, uAerialFogDensity, uAerialHeightFalloff, vec2(uAerialMistAltitude, uAerialMistDensity), uAerialHorizonBase, uAerialHorizonRayleigh, uAerialHorizonMie * mieFade, uAerialUpperRayleigh, uAerialSunDir, access, uCameraSubterraneanFactor);
}

// @section vert_body
#include <worldpos_vertex>
#ifdef ASHFOX_HAS_SKY_ACCESS
vAshfoxSkyAccess = clamp(_sky_edge.x, 0.03, 1.0);
#else
vAshfoxSkyAccess = 1.0;
#endif
#ifdef ASHFOX_HAS_SKY_EXPOSURE
vAshfoxSkyExposure = clamp(_sky_edge.y, 0.0, 1.0);
#elif defined(ASHFOX_SCATTER_SKY_EXPOSURE)
vAshfoxSkyExposure = clamp(uv1.x, 0.0, 1.0);
#elif defined(ASHFOX_HAS_INST_WET_EXPOSURE)
vAshfoxSkyExposure = clamp(aAshfoxWetExposure, 0.0, 1.0);
#elif defined(ASHFOX_DYNAMIC_WET_EXPOSURE)
vAshfoxSkyExposure = clamp(uAshfoxEntitySkyExposure, 0.0, 1.0);
#else
vAshfoxSkyExposure = 1.0;
#endif
vec4 aerialWp = vec4(transformed, 1.0);
vec3 ashfoxWetObjN = objectNormal;
#ifdef USE_BATCHING
aerialWp = batchingMatrix * aerialWp;
#endif
#ifdef USE_INSTANCING
aerialWp = instanceMatrix * aerialWp;
ashfoxWetObjN = mat3(instanceMatrix) * ashfoxWetObjN;
#endif
aerialWp = modelMatrix * aerialWp;
vAshfoxWetPos = aerialWp.xyz;
vAshfoxWetNorm = normalize(mat3(modelMatrix) * ashfoxWetObjN);


// @section frag_pars
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;
uniform float uAshfoxRainIntensity;
uniform float uRainHaze;
uniform float uAshfoxSurfaceWetness;
uniform float uAshfoxSnowIntensity;
uniform float uAshfoxPuddleCoverage;
uniform float uAshfoxRippleTime;
uniform vec4 uAshfoxLampHazeParams;
uniform vec3 uAshfoxLampHazeCoolTint;
uniform sampler2D uAshfoxShoreMap;
uniform vec4 uAshfoxShoreBounds;
uniform vec4 uAshfoxShoreRange;
uniform vec4 uAshfoxWetTuning;
uniform vec4 uAshfoxWetRipple;

#ifndef ASHFOX_SHARED_NOISE
#define ASHFOX_SHARED_NOISE
// @ashfox:generated-start noise
// Generated from packages/library/sdk/shader-core/noise.core.glsl (glsl); do not edit.
// Pure value-noise kernels shared by sky clouds, wetness ripples and terrain detail.
float ashfoxHash21(vec2 p) {
  vec3 p3 = fract(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float ashfoxValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxHash21(i);
  float b = ashfoxHash21(i + vec2(1.0, 0.0));
  float c = ashfoxHash21(i + vec2(0.0, 1.0));
  float d = ashfoxHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxFbm2(vec2 p, float gain) {
  vec2 q = p;
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += amp * ashfoxValueNoise(q);
    q = q * 2.02 + vec2(17.0, 9.2);
    amp *= gain;
  }
  return sum;
}
// @ashfox:generated-end noise
#endif
// @ashfox:generated-start wetness
// Generated from packages/library/sdk/shader-core/wetness.core.glsl (glsl); do not edit.
// Global rain wetness PBR; requires noise.
// Rain is gated strictly by _SKY_EXPOSURE; the cave-only _SKY_ACCESS never gates rain.
float ashfoxWetSkyMask(float skyExposure, float surfaceWetness, float dryCutoff) {
  if (surfaceWetness <= 0.0 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  return clamp(surfaceWetness, 0.0, 1.0) * smoothstep(dryCutoff, 1.0, skyExposure);
}

float ashfoxWetPuddleMask(float wetMask, float puddleCoverage, float cavity, float upFacing) {
  if (wetMask <= 0.0 || puddleCoverage <= 0.0) {
    return 0.0;
  }
  float level = smoothstep(0.85, 0.97, upFacing);
  float threshold = 1.0 - puddleCoverage;
  return wetMask * level * smoothstep(threshold - 0.08, threshold + 0.08, cavity);
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float freq = max(frequencySpeed.x, 0.1) * 1.15;
  float phase = time * frequencySpeed.y * 6.2831853;
  float w1 = ashfoxValueNoise(worldXZ * 1.65 + vec2(time * 0.31, -time * 0.23));
  float w2 = ashfoxValueNoise(worldXZ * 2.25 + vec2(-time * 0.27, time * 0.37));
  float p1 = dot(worldXZ, vec2(0.8660, 0.5000)) * freq - phase + w1 * 6.2831853;
  float p2 = dot(worldXZ, vec2(-0.5000, 0.8660)) * (freq * 1.17) - phase * 1.23 + w2 * 6.2831853;
  float p3 = dot(worldXZ, vec2(0.2588, -0.9659)) * (freq * 1.37) + phase * 0.89 + (w1 - w2) * 4.712389;
  vec2 grad = vec2(0.8660, 0.5000) * cos(p1) + vec2(-0.5000, 0.8660) * cos(p2) * 0.85 + vec2(0.2588, -0.9659) * cos(p3) * 0.7;
  float amp = rain * 0.18;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
}

float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
  float vertical = 1.0 - clamp(abs(upFacing), 0.0, 1.0);
  return wetMask * vertical * viewFresnel * gain;
}

float ashfoxWetShoreMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float skyExposure, float dryCutoff) {
  if (shoreProximity <= 0.001 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  float shoreH = worldY - localWaterY;
  if (shoreH < -0.05 || shoreH > 0.35) {
    return 0.0;
  }
  float heightFade = 1.0 - smoothstep(0.0, 0.35, max(shoreH, 0.0));
  float expFade = smoothstep(dryCutoff, 1.0, skyExposure);
  return clamp(shoreProximity, 0.0, 1.0) * heightFade * 0.85 * smoothstep(0.05, 0.45, upFacing) * expFade;
}

void ashfoxApplyWetnessPbr(inout vec3 albedo, inout float roughness, inout vec3 normal, float wetMask, float puddleMask, float porosity, vec4 darkenDropMinFlatten) {
  if (wetMask <= 0.0 && puddleMask <= 0.0) {
    return;
  }
  albedo *= 1.0 - darkenDropMinFlatten.x * clamp(porosity, 0.0, 1.0) * wetMask;
  float wetRough = max(roughness * (1.0 - darkenDropMinFlatten.y * wetMask), darkenDropMinFlatten.z);
  roughness = mix(min(roughness, wetRough), darkenDropMinFlatten.z, puddleMask);
  normal = normalize(mix(normal, vec3(0.0, 1.0, 0.0), vec3(clamp(darkenDropMinFlatten.w * puddleMask, 0.0, 1.0))));
}
// @ashfox:generated-end wetness

// Capillary shoreline bank saturation: independent of rain shelter, rises on vertical and horizontal
// banks strictly inside [0, bandH] above localWaterY, and stays strictly 0 on upper walls.
float ashfoxBankCapillaryMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float porosity) {
  float prox = clamp(shoreProximity, 0.0, 1.0);
  if (prox <= 0.001) return 0.0;
  float shoreH = worldY - localWaterY;
  float bandH = mix(0.28, 0.60, clamp(porosity, 0.0, 1.0));
  if (shoreH < -0.08 || shoreH > bandH) return 0.0;
  float rise = 1.0 - smoothstep(0.06, bandH, max(shoreH, 0.0));
  float sideOrTop = smoothstep(-0.25, -0.02, upFacing);
  return prox * rise * sideOrTop;
}

// Linear-space porous darkening with internal-reflection chroma deepening (never brightens any channel).
vec3 ashfoxPorousWetAlbedo(vec3 albedo, float wetAmt, float porosity, float darkenGain) {
  float strength = clamp(wetAmt * clamp(porosity, 0.0, 1.0), 0.0, 1.0);
  if (strength <= 0.001) return albedo;
  vec3 safeAlb = clamp(albedo, vec3(0.0), vec3(1.0));
  vec3 deep = pow(max(safeAlb, vec3(0.0001)), vec3(1.0 + 0.34 * strength));
  float atten = 1.0 - clamp(darkenGain * strength, 0.0, 0.84);
  return clamp(min(deep * atten, safeAlb), vec3(0.0), vec3(1.0));
}

// @section wetness_body
#ifdef ASHFOX_TERRAIN_FLAGS
if ((ashfoxSurfaceFlags & 16u) == 0u && uAshfoxSnowIntensity > 0.0) {
  float snowCover = ashfoxWetSkyMask(vAshfoxSkyExposure, uAshfoxSnowIntensity, uAshfoxWetRipple.w)
    * max(normalize(vAshfoxWetNorm).y, 0.0);
  material.diffuseColor = mix(material.diffuseColor, vec3(0.9), snowCover);
  material.diffuseContribution = material.diffuseColor * (1.0 - material.metalness);
  material.roughness = mix(material.roughness, 0.9, snowCover);
}
if ((ashfoxSurfaceFlags & 8u) == 0u)
#endif
if (uAshfoxSurfaceWetness > 0.0 || uAshfoxShoreRange.z > 0.5) {
  vec3 ashfoxWetN = normalize(vAshfoxWetNorm);
  float ashfoxUpFacing = clamp(ashfoxWetN.y, -1.0, 1.0);
  float ashfoxSkyExp = clamp(vAshfoxSkyExposure, 0.0, 1.0);
  float ashfoxPorosity = (1.0 - material.metalness) * clamp(material.roughness, 0.15, 1.0);
  float ashfoxHasBasin = 0.0;
  float ashfoxBasinPot = 0.0;
  float ashfoxSurfAffinity = 0.0;
  float ashfoxSurfHeight = 0.5;
#ifdef ASHFOX_TERRAIN_FLAGS
  if ((ashfoxSurfaceFlags & 64u) != 0u) {
    ashfoxHasBasin = 1.0;
    ashfoxBasinPot = ashfoxPomBasinPotential(ashfoxNormAlpha, ashfoxSurfaceFlags);
    ashfoxPorosity = ashfoxSurfacePorosity(ashfoxSurfaceFlags, ashfoxPorosity);
    ashfoxSurfAffinity = ashfoxSurfacePuddleAffinity(ashfoxSurfaceFlags, 0.0);
  }
  ashfoxSurfHeight = ashfoxOrmh.a;
#endif
  // Precipitation strictly respects shelter (_SKY_EXPOSURE); bank capillary rise does not.
  float ashfoxRainWet = ashfoxWetSkyMask(ashfoxSkyExp, uAshfoxSurfaceWetness, uAshfoxWetRipple.w);
  float ashfoxShoreWet = 0.0;
  if (uAshfoxShoreRange.z > 0.5) {
    vec2 ashfoxShoreUv = (vAshfoxWetPos.xz - uAshfoxShoreBounds.xy) * uAshfoxShoreBounds.zw;
    if (ashfoxShoreUv.x >= 0.0 && ashfoxShoreUv.x <= 1.0 && ashfoxShoreUv.y >= 0.0 && ashfoxShoreUv.y <= 1.0) {
      vec4 ashfoxShoreTex = texture2D(uAshfoxShoreMap, ashfoxShoreUv);
      float ashfoxLocalWaterY = uAshfoxShoreRange.x + ((ashfoxShoreTex.r * 65280.0 + ashfoxShoreTex.g * 255.0) / 65535.0) * uAshfoxShoreRange.y;
      ashfoxShoreWet = ashfoxBankCapillaryMask(vAshfoxWetPos.y, ashfoxLocalWaterY, ashfoxShoreTex.b, ashfoxUpFacing, ashfoxPorosity);
    }
  }
  // Separate absorbed moisture from pooled water film coverage (no uniform varnish).
  float ashfoxRainAbsorb = ashfoxRainWet * mix(0.48, 1.0, max(ashfoxUpFacing, 0.0));
  float ashfoxAbsorbWet = max(ashfoxRainAbsorb, ashfoxShoreWet);
  float ashfoxPoolMask = 0.0;
  if (ashfoxRainWet > 0.0 && uAshfoxPuddleCoverage > 0.0) {
#ifdef ASHFOX_TERRAIN_FLAGS
    if (ashfoxHasBasin > 0.5) {
      float ashfoxRawPool = ashfoxPooledPuddleCoverage(ashfoxBasinPot, ashfoxSurfAffinity, ashfoxPorosity, ashfoxRainWet, uAshfoxPuddleCoverage, ashfoxUpFacing);
      float ashfoxMacroPool = smoothstep(0.18, 0.62, 0.62 * ashfoxValueNoise(vAshfoxWetPos.xz * 0.23 + vec2(3.1, 7.4)) + 0.38 * ashfoxValueNoise(vAshfoxWetPos.xz * 0.87));
      float ashfoxFill = clamp(max(ashfoxRawPool * 1.35, ashfoxBasinPot * ashfoxRainWet * uAshfoxPuddleCoverage * 0.9) * mix(0.45, 1.0, ashfoxMacroPool), 0.0, 1.0);
      // Water pools in low mortar/joints first, leaving raised stone/brick crowns drier and readable.
      float ashfoxLowMask = 1.0 - smoothstep(mix(0.18, 0.48, ashfoxFill), mix(0.32, 0.68, ashfoxFill), ashfoxSurfHeight);
      ashfoxPoolMask = smoothstep(0.08, 0.55, ashfoxFill * ashfoxLowMask);
    } else
#endif
    {
      float ashfoxCavity = 0.55 * ashfoxValueNoise(vAshfoxWetPos.xz * 0.38) + 0.45 * ashfoxValueNoise(vAshfoxWetPos.xz * 1.45);
      float ashfoxLegacy = ashfoxWetPuddleMask(ashfoxRainWet, uAshfoxPuddleCoverage * 0.68, ashfoxCavity, ashfoxUpFacing);
      ashfoxPoolMask = ashfoxLegacy * (1.0 - smoothstep(0.28, 0.64, ashfoxSurfHeight)) * 0.85;
    }
  }
  if (ashfoxAbsorbWet > 0.001 || ashfoxPoolMask > 0.001) {
    float ashfoxWetAmt = clamp(max(ashfoxAbsorbWet, ashfoxPoolMask), 0.0, 1.0);
    float ashfoxDarkenGain = mix(clamp(uAshfoxWetTuning.x * 1.9, 0.0, 0.82), 0.88, clamp(ashfoxShoreWet, 0.0, 1.0));
    if (ashfoxPoolMask > 0.001 && ashfoxShoreWet < ashfoxPoolMask) {
      ashfoxDarkenGain = min(0.88, ashfoxDarkenGain + 0.10 * ashfoxPoolMask);
    }
    vec3 ashfoxWetAlbedo = ashfoxPorousWetAlbedo(material.diffuseColor, ashfoxWetAmt, ashfoxPorosity, ashfoxDarkenGain);
    // Keep capillary shoreline band visibly darker than rain-damp vertical stone/brick even during heavy rain.
    if (ashfoxShoreWet > 0.05 && ashfoxRainAbsorb > 0.001) {
      ashfoxWetAlbedo *= 1.0 - 0.30 * ashfoxShoreWet * ashfoxPorosity;
    }
    // Absorbed moisture drops roughness via spec tuning while retaining stone/wood grain;
    // pooled grooves and shoreline contact reach crisp glossy film roughness.
    float ashfoxDampRough = material.roughness * (1.0 - uAshfoxWetTuning.y * ashfoxAbsorbWet * mix(0.45, 1.0, ashfoxPorosity));
    ashfoxDampRough = max(ashfoxDampRough, max(uAshfoxWetTuning.z, 0.18));
    float ashfoxCapRough = mix(material.roughness, max(uAshfoxWetTuning.z, 0.12), ashfoxShoreWet * mix(0.35, 1.0, ashfoxPorosity));
    float ashfoxBaseRough = min(min(material.roughness, ashfoxDampRough), ashfoxCapRough);
    float ashfoxFinalRough = mix(ashfoxBaseRough, uAshfoxWetTuning.z, ashfoxPoolMask);
    if (ashfoxPoolMask > 0.001 && uAshfoxRainIntensity > 0.001 && uAshfoxWetRipple.y > 0.0) {
      vec3 ashfoxRipN = ashfoxWetRippleNormal(vAshfoxWetPos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, uAshfoxWetRipple.xy);
      ashfoxWetN = normalize(mix(ashfoxWetN, ashfoxRipN, clamp(ashfoxPoolMask * 0.55, 0.0, 0.55)));
    }
    material.diffuseColor = ashfoxWetAlbedo;
    material.diffuseContribution = ashfoxWetAlbedo * (1.0 - material.metalness);
    material.roughness = clamp(ashfoxFinalRough, uAshfoxWetTuning.z, 1.0);
    if (ashfoxPoolMask > 0.001) {
      material.specularColor = mix(material.specularColor, vec3(0.075), ashfoxPoolMask);
      material.specularColorBlended = mix(material.specularColor, material.diffuseColor, material.metalness);
      vec3 ashfoxWetViewN = normalize((viewMatrix * vec4(ashfoxWetN, 0.0)).xyz);
      normal = normalize(mix(normal, ashfoxWetViewN, clamp(ashfoxPoolMask * uAshfoxWetTuning.w, 0.0, 1.0)));
    }
  }
}

// @section lights_body
#include <aomap_fragment>
float ashfoxSkyAtten = clamp(vAshfoxSkyAccess, 0.03, 1.0);
reflectedLight.indirectDiffuse *= ashfoxSkyAtten;
reflectedLight.indirectSpecular *= ashfoxSkyAtten;
float ashfoxIblDesat = clamp(uRainHaze, 0.0, 1.0) * 0.72;
if (ashfoxIblDesat > 0.001) {
  vec3 ashfoxIblLuma = vec3(0.2126, 0.7152, 0.0722);
  reflectedLight.indirectDiffuse = mix(
    reflectedLight.indirectDiffuse,
    vec3(dot(reflectedLight.indirectDiffuse, ashfoxIblLuma)),
    ashfoxIblDesat
  );
  reflectedLight.indirectSpecular = mix(
    reflectedLight.indirectSpecular,
    vec3(dot(reflectedLight.indirectSpecular, ashfoxIblLuma)),
    ashfoxIblDesat
  );
}

// @section frag_body
#ifdef USE_FOG
  vec4 fog = worldFog(vAshfoxWetPos, vAshfoxSkyAccess);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fog.rgb, fog.a);
#endif
// Extinction-bounded analytical point-light haze clamped strictly inside each lamp's local sphere
// so warm lanterns cast tight HDR halos without washing distant hills or flat midtones yellow.
#if ( NUM_POINT_LIGHTS > 0 )
{
  float ashfoxHazeSigma = uAshfoxLampHazeParams.x;
  float ashfoxLocalExt = max(uAshfoxLampHazeParams.y, 0.01);
  float ashfoxRangeScale = clamp(uAshfoxLampHazeParams.z, 0.1, 1.0);
  float ashfoxHdrCap = max(uAshfoxLampHazeParams.w, 0.0);
  if (ashfoxHazeSigma > 0.0005 && ashfoxHdrCap > 0.0005 && uAshfoxUnderwater <= 0.001) {
    vec3 ashfoxRay = -vViewPosition;
    float ashfoxFragDist = length(ashfoxRay);
    if (ashfoxFragDist > 0.05) {
      vec3 ashfoxRayDir = ashfoxRay / ashfoxFragDist;
      float ashfoxAirExtSigma = max(uAerialFogDensity, 0.0);
      vec3 ashfoxWarmHaze = vec3(0.0);
      for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
        vec3 toL = pointLights[i].position;
        float maxD = pointLights[i].distance > 0.0 ? pointLights[i].distance : 18.0;
        float localR = min(maxD * ashfoxRangeScale, 11.5);
        float t0 = clamp(dot(toL, ashfoxRayDir), 0.0, ashfoxFragDist);
        vec3 perp = toL - ashfoxRayDir * t0;
        float d2 = dot(perp, perp);
        if (d2 >= localR * localR) continue;
        float dPerp = sqrt(d2);
        // Integrate only across the chord intersecting this lamp's local scattering sphere.
        float rChord = sqrt(max(localR * localR - d2, 0.0));
        float tEnter = max(0.0, t0 - rChord);
        float tExit = min(ashfoxFragDist, t0 + rChord);
        if (tExit <= tEnter) continue;
        float visGate = 1.0 - smoothstep(localR * 0.25, localR, dPerp);
        float distGate = 1.0 - smoothstep(localR * 1.4, max(localR * 2.9, 24.0), ashfoxFragDist);
        float behindGate = 1.0 - smoothstep(t0 + localR * 0.65, t0 + localR * 2.1, ashfoxFragDist);
        float vis = visGate * mix(0.22, 1.0, max(distGate, behindGate));
        if (vis <= 0.001) continue;
        float b = sqrt(max(d2, 0.22));
        float scat = (atan((tExit - t0) / b) + atan((t0 - tEnter) / b)) / b;
        float ext = exp(-(t0 * ashfoxAirExtSigma + dPerp * ashfoxLocalExt));
        ashfoxWarmHaze += pointLights[i].color * (scat * vis * ext * ashfoxHazeSigma * 0.095);
      }
      // Keep warm point-light haze separate from cool night skylight and roll off softly in HDR.
      float ashfoxCoolLuma = dot(uAshfoxLampHazeCoolTint, vec3(0.2126, 0.7152, 0.0722));
      vec3 ashfoxRainTint = mix(uAshfoxLampHazeCoolTint, vec3(ashfoxCoolLuma), clamp(uAshfoxRainIntensity, 0.0, 1.0) * 0.88);
      vec3 ashfoxCoolSub = ashfoxRainTint * (1.0 - exp(-ashfoxFragDist * ashfoxAirExtSigma)) * 0.025;
      vec3 ashfoxCapped = ashfoxWarmHaze / (vec3(1.0) + ashfoxWarmHaze / max(ashfoxHdrCap, 0.001));
      gl_FragColor.rgb += ashfoxCapped + ashfoxCoolSub * (1.0 - clamp(dot(ashfoxCapped, vec3(0.2126, 0.7152, 0.0722)) * 2.0, 0.0, 1.0));
    }
  }
}
#endif
if (uAshfoxUnderwater > 0.001) {
  float uwDist = length(vAshfoxWetPos - cameraPosition);
  float uwFog = 1.0 - exp(-uwDist * uAshfoxUnderwaterDensity);
  vec3 uwCol = mix(
    gl_FragColor.rgb * vec3(0.45, 0.88, 0.96),
    uAshfoxUnderwaterTint * 1.35,
    clamp(0.26 + uwFog * 0.68, 0.0, 0.94)
  );
  gl_FragColor.rgb = mix(gl_FragColor.rgb, uwCol, uAshfoxUnderwater);
}
