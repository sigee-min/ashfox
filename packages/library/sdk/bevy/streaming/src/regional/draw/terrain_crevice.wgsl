// Canonical Ashfox crevice shading, micro-shadowing, and specular occlusion kernels (WGSL).
// Generated from packages/library/sdk/shader-core/terrainCrevice.core.glsl by `npm run check:sdk-parity`.

// @ashfox:generated-start terrainCrevice
// Generated from packages/library/sdk/shader-core/terrainCrevice.core.glsl (wgsl); do not edit.
// Gentle angle-aware direct crevice attenuation: exposed faces (ao=1) stay 1.0,
// grazing light deepens cavities slightly more than overhead light.
fn ashfoxPomDirectCrevice(ao: f32, nDotL: f32) -> f32 {
  if (nDotL <= 0.0) { return 1.0; }
  var cavity: f32 = 1.0 - clamp(ao, 0.0, 1.0);
  var strength: f32 = mix(0.45, 0.18, clamp(nDotL, 0.0, 1.0));
  return clamp(1.0 - cavity * strength, 0.55, 1.0);
}

// Darkens ambient bounce inside recessed mortar/bevel cavities while preserving raised faces.
fn ashfoxPomCavityAmbient(ao: f32, heightNorm: f32, sunTransmission: f32) -> f32 {
  var crevice: f32 = 1.0 - clamp(ao, 0.0, 1.0);
  var low: f32 = 1.0 - smoothstep(0.14, 0.56, clamp(heightNorm, 0.0, 1.0));
  var occ: f32 = clamp(1.0 - sunTransmission, 0.0, 1.0);
  return clamp(1.0 - max(crevice * (0.45 + 0.55 * low), occ * low * 0.55), 0.22, 1.0);
}

// Chan 2018 micro-shadowing aperture: attenuates direct light (sun, moon, lamps) in recessed
// material crevices using authored per-texel AO (ao = 1 stays strictly 1.0).
fn ashfoxMicroShadow(nDotL: f32, ao: f32) -> f32 {
  var a: f32 = clamp(ao, 0.0, 1.0);
  return clamp(clamp(nDotL, 0.0, 1.0) + 2.0 * a * a - 1.0, 0.0, 1.0);
}

// Lagarde & de Rousiers (Frostbite 2014) specular occlusion from view angle, AO and roughness.
fn ashfoxSpecularOcclusion(nDotV: f32, ao: f32, roughness: f32) -> f32 {
  var nv: f32 = clamp(nDotV, 0.0, 1.0);
  var a: f32 = clamp(ao, 0.0, 1.0);
  var r: f32 = clamp(roughness, 0.0, 1.0);
  return clamp(pow(max(nv + a, 0.0001), exp2(-16.0 * r - 1.0)) - 1.0 + a, 0.0, 1.0);
}

// Joint crevice factor from authored per-texel AO and height (0 on raised open faces).
fn ashfoxCreviceFactor(ao: f32, heightNorm: f32) -> f32 {
  var occ: f32 = 1.0 - clamp(ao, 0.0, 1.0);
  var low: f32 = 1.0 - smoothstep(0.16, 0.72, clamp(heightNorm, 0.0, 1.0));
  return clamp(occ * 0.62 + low * 0.38, 0.0, 1.0);
}

// Dry crevice dirt response (x = albedo multiplier, y = positive roughness delta).
fn ashfoxCreviceDirt(dirtAmount: f32) -> vec2<f32> {
  var d: f32 = clamp(dirtAmount, 0.0, 1.0);
  return vec2<f32>(1.0 - d * 0.42, d * 0.22);
}

// Capillary water retained in recessed joints when wet (strictly 0 when dry, monotonic in wetness).
fn ashfoxCreviceWater(wetness: f32, ao: f32, heightNorm: f32) -> f32 {
  var w: f32 = clamp(wetness, 0.0, 1.0);
  if (w <= 0.001) { return 0.0; }
  return clamp(w + (1.0 - w) * ashfoxCreviceFactor(ao, heightNorm) * w, 0.0, 1.0);
}
// @ashfox:generated-end terrainCrevice
