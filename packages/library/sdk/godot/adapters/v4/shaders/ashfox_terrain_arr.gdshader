shader_type spatial;
render_mode fog_disabled;
// @ashfox:tuning
// @ashfox:terrain-inputs
// @ashfox:generated-start noise
// Generated from packages/library/sdk/shader-core/noise.core.glsl (gdshader); do not edit.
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

// @ashfox:generated-start surface
// Generated from packages/library/sdk/shader-core/surface.core.glsl (gdshader); do not edit.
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
// Generated from packages/library/sdk/shader-core/terrainPom.core.glsl (gdshader); do not edit.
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

// @ashfox:generated-start aerial
// Generated from packages/library/sdk/shader-core/aerial.core.glsl (gdshader); do not edit.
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

// @ashfox:generated-start wetness
// Generated from packages/library/sdk/shader-core/wetness.core.glsl (gdshader); do not edit.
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

// @ashfox:surface-host
#define ASHFOX_HAS_DIRECT_CREVICE 1
uniform float pom_proj_scale_px = 0.0;
varying vec4 voxel_face;
varying vec4 voxel_optics;
varying float v_pom_ao;

void vertex() {
	baked_light = ashfoxBake(CUSTOM3);
	voxel_face = surfaceFace(CUSTOM3.zw, CUSTOM1);
	// @ashfox:terrain-frame
	vAshfoxTView = vec3(dot(wv, voxel_t), dot(wv, voxel_b), dot(wv, wn));
	vAshfoxMacroVal = surfaceMacro(world_pos);

	float sky_access = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? CUSTOM1.x : ashfox_compute_sub_sky_access(world_pos);
	v_sky_access = sky_access;
	v_sky_exposure = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? clamp(CUSTOM0.r, 0.0, 1.0) : 1.0;
	v_wet_world_pos = world_pos;
	v_wet_world_norm = wn;

	vAshfoxAerial = ashfoxEvalNativeAerial(cam_pos, world_pos, fog_ref_y, fog_density, fog_height_falloff, valley_mist, aerial_horizon_base, aerial_horizon_rayleigh, aerial_horizon_mie, aerial_upper_rayleigh, sun_dir, sky_access, camera_subterranean_factor);
}

float ashfoxPomFetch(vec2 uv, float layer) {
	return textureLod(ormh_arr, vec3(uv, layer), 0.0).a;
}

vec3 ashfoxTerrainPomUv(vec2 origin, vec3 eye, float layer, float depth, vec4 bounds) {
	int max_steps = int(ashfoxPomEffectiveSteps(float(pom_steps)));
	float safe_vz = max(eye.z, 0.15);
	vec2 travel = -eye.xy * (depth / safe_vz);
	vec2 tex_size = vec2(max(textureSize(ormh_arr, 0).xy, ivec2(1)));
	float travel_px = length(travel * tex_size);
	if (travel_px < 0.25) return vec3(origin, 0.0);
	float h0 = ashfoxPomFetch(origin, layer);
	if (h0 >= 0.998) return vec3(origin, 0.0);
	float foot_px = max(length(dFdx(origin)), length(dFdy(origin))) * max(tex_size.x, tex_size.y);
	int min_steps = foot_px >= 1.25 ? 2 : 3;
	float desired = foot_px >= 1.0 ? travel_px / foot_px : travel_px * 1.0;
	int steps = clamp(int(ceil(desired)), min_steps, max_steps);
	float stride = 1.0 / float(steps);
	float coarse_stride = stride * 2.0;
	float hi = 1.0;
	float lo = 0.0;
	float above = max(1.0 - h0, 0.00001);
	float below = 0.0;
	int coarse_max = (steps + 1) / 2;
	for (int i = 1; i <= 16; ++i) {
		if (i > coarse_max) break;
		hi = min(1.0, float(i) * coarse_stride);
		vec2 uv = ashfoxPomClamp(origin, travel * hi, depth, bounds);
		below = hi - (1.0 - ashfoxPomFetch(uv, layer));
		if (below >= 0.0) {
			lo = max(0.0, hi - coarse_stride);
			break;
		}
		above = -below;
		lo = hi;
	}
	int max_refine = max_steps >= 32 ? 4 : 3;
	int refine_steps = (foot_px >= 1.0 || travel_px < 2.5) ? 1 : max_refine;
	for (int b = 0; b < 4; ++b) {
		if (b >= refine_steps) break;
		float mid = 0.5 * (lo + hi);
		vec2 mid_uv = ashfoxPomClamp(origin, travel * mid, depth, bounds);
		float mid_diff = mid - (1.0 - ashfoxPomFetch(mid_uv, layer));
		if (mid_diff >= 0.0) {
			hi = mid;
			below = mid_diff;
		} else {
			lo = mid;
			above = -mid_diff;
		}
	}
	float hit = clamp(mix(lo, hi, above / max(above + below, 0.00001)), 0.0, 1.0);
	return vec3(ashfoxPomClamp(origin, travel * hit, depth, bounds), hit);
}

float ashfoxPomSun(vec3 hit, vec2 origin, vec3 ray, float layer, float depth, float fade, vec4 bounds) {
	if (pom_shadow_steps == 0 || ray.z <= 0.0 || sun_dir.y <= 0.0 || hit.z <= 0.001) return 1.0;
	float obstruction = 0.0;
	float rise = hit.z / float(pom_shadow_steps);
	float stride = rise / ray.z;
	float shadow_range = min(depth * 2.5, 0.25);
	for (int i = 1; i <= pom_shadow_steps; ++i) {
		float t = float(i) * stride;
		vec2 offset_uv = hit.xy - origin + ray.xy * (t * depth);
		vec2 uv = ashfoxPomClamp(origin, offset_uv, shadow_range, bounds);
		float height = 1.0 - hit.z + float(i) * rise;
		obstruction = max(obstruction, ashfoxPomShadowStep(ashfoxPomFetch(uv, layer), height, t));
	}
	return ashfoxPomTransmission(obstruction, fade, ray.z);
}

void fragment() {
	float layer = clamp(floor(UV2.y * 255.0 + 0.5), 0.0, float(textureSize(base_arr, 0).z - 1));
	float dist = v_cam_dist;
	bool far_tier = dist > pom_mid_max;
	uvec4 kinds;
	vec4 d = surfaceDistances(UV,voxel_face,kinds);
	layer = surfaceLayer(layer,d,kinds);
	float pixel_scale = PROJECTION_MATRIX[3].w == 0.0 ? -VERTEX.z : 1.0;
	vec2 dx = v_uv_footprint.xy * pixel_scale;
	vec2 dy = v_uv_footprint.zw * pixel_scale;
	vec3 wn_face = normalize(v_wet_world_norm);
	vec2 hex_uv = ashfoxHexPlaneUv(v_wet_world_pos, wn_face);
	vec2 hex_dx = dFdx(hex_uv);
	vec2 hex_dy = dFdy(hex_uv);
	uint surf_flags = uint(surfaceLayers[int(layer)].x);
	uint mode = surfaceGates.w > 0.5 ? surf_flags & 7u : 0u;
	bool varies = mode != 0u;
	vec2 tap_uv0 = UV;
	vec2 tap_uv1 = UV;
	vec2 tap_uv2 = UV;
	vec2 tap_dx0 = dx;
	vec2 tap_dy0 = dy;
	vec2 tap_dx1 = dx;
	vec2 tap_dy1 = dy;
	vec2 tap_dx2 = dx;
	vec2 tap_dy2 = dy;
	vec4 tap_lin0 = vec4(1.0, 0.0, 0.0, 1.0);
	vec4 tap_lin1 = vec4(1.0, 0.0, 0.0, 1.0);
	vec4 tap_lin2 = vec4(1.0, 0.0, 0.0, 1.0);
	vec3 hex_w = vec3(1.0, 0.0, 0.0);
	vec2 origin = UV;
	vec4 dom_lin = vec4(1.0, 0.0, 0.0, 1.0);
	if (varies) {
		ivec2 v1, v2, v3;
		ashfoxHexLattice(hex_uv, v1, v2, v3, hex_w);
		int plane = ashfoxHexPlaneId(wn_face);
		tap_uv0 = ashfoxHexTap(hex_uv, hex_dx, hex_dy, v1, plane, mode, tap_dx0, tap_dy0, tap_lin0);
		tap_uv1 = ashfoxHexTap(hex_uv, hex_dx, hex_dy, v2, plane, mode, tap_dx1, tap_dy1, tap_lin1);
		tap_uv2 = ashfoxHexTap(hex_uv, hex_dx, hex_dy, v3, plane, mode, tap_dx2, tap_dy2, tap_lin2);
		if (hex_w.x >= hex_w.y && hex_w.x >= hex_w.z) {
			origin = tap_uv0;
			dom_lin = tap_lin0;
		} else if (hex_w.y >= hex_w.z) {
			origin = tap_uv1;
			dom_lin = tap_lin1;
		} else {
			origin = tap_uv2;
			dom_lin = tap_lin2;
		}
	}
	vec2 sample_uv = origin;
	sun_transmission = 1.0;
	float pom_fade_val = 0.0;
	float pom_depth_val = 0.0;
	float pom_ray_offset_m = 0.0;
	float tile_px = float(textureSize(base_arr, 0).x);
	if (pom_steps > 0 && dist < pom_fade_end) {
		int pom_is_ortho = PROJECTION_MATRIX[3][3] == 1.0 ? 1 : 0;
		pom_depth_val = pom_depth_m[int(layer)];
		float fade = ashfoxPomDistanceFade(dist, pom_fade_start, pom_fade_end) * ashfoxPomDispFade(dist, pom_depth_val, pom_proj_scale_px, pom_is_ortho);
		fade *= ashfoxPomEdgeFade(v_wet_world_pos, wn_face, tile_px);
		pom_fade_val = fade;
		float depth = ashfoxPomDepth(pom_depth_val, vAshfoxTView.z) * fade;
		if (depth > 0.0) {
			vec4 bounds = vec4(floor(origin), floor(origin) + 1.0 - 0.0001);
			vec3 hit = ashfoxTerrainPomUv(origin, vec3(ashfoxLinMul(dom_lin, vAshfoxTView.xy), vAshfoxTView.z), layer, depth, bounds);
			sample_uv = hit.xy;
			pom_ray_offset_m = ashfoxPomDepthOffsetM(hit.z, depth, vAshfoxTView.z);
			vec3 rot_sun = vec3(ashfoxLinMul(dom_lin, tangent_sun.xy), tangent_sun.z);
			float shadow_fade = fade * ashfoxPomGrazingShadowFade(vAshfoxTView.z, rot_sun.z);
			float base_trans = ashfoxPomSun(hit, origin, rot_sun, layer, depth, shadow_fade, bounds);
			float deep_trans = ashfoxPomDeepShadow(base_trans, hit.z, rot_sun.z, shadow_fade);
			float contact_trans = ashfoxPomContactShadow(1.0 - base_trans, hit.z, rot_sun.z, depth * 0.5, shadow_fade);
			sun_transmission = min(deep_trans, contact_trans);
			if (varies) {
				vec2 face_offset = ashfoxLinMulT(dom_lin, hit.xy - origin);
				tap_uv0 += ashfoxLinMul(tap_lin0, face_offset);
				tap_uv1 += ashfoxLinMul(tap_lin1, face_offset);
				tap_uv2 += ashfoxLinMul(tap_lin2, face_offset);
			}
		}
	}
	float out_frag_depth = FRAGCOORD.z;
	if (pom_ray_offset_m > 0.0) {
		int is_ortho = PROJECTION_MATRIX[3][3] == 1.0 ? 1 : 0;
		out_frag_depth = ashfoxPomProjectedDepth(max(-VERTEX.z, 0.001), pom_ray_offset_m, PROJECTION_MATRIX[2][2], PROJECTION_MATRIX[3][2], 1, is_ortho);
	}
	DEPTH = out_frag_depth;
	vec4 ormh;
	vec3 col;
	if (!varies) {
		ormh = textureGrad(ormh_arr, vec3(sample_uv, layer), dx, dy);
		col = textureGrad(base_arr, vec3(sample_uv, layer), dx, dy).rgb * v_sky_access;
	} else {
		ormh = vec4(0.0);
		vec3 base_rgb = vec3(0.0);
		if (hex_w.x > 0.0005) {
			ormh += hex_w.x * textureGrad(ormh_arr, vec3(tap_uv0, layer), tap_dx0, tap_dy0);
			base_rgb += hex_w.x * textureGrad(base_arr, vec3(tap_uv0, layer), tap_dx0, tap_dy0).rgb;
		}
		if (hex_w.y > 0.0005) {
			ormh += hex_w.y * textureGrad(ormh_arr, vec3(tap_uv1, layer), tap_dx1, tap_dy1);
			base_rgb += hex_w.y * textureGrad(base_arr, vec3(tap_uv1, layer), tap_dx1, tap_dy1).rgb;
		}
		if (hex_w.z > 0.0005) {
			ormh += hex_w.z * textureGrad(ormh_arr, vec3(tap_uv2, layer), tap_dx2, tap_dy2);
			base_rgb += hex_w.z * textureGrad(base_arr, vec3(tap_uv2, layer), tap_dx2, tap_dy2).rgb;
		}
		col = base_rgb * v_sky_access;
	}
	v_pom_ao = ormh.r;
	float rough = ormh.g;
	vec3 wet_n = wn_face;
	vec4 tilt;
	vec4 optics = surfaceFinish(v_wet_world_pos,wet_n,dist,layer,d,kinds,voxel_face,vAshfoxMacroVal,col,rough,tilt);
	float f0 = optics.x < 0.0 ? 0.5 : sqrt(optics.x / 0.16);
	SPECULAR = f0;
	voxel_optics = optics;
	CLEARCOAT = optics.z;
	CLEARCOAT_ROUGHNESS = optics.w;
	vec3 map_n = vec3(0.0, 0.0, 1.0);
	float norm_alpha = 0.0;
	if (!far_tier) {
		if (!varies) {
			vec4 ns = textureGrad(norm_arr, vec3(sample_uv, layer), dx, dy);
			map_n = ns.rgb * 2.0 - 1.0;
			norm_alpha = ns.a;
		} else {
			map_n = vec3(0.0);
			if (hex_w.x > 0.0005) {
				vec4 n0s = textureGrad(norm_arr, vec3(tap_uv0, layer), tap_dx0, tap_dy0);
				vec3 n0 = n0s.rgb * 2.0 - 1.0;
				n0.xy = ashfoxLinMulT(tap_lin0, n0.xy);
				map_n += hex_w.x * n0;
				norm_alpha += hex_w.x * n0s.a;
			}
			if (hex_w.y > 0.0005) {
				vec4 n1s = textureGrad(norm_arr, vec3(tap_uv1, layer), tap_dx1, tap_dy1);
				vec3 n1 = n1s.rgb * 2.0 - 1.0;
				n1.xy = ashfoxLinMulT(tap_lin1, n1.xy);
				map_n += hex_w.y * n1;
				norm_alpha += hex_w.y * n1s.a;
			}
			if (hex_w.z > 0.0005) {
				vec4 n2s = textureGrad(norm_arr, vec3(tap_uv2, layer), tap_dx2, tap_dy2);
				vec3 n2 = n2s.rgb * 2.0 - 1.0;
				n2.xy = ashfoxLinMulT(tap_lin2, n2.xy);
				map_n += hex_w.z * n2;
				norm_alpha += hex_w.z * n2s.a;
			}
		}
	}
	float basin_pot = ashfoxPomBasinPotential(norm_alpha, surf_flags);
	float puddle_mask = 0.0;
	if (uAshfoxSurfaceWetness > 0.0 || shore_range.z > 0.5) {
		float up_facing = clamp(wet_n.y, -1.0, 1.0);
		float rain_wet = ashfoxWetSkyMask(v_sky_exposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
		float shore_wet = 0.0;
		if (shore_range.z > 0.5) {
			vec2 shore_uv = (v_wet_world_pos.xz - shore_bounds.xy) * shore_bounds.zw;
			if (shore_uv.x >= 0.0 && shore_uv.x <= 1.0 && shore_uv.y >= 0.0 && shore_uv.y <= 1.0) {
				vec4 shore_tex = texture(shore_map, shore_uv);
				float local_water_y = shore_range.x + ((shore_tex.r * 65280.0 + shore_tex.g * 255.0) / 65535.0) * shore_range.y;
				shore_wet = ashfoxWetShoreMask(v_wet_world_pos.y, local_water_y, shore_tex.b, up_facing, v_sky_exposure, ASHFOX_WET_DRY_CUTOFF);
			}
		}
		float wet_mask = max(rain_wet, shore_wet);
		float porosity = ashfoxSurfacePorosity(surf_flags, (1.0 - ormh.b) * clamp(rough, 0.15, 1.0));
		float affinity = ashfoxSurfacePuddleAffinity(surf_flags, 0.0);
		if ((surf_flags & 64u) != 0u) {
			puddle_mask = ashfoxPooledPuddleCoverage(basin_pot, affinity, porosity, rain_wet, uAshfoxPuddleCoverage, up_facing);
		} else {
			float cavity = 0.65 * ashfoxValueNoise(v_wet_world_pos.xz * 0.22) + 0.35 * ashfoxValueNoise(v_wet_world_pos.xz * 0.78);
			puddle_mask = ashfoxWetPuddleMask(rain_wet, uAshfoxPuddleCoverage, cavity, up_facing);
		}
		if (wet_mask > 0.0 || puddle_mask > 0.0) {
			ashfoxApplyWetnessPbr(
				col,
				rough,
				wet_n,
				wet_mask,
				puddle_mask,
				porosity,
				vec4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
			);
			if (puddle_mask > 0.001 && uAshfoxRainIntensity > 0.001) {
				vec3 rip_n = ashfoxWetRippleNormal(v_wet_world_pos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
				wet_n = normalize(mix(wet_n, rip_n, clamp(puddle_mask * 0.55, 0.0, 0.55)));
			}
			float f1 = 1.0 - clamp(dot(wet_n, normalize(CAMERA_POSITION_WORLD - v_wet_world_pos)), 0.0, 1.0);
			float f2 = f1 * f1;
			float sheen = ashfoxWetVerticalSheen(rain_wet, up_facing, f2 * f2, ASHFOX_WET_VERTICAL_SHEEN);
			rough = clamp(rough - sheen * 0.25, ASHFOX_WET_MIN_ROUGHNESS, 1.0);
			SPECULAR = mix(f0, 0.85, clamp(max(puddle_mask, sheen), 0.0, 1.0));
		}
	}
	ALBEDO = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
	if (!far_tier && pom_ray_offset_m > 0.0005 && pom_fade_val > 0.05 && pom_depth_val > 0.0005 && max(length(dx), length(dy)) * tile_px < 1.0) {
		float texel_uv = 1.0 / max(tile_px, 1.0);
		float h_c = ormh.a;
		float h_r = ashfoxPomFetch(sample_uv + vec2(texel_uv, 0.0), layer);
		float h_u = ashfoxPomFetch(sample_uv + vec2(0.0, texel_uv), layer);
		map_n.xy += ashfoxPomHeightGradient(h_c, h_r, h_c, h_u, texel_uv * 0.5, pom_depth_val, pom_fade_val) * 0.35;
	}
	vec2 exposed_bevel = ashfoxPomExposedBevel(d, kinds, 1u, 0.035, 0.65);
	map_n.xy += tilt.zw;
	NORMAL = normalize(mat3(normalize(v_view_t), normalize(v_view_b), normalize(NORMAL)) * map_n
		+ mat3(VIEW_MATRIX) * surfaceTilt(exposed_bevel, UV, v_wet_world_pos));
	if (puddle_mask > 0.001) {
		vec3 wet_view_n = normalize((VIEW_MATRIX * vec4(wet_n, 0.0)).xyz);
		NORMAL = normalize(mix(NORMAL, wet_view_n, clamp(puddle_mask * ASHFOX_WET_NORMAL_FLATTEN, 0.0, 1.0)));
	}
	EMISSION += ALBEDO * baked_light.a * block_light_rgb * block_light_gain;
	if (uAshfoxGiReady > 0.5) {
		vec4 ashfox_gi = ashfoxSampleVoxelGi(v_wet_world_pos);
		EMISSION += ALBEDO * ashfox_gi.rgb * ashfox_gi.a;
	}
	if (!far_tier) {
		vec3 rim_sun_view = normalize((VIEW_MATRIX * vec4(sun_dir, 0.0)).xyz);
		float pom_rim = ashfoxPomBacklitRim(NORMAL, VIEW, rim_sun_view, ormh.a, ormh.r);
		if (pom_rim > 0.001) {
			EMISSION += mix(vec3(1.0), ALBEDO, 0.35) * (pom_rim * mix(0.25, 1.0, sun_transmission)) * max(sun_dir.y * 2.0 + 0.35, 0.0);
		}
	}
	ALBEDO *= vec3(1.0) + baked_light.rgb * stage_light_scale;
	ROUGHNESS = rough;
	METALLIC = optics.x < 0.0 ? 1.0 : ormh.b;
	// Forward+ combines material AO and screen-space occlusion on indirect light.
	AO = min(texture(ao_lut, vec2(UV2.x, 0.5)).r * v_sky_access, ashfoxPomAo(ormh.r) * ashfoxPomCavityAmbient(ormh.r, ormh.a, sun_transmission));
	AO_LIGHT_AFFECT = 0.0;
}
