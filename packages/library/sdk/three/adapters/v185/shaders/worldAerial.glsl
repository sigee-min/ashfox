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
#ifndef ASHFOX_SHARED_SURFACE
#define ASHFOX_SHARED_SURFACE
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
// @ashfox:generated-start terrainCrevice
// Generated from packages/library/sdk/shader-core/terrainCrevice.core.glsl (glsl); do not edit.
// Gentle angle-aware direct crevice attenuation: exposed faces (ao=1) stay 1.0,
// grazing light deepens cavities slightly more than overhead light.
float ashfoxPomDirectCrevice(float ao, float nDotL) {
  if (nDotL <= 0.0) return 1.0;
  float cavity = 1.0 - clamp(ao, 0.0, 1.0);
  float strength = mix(0.45, 0.18, clamp(nDotL, 0.0, 1.0));
  return clamp(1.0 - cavity * strength, 0.55, 1.0);
}

// Darkens ambient bounce inside recessed mortar/bevel cavities while preserving raised faces.
float ashfoxPomCavityAmbient(float ao, float heightNorm, float sunTransmission) {
  float crevice = 1.0 - clamp(ao, 0.0, 1.0);
  float low = 1.0 - smoothstep(0.14, 0.56, clamp(heightNorm, 0.0, 1.0));
  float occ = clamp(1.0 - sunTransmission, 0.0, 1.0);
  return clamp(1.0 - max(crevice * (0.45 + 0.55 * low), occ * low * 0.55), 0.22, 1.0);
}

// Chan 2018 micro-shadowing aperture: attenuates direct light (sun, moon, lamps) in recessed
// material crevices using authored per-texel AO (ao = 1 stays strictly 1.0).
float ashfoxMicroShadow(float nDotL, float ao) {
  float a = clamp(ao, 0.0, 1.0);
  return clamp(clamp(nDotL, 0.0, 1.0) + 2.0 * a * a - 1.0, 0.0, 1.0);
}

// Lagarde & de Rousiers (Frostbite 2014) specular occlusion from view angle, AO and roughness.
float ashfoxSpecularOcclusion(float nDotV, float ao, float roughness) {
  float nv = clamp(nDotV, 0.0, 1.0);
  float a = clamp(ao, 0.0, 1.0);
  float r = clamp(roughness, 0.0, 1.0);
  return clamp(pow(max(nv + a, 0.0001), exp2(-16.0 * r - 1.0)) - 1.0 + a, 0.0, 1.0);
}

// Joint crevice factor from authored per-texel AO and height (0 on raised open faces).
float ashfoxCreviceFactor(float ao, float heightNorm) {
  float occ = 1.0 - clamp(ao, 0.0, 1.0);
  float low = 1.0 - smoothstep(0.16, 0.72, clamp(heightNorm, 0.0, 1.0));
  return clamp(occ * 0.62 + low * 0.38, 0.0, 1.0);
}

// Dry crevice dirt response (x = albedo multiplier, y = positive roughness delta).
vec2 ashfoxCreviceDirt(float dirtAmount) {
  float d = clamp(dirtAmount, 0.0, 1.0);
  return vec2(1.0 - d * 0.42, d * 0.22);
}

// Capillary water retained in recessed joints when wet (strictly 0 when dry, monotonic in wetness).
float ashfoxCreviceWater(float wetness, float ao, float heightNorm) {
  float w = clamp(wetness, 0.0, 1.0);
  if (w <= 0.001) return 0.0;
  return clamp(w + (1.0 - w) * ashfoxCreviceFactor(ao, heightNorm) * w, 0.0, 1.0);
}
// @ashfox:generated-end terrainCrevice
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

vec2 ashfoxPomClamp(vec2 origin, vec2 offsetUv, float depth, vec4 bounds) {
  vec2 limitUv = vec2(depth, depth);
  return clamp(origin + offsetUv, max(origin - limitUv, bounds.xy), min(origin + limitUv, bounds.zw));
}

float ashfoxPomAo(float ao) {
  return mix(1.0, clamp(ao, 0.0, 1.0), 0.85);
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
#endif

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

// Canonical clear near-air distance (m) matching ART_DIRECTION_BOUNDS.clearAirMinM.
const float ASHFOX_AERIAL_CLEAR_AIR_M = 40.0;

// Exponential height fog + optional valley mist starting at ASHFOX_AERIAL_CLEAR_AIR_M along the ray.
// Returns vec4(inscatter, fogAlpha) with exact (0, 0, 0, 0) (T=1, scatter=0) up to 40 m.
vec4 ashfoxEvalAerialFog(float dist, float camY, float worldY, float refY, float density, float heightFalloff, float mistAltitude, float mistDensity, vec3 skyScatter, float skyAccess, float cameraSubterranean) {
  if (dist <= ASHFOX_AERIAL_CLEAR_AIR_M) { return vec4(0.0, 0.0, 0.0, 0.0); }
  float y0 = mix(camY, worldY, ASHFOX_AERIAL_CLEAR_AIR_M / dist);
  float segDist = dist - ASHFOX_AERIAL_CLEAR_AIR_M;
  float od = ashfoxHeightFogOpticalDepth(segDist, y0, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(segDist, y0, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04));
  if (od <= 0.0) { return vec4(0.0, 0.0, 0.0, 0.0); }
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Shared zero-loop physical-sky aerial perspective, height fog, and valley mist (Three.js).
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
  return ashfoxEvalNativeAerial(cameraPosition, worldPos, uAerialRefY, uAerialFogDensity, uAerialHeightFalloff, vec2(uAerialMistAltitude, uAerialMistDensity), uAerialHorizonBase, uAerialHorizonRayleigh, uAerialHorizonMie, uAerialUpperRayleigh, uAerialSunDir, access, uCameraSubterraneanFactor);
}

// @section vert_body
#include <worldpos_vertex>
#ifdef ASHFOX_HAS_SKY_ACCESS
vAshfoxSkyAccess = clamp(_sky_edge.x, 0.0, 1.0);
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


// @section room_lookup
uniform highp sampler2D uAshfoxRooms;
uniform float uAshfoxRoomCell;

vec4 ashfoxRoomData(int at) {
  return texelFetch(uAshfoxRooms, ivec2(at & 255, at >> 8), 0);
}

int ashfoxReceiverRoom(vec3 p, vec3 normal) {
  if (uAshfoxRoomCell == 0.0) return 0;
  ivec2 cell = ivec2(floor(p.xz / uAshfoxRoomCell));
  int reveal = 0;
  ivec2 range = ivec2(ashfoxRoomData((cell.x + 31 * cell.y) & 255).xy);
  for (int i = range.x; i < range.y; ++i) {
    vec4 entry = ashfoxRoomData(i);
    if (p.y < entry.z) continue;
    ivec2 room = ivec2(entry.xy);
    vec3 lo = ashfoxRoomData(room.x).xyz;
    vec4 hi = ashfoxRoomData(room.x + 1);
    if (any(lessThan(p.xz,lo.xz)) || any(greaterThan(p.xz,hi.xz))) continue;
    if (p.y >= lo.y && p.y <= hi.y) return room.x;
    if (p.y >= lo.y) continue;
    // The adjoining throat already has disjoint panes with blockers removed.
    // Axial faces choose a floor by normal, side walls split at mid-slab.
    for (int j = room.x + 3; j < int(ashfoxRoomData(room.x).w); j += 3) {
      if (ashfoxRoomData(j+2).y >= 0.0) continue;
      vec4 a = ashfoxRoomData(j);
      vec3 b = ashfoxRoomData(j+1).xyz;
      if (any(lessThan(p,a.xyz)) || any(greaterThanEqual(p,b))) continue;
      vec3 mid = (a.xyz+b)*0.5;
      bool side = abs(normal.y) < 0.001;
      if (side && dot(mid-p,normal) <= 0.0) continue;
      int floorRoom = (side ? p.y >= mid.y : normal.y > 0.0) ? room.x : int(a.w);
      if (all(greaterThanEqual(p.xz,ashfoxRoomData(floorRoom).xz)) &&
          all(lessThan(p.xz,ashfoxRoomData(floorRoom+1).xz))) reveal = floorRoom;
    }
    if (normal.y < -0.001) continue;
    // Only the empty slices facing into the loft are receivers.
    for (int j = 0; j < room.y; ++j) {
      int k = int(abs(hi.w)) + 2*j;
      vec3 a = ashfoxRoomData(k).xyz, b = ashfoxRoomData(k+1).xyz;
      if (all(greaterThanEqual(p,a)) && all(lessThan(p,b)) &&
          dot((a+b)*0.5-p,normal) > 0.0) reveal = room.x;
    }
  }
  return reveal;
}

uniform mat4 uViewToRoom;
bool ashfoxViewInRoom(vec3 position, vec3 normal) {
  if (uAshfoxRoomCell == 0.0) return false;
  vec3 p = (uViewToRoom * vec4(position,1.0)).xyz;
  vec3 n = normalize(mat3(uViewToRoom) * normal);
  return ashfoxReceiverRoom(p + n * (uAshfoxRoomCell * 0.00025), n) != 0;
}

// @section frag_pars
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;
uniform float uAshfoxRainIntensity;
uniform float uAshfoxSurfaceWetness;
uniform float uAshfoxSnowIntensity;
uniform float uAshfoxPuddleCoverage;
uniform float uAshfoxRippleTime;
uniform vec4 uAshfoxLampHazeParams;
#define ASHFOX_ROOM_LIGHT
uniform mat4 uAshfoxLampFrame;
uniform vec2 uAshfoxRoomLight; // lux per scene unit, elapsed seconds
uniform vec3 uAshfoxRoomSky;
uniform vec3 uAshfoxRoomAlbedo;
// Isotropic flux is 4πI. Only the room returns after the first pass are
// indirect, and BRDF_Lambert converts incident irradiance to radiance.
vec3 ashfoxRoomBounce(vec3 incident, float d2, vec2 room) {
  return incident * (4.0*PI*d2*(room.y-1.0) / (room.x + 4.0*PI*d2));
}

vec2 ashfoxRoomHit(vec3 p, vec3 d, vec3 lo, vec3 hi) {
  vec3 inv = 1.0 / mix(d, vec3(1e-7), lessThan(abs(d), vec3(1e-7)));
  vec3 a = (lo - p) * inv, b = (hi - p) * inv;
  vec3 nearT = min(a,b), farT = max(a,b);
  return vec2(max(max(nearT.x, nearT.y), nearT.z), min(min(farT.x, farT.y), farT.z));
}

// A partition isolates the source completely. A tread shadows only direct light.
const int ASHFOX_PARTITION = 2;
int ashfoxRoomShadow(int at, vec3 p, vec3 d, bool direct) {
  int start = int(ashfoxRoomData(at).w);
  int end = int(ashfoxRoomData(at + 1).w);
  int flight = end;
  if (end < 0) {
    end = -end - 2;
    vec4 lo = ashfoxRoomData(end);
    vec3 hi = ashfoxRoomData(end+1).xyz;
    flight = int(lo.w);
    // Most loft rays stay entirely above the flight.
    if (!direct || min(p.y,p.y+d.y) >= hi.y) end = flight;
    else {
      vec2 hit = ashfoxRoomHit(p,d,lo.xyz,hi);
      if (max(hit.x,0.0) >= min(hit.y,1.0)) end = flight;
    }
  }
  for (int i = start; i < end; i += 2) {
    vec2 hit = ashfoxRoomHit(p,d,ashfoxRoomData(i).xyz,ashfoxRoomData(i+1).xyz);
    if (max(hit.x,0.0) < min(hit.y,1.0)) return i < flight ? ASHFOX_PARTITION : 1;
  }
  return 0;
}

// Both faces of the frame must clear the ray. Follow a shared wall or stair
// through its recorded peer before accepting an exterior light.
float ashfoxRoomRay(int at, vec3 p, vec3 d) {
  for (int hop = 0; hop < 4; ++hop) {
    if (ashfoxRoomShadow(at,p,d,true) != 0) return 0.0;
    int end = int(ashfoxRoomData(at).w);
    int nextRoom = -1;
    for (int i = at + 3; i < end; i += 3) {
      vec4 n = ashfoxRoomData(i+2);
      float cosine = dot(n.xyz,d);
      if (cosine <= 0.0) continue;
      vec4 lo = ashfoxRoomData(i), hi = ashfoxRoomData(i+1);
      vec2 hit = ashfoxRoomHit(p,d,lo.xyz,hi.xyz);
      if (hit.x < 0.0 || hit.y > 1.0 || (hit.y-hit.x)*cosine + 1e-4 < dot(abs(n.xyz),hi.xyz-lo.xyz)) continue;
      if (lo.w == 0.0) return hi.w;
      nextRoom = int(lo.w);
      break;
    }
    if (nextRoom < 0) break;
    at = nextRoom;
  }
  return 0.0;
}

// Projected solid angle of each clear rectangle. Skylight strikes the
// receiver directly and returns diffusely from opposing walls and ground.
vec3 ashfoxRoomSky(int at, vec3 p, vec3 normal, float inverseArea, vec3 sun, vec3 key) {
  vec3 flux = vec3(0.0);
  int end = int(ashfoxRoomData(at).w);
  for (int i = at + 3; i < end; i += 3) {
    vec4 lo = ashfoxRoomData(i), hi = ashfoxRoomData(i+1), n = ashfoxRoomData(i+2);
    vec3 d = (lo.xyz + hi.xyz)*0.5 - p;
    float r2 = max(dot(d,d), 1e-6);
    vec3 l = d * inversesqrt(r2);
    float projected = n.w * max(dot(n.xyz,l), 0.0);
    float cosine = dot(normal,l);
    int shade = ashfoxRoomShadow(at,p,d,cosine > 0.0 && projected > 0.0);
    if (shade == ASHFOX_PARTITION) continue;
    float omega = projected / (PI*r2 + projected);
    vec3 source = uAshfoxRoomSky * hi.w;
    vec3 transmitted = source;
    #if NUM_DIR_LIGHTS > 0
      if (lo.w == 0.0) transmitted += hi.w * key * max(dot(n.xyz,sun),0.0);
    #endif
    flux += transmitted * uAshfoxRoomAlbedo * (n.w * inverseArea);
    if (cosine > 0.0 && shade == 0)
      flux += source * (omega * cosine);
  }
  return flux;
}

#if NUM_POINT_LIGHTS > 0
#define ASHFOX_LAMP_ROOMS
uniform vec3 uAshfoxLampRooms[2 * NUM_POINT_LIGHTS];
// A receiver in the room stays lit even when seen through a window from outside.
bool ashfoxInLampRoom(int i, vec3 p) {
  vec3 lo = uAshfoxLampRooms[2 * i];
  vec3 hi = uAshfoxLampRooms[2 * i + 1];
  if (lo.x == hi.x) return true;
  return all(greaterThan(p, lo)) && all(lessThan(p, hi));
}

#endif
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
#ifndef ASHFOX_SHARED_WETNESS
#define ASHFOX_SHARED_WETNESS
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

vec2 ashfoxWetRingLayerGrad(vec2 worldXZ, float t, float scale, float speed, float freq) {
  vec2 uv = worldXZ * scale;
  vec2 cell = floor(uv);
  vec2 local = fract(uv);
  vec2 grad = vec2(0.0, 0.0);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 offset = vec2(float(dx), float(dy));
      vec2 id = cell + offset;
      float h0 = ashfoxHash21(id);
      float h1 = ashfoxHash21(id + vec2(17.13, 31.7));
      float h2 = ashfoxHash21(id + vec2(43.9, 11.4));
      float cycle = t * speed * (0.85 + 0.30 * h1) + h2;
      float age = fract(cycle);
      float dropSeed = floor(cycle);
      vec2 center = offset + vec2(
        0.2 + 0.6 * ashfoxHash21(id + vec2(dropSeed * 3.17, 1.3)),
        0.2 + 0.6 * ashfoxHash21(id + vec2(7.7, 19.3 + dropSeed * 5.23))
      );
      vec2 delta = local - center;
      float dist = length(delta);
      // Max radius 0.72 + half-width 0.18 = 0.90 stays strictly inside the 3x3 cell margin (> 1.18),
      // guaranteeing C1 continuity across tile and chunk boundaries.
      float radius = age * 0.72;
      float band = dist - radius;
      float ageEnv = smoothstep(0.0, 0.08, age) * (1.0 - age) * (1.0 - age);
      float radialEnv = 1.0 - smoothstep(0.0, 0.18, abs(band));
      radialEnv *= radialEnv;
      float centerFade = smoothstep(0.0, 0.06, dist);
      vec2 radialDir = delta / max(dist, 0.001);
      float amp = (0.55 + 0.45 * h0) * ageEnv * radialEnv * centerFade;
      grad += radialDir * (sin(band * freq) * amp);
    }
  }
  return grad;
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float scale = clamp(frequencySpeed.x * 0.16, 0.45, 2.2);
  float speed = frequencySpeed.y * 0.65;
  vec2 grad = ashfoxWetRingLayerGrad(worldXZ, time, scale, speed, 34.0) * 0.68
    + ashfoxWetRingLayerGrad(worldXZ + vec2(3.71, 5.19), time + 0.37, scale * 1.55, speed * 1.27, 40.0) * 0.32;
  float amp = rain * 0.22;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
}

// Shared pooled-film world normal starting from flattened (0, 1, 0),
// filtered smoothly by world-space pixel footprint so distant films stay calm.
vec3 ashfoxWetPoolNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed, float footprint) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.001 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float filterFade = 1.0 - smoothstep(0.08, 0.42, max(footprint, 0.0));
  if (filterFade <= 0.001) {
    return vec3(0.0, 1.0, 0.0);
  }
  vec3 ripN = ashfoxWetRippleNormal(worldXZ, time, rain, frequencySpeed);
  return normalize(mix(vec3(0.0, 1.0, 0.0), ripN, vec3(clamp(rain * 0.65 * filterFade, 0.0, 1.0))));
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
#endif

// @section wetness_body
vec3 ashfoxRoomN = normalize(mat3(uAshfoxLampFrame) * vAshfoxWetNorm) * (gl_FrontFacing ? 1.0 : -1.0);
vec3 ashfoxReceiver = (uAshfoxLampFrame * vec4(vAshfoxWetPos, 1.0)).xyz + ashfoxRoomN * (uAshfoxRoomCell * 0.00025);
#ifdef ASHFOX_OPEN_AIR
int ashfoxRoom = 0;
#else
int ashfoxRoom = ashfoxReceiverRoom(ashfoxReceiver, ashfoxRoomN);
#endif
float ashfoxSkyAtten = vAshfoxSkyAccess;
vec4 ashfoxRoomReturn = vec4(0.0);
int ashfoxFixtureCount = 0;
uint ashfoxVisible = 0u, ashfoxPane = 0u;
vec3 ashfoxIndirect = vec3(0.0);
vec3 ashfoxSunRay = vec3(0.0);
vec3 ashfoxKey = vec3(0.0);
#if NUM_DIR_LIGHTS > 0
float ashfoxRoomSun = 1.0;
ashfoxKey = directionalLights[0].color;
ashfoxSunRay = mat3(uAshfoxLampFrame) * transformDirectionByInverseViewMatrix(directionalLights[0].direction, viewMatrix);
#endif
if (ashfoxRoom != 0) {
  ashfoxRoomReturn = ashfoxRoomData(ashfoxRoom + 2);
  int start = int(ashfoxRoomReturn.z);
  vec3 lower = ashfoxRoomData(ashfoxRoom).xyz;
  vec3 extent = ashfoxRoomData(ashfoxRoom + 1).xyz - lower;
  ivec4 cells = ivec4(ashfoxRoomData(start));
  ivec3 grid = cells.xyz;
  ashfoxFixtureCount = cells.w;
  ivec3 idx = clamp(ivec3((ashfoxReceiver - lower)/extent*vec3(grid)),ivec3(0),grid - 1);
  uvec4 mask = uvec4(ashfoxRoomData(start + 1 + idx.x + grid.x*(idx.y+grid.y*idx.z)));
  ashfoxVisible = mask.x | (mask.y << 16u);
  ashfoxPane = mask.z | (mask.w << 16u);
  // An unpowered environment has no aperture radiance or sun ray to trace.
  bool keyOn = any(greaterThan(ashfoxKey,vec3(0.0)));
  if (keyOn || any(greaterThan(uAshfoxRoomSky,vec3(0.0))))
    ashfoxIndirect = ashfoxRoomSky(ashfoxRoom,ashfoxReceiver,ashfoxRoomN,ashfoxRoomReturn.y/ashfoxRoomReturn.x,ashfoxSunRay,ashfoxKey);
  ashfoxSkyAtten = clamp(dot(ashfoxIndirect,vec3(0.2126,0.7152,0.0722)),0.0,1.0);
  #if NUM_DIR_LIGHTS > 0
    ashfoxRoomSun = keyOn && dot(ashfoxRoomN,ashfoxSunRay) > 0.0 ? ashfoxRoomRay(ashfoxRoom,ashfoxReceiver,ashfoxSunRay*10000.0) : 0.0;
  #endif
}
#if NUM_POINT_LIGHTS > 0
uint ashfoxLampMask = 0u;
#endif
#ifdef ASHFOX_TERRAIN_FLAGS
if ((ashfoxSurfaceFlags & 16u) == 0u && uAshfoxSnowIntensity > 0.0) {
  float snowCover = ashfoxWetSkyMask(vAshfoxSkyExposure, uAshfoxSnowIntensity, uAshfoxWetRipple.w)
    * max(normalize(vAshfoxWetNorm).y, 0.0);
  material.diffuseColor = mix(material.diffuseColor, ASHFOX_SNOW_ALBEDO, snowCover);
  material.diffuseContribution = material.diffuseColor * (1.0 - material.metalness);
  material.roughness = mix(material.roughness, ASHFOX_SNOW_ROUGHNESS, snowCover);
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
  // Separate absorbed moisture from eligible pooled water-film coverage (shared with G-buffer).
  float ashfoxRainAbsorb = ashfoxRainAbsorption(ashfoxRainWet, ashfoxUpFacing);
  float ashfoxAbsorbWet = max(ashfoxRainAbsorb, ashfoxShoreWet);
#ifdef ASHFOX_TERRAIN_FLAGS
  ashfoxAbsorbWet = ashfoxCreviceWater(ashfoxAbsorbWet, ashfoxOrmh.r, ashfoxSurfHeight);
#endif
  float ashfoxPoolMask = 0.0;
#ifdef ASHFOX_TERRAIN_FLAGS
  if (ashfoxRainWet > 0.0 && uAshfoxPuddleCoverage > 0.0 && ashfoxHasBasin > 0.5) {
    float ashfoxJointPool = ashfoxSurfacePoolFilm(
      ashfoxHasBasin,
      ashfoxBasinPot,
      ashfoxSurfAffinity,
      ashfoxPorosity,
      ashfoxRainWet,
      uAshfoxPuddleCoverage,
      ashfoxUpFacing,
      ashfoxSurfHeight,
      ashfoxWeatherField.poolWeight
    );
    float ashfoxMacroPool = ashfoxMacroPoolMask(
      vAshfoxWetPos.xz,
      ashfoxHasBasin,
      ashfoxSurfAffinity,
      ashfoxPorosity,
      ashfoxRainWet,
      uAshfoxPuddleCoverage,
      ashfoxUpFacing,
      ashfoxSurfHeight
    );
    ashfoxPoolMask = max(ashfoxJointPool, ashfoxMacroPool);
  }
#endif
  if (ashfoxAbsorbWet > 0.001 || ashfoxPoolMask > 0.001) {
    float ashfoxWetAmt = clamp(max(ashfoxAbsorbWet, ashfoxPoolMask), 0.0, 1.0);
    vec3 ashfoxWetAlbedo = material.metalness < 0.5
      ? ashfoxLeknerDorfWetAlbedo(material.diffuseColor, ashfoxWetAmt, max(ashfoxPorosity, ashfoxPoolMask))
      : material.diffuseColor;
    float ashfoxFinalRough = ashfoxWetSurfaceRoughness(
      material.roughness,
      ashfoxAbsorbWet,
      ashfoxShoreWet,
      ashfoxPoolMask,
      ashfoxPorosity,
      ashfoxSurfHeight,
      uAshfoxWetTuning.y,
      ASHFOX_WET_FLOOR
    );
    // Surface water film coats eligible nonmetals (low-affinity turf/foliage stays matte),
    // flattening micro-relief normals so lamps draw coherent stretched streaks instead of 1-px glitter.
    float ashfoxLocalFilmCov = 0.0;
    if (material.metalness < 0.5) {
      ashfoxLocalFilmCov = ashfoxWetFilmCoverage(ashfoxAbsorbWet, ashfoxPoolMask, ashfoxSurfAffinity, ashfoxHasBasin);
      float ashfoxFilmRough = mix(0.16, ASHFOX_WET_FLOOR, ashfoxPoolMask);
      ashfoxFinalRough = min(ashfoxFinalRough, mix(material.roughness, ashfoxFilmRough, ashfoxLocalFilmCov));
      float ashfoxFilmF0 = mix(0.04, 0.0203732, ashfoxLocalFilmCov);
      material.specularColor = mix(material.specularColor, vec3(ashfoxFilmF0), ashfoxPoolMask > 0.001 ? ashfoxPoolMask : ashfoxLocalFilmCov * 0.5);
      material.specularColorBlended = mix(material.specularColor, ashfoxWetAlbedo, material.metalness);
    }
#ifdef ASHFOX_TERRAIN_FLAGS
    ashfoxFilmCov = ashfoxLocalFilmCov;
#endif
    material.diffuseColor = ashfoxWetAlbedo;
    material.diffuseContribution = ashfoxWetAlbedo * (1.0 - material.metalness);
    material.roughness = ashfoxFinalRough;
    float ashfoxFilmFlat = ashfoxLocalFilmCov * 0.78 * smoothstep(0.6, 0.92, ashfoxUpFacing);
    if (ashfoxFilmFlat > 0.001) {
      vec3 ashfoxFaceViewN = normalize(mat3(viewMatrix) * ashfoxWetN);
      normal = normalize(mix(normal, ashfoxFaceViewN, ashfoxFilmFlat));
    }
    if (ashfoxPoolMask > 0.001) {
      float ashfoxWetFoot = max(length(dFdx(vAshfoxWetPos.xz)), length(dFdy(vAshfoxWetPos.xz)));
      vec3 ashfoxPoolWorldN = ashfoxWetPoolNormal(
        vAshfoxWetPos.xz,
        uAshfoxRippleTime,
        uAshfoxRainIntensity,
        uAshfoxWetRipple.xy,
        ashfoxWetFoot
      );
      vec3 ashfoxWetViewN = normalize(mat3(viewMatrix) * ashfoxPoolWorldN);
      normal = normalize(mix(normal, ashfoxWetViewN, ashfoxPoolMask));
    }
  }
}

// @section lights_body
if (ashfoxRoom != 0) {
  int gridAt = int(ashfoxRoomReturn.z);
  for (int j = 1; j <= ashfoxFixtureCount; ++j) {
    vec4 lamp = ashfoxRoomData(gridAt - 2*j);
    vec3 ray = lamp.xyz - ashfoxReceiver;
    float d2 = dot(ray, ray);
    if (d2 >= lamp.w*lamp.w) continue;
    int shade = ashfoxRoomShadow(ashfoxRoom, ashfoxReceiver, ray, dot(ashfoxRoomN,ray) > 0.0);
    if (shade == ASHFOX_PARTITION) continue;
    vec4 power = ashfoxRoomData(gridAt - 2*j + 1);
    float phase = uAshfoxRoomLight.y * 3.3 + lamp.y;
    float flicker = 1.0 + power.w * (sin(phase)*0.7 + sin(phase*2.63)*0.3);
    directLight.color = power.rgb * (flicker * getDistanceAttenuation(sqrt(d2), lamp.w, 2.0) / uAshfoxRoomLight.x);
    ashfoxIndirect += ashfoxRoomBounce(directLight.color, d2, ashfoxRoomReturn.xy);
    if (shade != 0 || dot(ashfoxRoomN,ray) <= 0.0) continue;
    directLight.direction = normalize(mat3(viewMatrix) * (ray * mat3(uAshfoxLampFrame)));
    directLight.visible = true;
    RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight);
  }
  reflectedLight.indirectDiffuse = ashfoxIndirect * BRDF_Lambert(material.diffuseContribution);
} else {
  reflectedLight.indirectDiffuse *= ashfoxSkyAtten;
}
reflectedLight.indirectSpecular *= ashfoxSkyAtten;
#include <aomap_fragment>

// @section frag_body
#ifdef USE_FOG
  vec4 fog = worldFog(vAshfoxWetPos, ashfoxSkyAtten);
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
        if (ashfoxRoom == 0 ? !ashfoxInLampRoom(i, ashfoxReceiver) : (ashfoxLampMask & (1u << i)) == 0u) continue;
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
      // Keep warm point-light haze strictly additive within each lamp's local sphere; worldFog owns aerial scatter.
      vec3 ashfoxCapped = ashfoxWarmHaze / (vec3(1.0) + ashfoxWarmHaze / max(ashfoxHdrCap, 0.001));
      gl_FragColor.rgb += ashfoxCapped;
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
