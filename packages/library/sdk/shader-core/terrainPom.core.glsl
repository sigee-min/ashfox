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
