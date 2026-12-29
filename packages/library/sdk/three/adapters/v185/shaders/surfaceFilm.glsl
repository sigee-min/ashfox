#ifndef ASHFOX_SURFACE_FILM
#define ASHFOX_SURFACE_FILM

// Shared continuous world-space weathering, moisture, bank capillary, and eligible pooled-film
// leaf for forward (worldAerial/worldPom) and G-buffer (post.glsl) passes.
// Requires noise.core.glsl (ashfoxValueNoise) and surface_pars (ashfoxSurfaceMacroSignal,
// ashfoxPooledPuddleCoverage).

// Kaplanyan–Hill. A unit pixel box has variance 1/12 on each axis.
// GGX stores alpha = roughness squared, so add twice that variance to alpha².
struct AshfoxSurface {
  vec3 normal;
  float roughness;
  float kernel;
};

float ashfoxLobe(float r, float kernel) {
  float alpha = clamp(r, 0.0, 1.0);
  alpha *= alpha;
  return sqrt(sqrt(min(1.0, alpha * alpha + kernel)));
}

AshfoxSurface finalizeSurface(vec3 normal, float roughness) {
  vec3 n = normalize(normal);
#ifdef ASHFOX_WATER_BODIES
  // The water BRDF integrates unresolved wave variance itself. Its screen
  // ripple is a reflection direction, not a second normal distribution.
  float kernel = 0.0;
#else
  vec3 dx = dFdx(n), dy = dFdy(n);
  float kernel = min((dot(dx, dx) + dot(dy, dy)) / 6.0, 0.18);
#endif
  return AshfoxSurface(n, ashfoxLobe(roughness, kernel), kernel);
}

struct AshfoxWeatherField {
  float signal;
  float moisture;
  float dirt;
  float moss;
};

// One continuous world-space low-frequency weathering field across chunks, faces, LODs, and
// translated origins. Drives macro albedo/roughness, moisture, dirt, moss, and puddle modulation.
AshfoxWeatherField ashfoxEvalWeatherField(
  vec3 worldPos,
  vec3 worldNormal,
  float ao,
  float surfHeight,
  bool hasOrmh,
  vec2 macroScales
) {
  AshfoxWeatherField f;
  f.signal = ashfoxSurfaceMacroSignal(worldPos, macroScales);
  float crevice = hasOrmh ? ashfoxCreviceFactor(ao, surfHeight) : 0.0;
  f.moisture = 1.0 - smoothstep(-0.62, 0.18, f.signal);
  f.dirt = clamp(
    f.moisture * 0.65 + (1.0 - smoothstep(-0.35, 0.45, f.signal)) * 0.35,
    0.0,
    1.0
  ) * crevice;
  f.moss = f.moisture * crevice * smoothstep(0.28, 0.86, normalize(worldNormal).y);
  return f;
}

float ashfoxRainAbsorption(float rainWet, float upFacing, float wallCoating) {
  return rainWet * mix(wallCoating, 1.0, max(upFacing, 0.0));
}

// Capillary shoreline bank saturation: independent of rain shelter, rises on vertical and horizontal
// banks strictly inside [0, bandH] above localWaterY, and stays strictly 0 on upper walls.
float ashfoxBankCapillaryMask(
  float worldY,
  float localWaterY,
  float shoreProximity,
  float upFacing,
  float porosity
) {
  float prox = clamp(shoreProximity, 0.0, 1.0);
  if (prox <= 0.001) return 0.0;
  float shoreH = worldY - localWaterY;
  float bandH = mix(0.28, 0.60, clamp(porosity, 0.0, 1.0));
  if (shoreH < -0.08 || shoreH > bandH) return 0.0;
  float rise = 1.0 - smoothstep(0.06, bandH, max(shoreH, 0.0));
  float sideOrTop = smoothstep(-0.25, -0.02, upFacing);
  return prox * rise * sideOrTop;
}

// Linear-space porous darkening with Lekner-Dorf (1988) internal-reflection chroma deepening
// (multi-bounce TIR inside a water film n=1.333 deepens saturation; never brightens any channel).
vec3 ashfoxPorousWetAlbedo(vec3 albedo, float wetAmt, float porosity, float darkenGain) {
  float strength = clamp(wetAmt * clamp(porosity, 0.0, 1.0), 0.0, 1.0);
  if (strength <= 0.001) return albedo;
  vec3 safeAlb = clamp(albedo, vec3(0.0), vec3(1.0));
  vec3 deep = pow(max(safeAlb, vec3(0.0001)), vec3(1.0 + 0.34 * strength));
  float atten = 1.0 - clamp(darkenGain * strength, 0.0, 1.0);
  return clamp(min(deep * atten, safeAlb), vec3(0.0), vec3(1.0));
}

// Exact Lekner & Dorf (1988) diffuse reflectance under a thin water film (n = 1.333):
// air->water hemispherical reflectance r_e = 0.066, water->air TIR reflectance r_i = 0.474.
// Yields ~0.53-0.66x dry linear albedo on wet porous stone with natural saturation deepening.
vec3 ashfoxLeknerDorfWetAlbedo(vec3 albedo, float wetAmt, float porosity) {
  float por = clamp(porosity, 0.0, 1.0);
  float w = clamp(wetAmt * (1.0 - pow(1.0 - por, 3.0)), 0.0, 1.0);
  if (w <= 0.001) return albedo;
  vec3 safeAlb = clamp(albedo, vec3(0.0), vec3(1.0));
  const float rE = 0.066;
  const float rI = 0.474;
  vec3 ld = safeAlb * ((1.0 - rE) * (1.0 - rI)) / (vec3(1.0) - rI * safeAlb);
  return clamp(mix(safeAlb, min(ld, safeAlb), w), vec3(0.0), vec3(1.0));
}

// A patch gates the height-derived depression. Neither signal alone creates water.
float ashfoxSurfacePoolFilm(vec2 xz, float basin, float porosity, float rainWet,
                            float level, float up, vec2 patchSettings) {
  if (basin <= 0.0 || up <= 0.82 || rainWet <= 0.0 || level <= 0.0) return 0.0;
  float coverage = 1.0;
  if (patchSettings.x > 0.0) {
    vec2 p = xz / patchSettings.x;
    float field = ashfoxValueNoise(p) * 0.7 + ashfoxValueNoise(p * 2.13 + vec2(7.3, 13.7)) * 0.3;
    coverage = smoothstep(patchSettings.y - 0.1, patchSettings.y + 0.1, field);
  }
  return ashfoxPooledPuddleCoverage(basin, coverage, porosity, rainWet, level, up);
}

// Single canonical wet-surface roughness shared by forward and G-buffer.
float ashfoxWetSurfaceRoughness(
  float baseRough,
  float absorbWet,
  float shoreWet,
  float poolMask,
  float porosity,
  float filmCov,
  float roughDrop,
  float floorRough
) {
  float floorClamped = clamp(floorRough, 0.0, 1.0);
  float por = clamp(porosity, 0.0, 1.0);
  float dampRough = max(baseRough * (1.0 - roughDrop * absorbWet * por), floorClamped);
  float capRough = mix(baseRough, floorClamped, shoreWet * por);
  float wetBase = min(min(baseRough, dampRough), capRough);
  float filmRough = mix(max(0.16, floorClamped), floorClamped, poolMask);
  return min(mix(wetBase, floorClamped, poolMask), mix(baseRough, filmRough, filmCov));
}

#endif
