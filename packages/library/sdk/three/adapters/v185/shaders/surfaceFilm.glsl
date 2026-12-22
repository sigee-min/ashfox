#ifndef ASHFOX_SURFACE_FILM
#define ASHFOX_SURFACE_FILM

// Shared continuous world-space weathering, moisture, bank capillary, and eligible pooled-film
// leaf for forward (worldAerial/worldPom) and G-buffer (post.glsl) passes.
// Requires noise.core.glsl (ashfoxValueNoise) and surface_pars (ashfoxSurfaceMacroSignal,
// ashfoxPooledPuddleCoverage).

struct AshfoxWeatherField {
  float signal;
  float moisture;
  float dirt;
  float moss;
  float poolWeight;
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
  f.poolWeight = mix(0.45, 1.0, smoothstep(-0.55, 0.35, -f.signal));
  return f;
}

float ashfoxRainAbsorption(float rainWet, float upFacing) {
  return rainWet * mix(0.48, 1.0, max(upFacing, 0.0));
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

// Thin rain-film coverage on eligible nonmetals; keeps low-affinity turf/foliage/plaster matte.
float ashfoxWetFilmCoverage(float absorbWet, float poolMask, float surfAffinity, float hasBasin) {
  float elig = hasBasin > 0.5 ? smoothstep(0.28, 0.58, clamp(surfAffinity, 0.0, 1.0)) : 1.0;
  return clamp(max(clamp(absorbWet, 0.0, 1.0) * elig, clamp(poolMask, 0.0, 1.0)), 0.0, 1.0);
}

// Single canonical eligible pooled water-film coverage shared by forward and G-buffer.
// Strictly 0 for absent basin data, zero affinity, dry/sheltered surfaces, or steep/vertical faces.
float ashfoxSurfacePoolFilm(
  float hasBasin,
  float basinPot,
  float affinity,
  float porosity,
  float rainWet,
  float puddleCoverage,
  float upFacing,
  float surfHeight,
  float poolWeight
) {
  if (hasBasin < 0.5) return 0.0;
  float rawPool = ashfoxPooledPuddleCoverage(
    basinPot,
    affinity,
    porosity,
    rainWet,
    puddleCoverage,
    upFacing
  );
  if (rawPool <= 0.001) return 0.0;
  float fill = clamp(rawPool * poolWeight, 0.0, 1.0);
  // Water floods low mortar and cobble basins continuously while raised stone crowns stay proud.
  float floodLo = mix(0.28, 0.72, fill);
  float floodHi = mix(0.46, 0.88, fill);
  float lowMask = 1.0 - smoothstep(floodLo, floodHi, surfHeight);
  return smoothstep(0.06, 0.42, fill * lowMask);
}

// Seamless world-space macro depression puddles spanning multi-stone areas across flat exposed
// paving; shoreline modulation lets standing water creep along mortar joints before stone crowns.
float ashfoxMacroPoolMask(
  vec2 worldXZ,
  float hasBasin,
  float affinity,
  float porosity,
  float rainWet,
  float puddleCoverage,
  float upFacing,
  float surfHeight
) {
  if (hasBasin < 0.5 || rainWet <= 0.001 || puddleCoverage <= 0.001) return 0.0;
  float affGate = smoothstep(0.35, 0.65, clamp(affinity, 0.0, 1.0));
  if (affGate <= 0.001) return 0.0;
  float up = smoothstep(0.84, 0.96, upFacing);
  if (up <= 0.001) return 0.0;
  vec2 p = worldXZ * 0.22;
  float basin = ashfoxValueNoise(p) * 0.56
    + ashfoxValueNoise(p * 2.13 + vec2(7.3, 13.7)) * 0.29
    + ashfoxValueNoise(p * 4.71 + vec2(19.1, 3.9)) * 0.15;
  float drain = 1.0 - 0.30 * clamp(porosity, 0.0, 1.0);
  float drive = clamp(rainWet * puddleCoverage * affGate * drain, 0.0, 1.0);
  float edge = basin - clamp(surfHeight, 0.0, 1.0) * 0.10;
  float thr = mix(0.76, 0.44, drive);
  return up * clamp(rainWet, 0.0, 1.0) * smoothstep(thr - 0.06, thr + 0.06, edge);
}

// Single canonical wet-surface roughness shared by forward and G-buffer.
float ashfoxWetSurfaceRoughness(
  float baseRough,
  float absorbWet,
  float shoreWet,
  float poolMask,
  float porosity,
  float surfHeight,
  float roughDrop,
  float floorRough
) {
  float floorClamped = clamp(floorRough, 0.0, 1.0);
  float por = clamp(porosity, 0.0, 1.0);
  float dampRough = max(baseRough * (1.0 - roughDrop * absorbWet * por), floorClamped);
  float capRough = mix(baseRough, floorClamped, shoreWet * por);
  float wetBase = min(min(baseRough, dampRough), capRough);
  return clamp(mix(wetBase, floorClamped, poolMask), 0.0, 1.0);
}

#endif
