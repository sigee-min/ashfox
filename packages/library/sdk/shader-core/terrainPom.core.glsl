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
