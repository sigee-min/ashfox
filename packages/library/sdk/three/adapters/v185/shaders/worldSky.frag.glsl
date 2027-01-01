uniform vec3 uHaze;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSkyScale;
uniform vec3 uSkyMean;
uniform vec3 uDirectNormal;
uniform vec3 uZenith;
uniform float uTime;
uniform float uCloudCover;
uniform float uCloudAltitude;
uniform float uCloudDensity;
uniform float uCloudContrast;
uniform vec3 uCloudCamPos;
uniform vec2 uCloudWindDir;
uniform float uCloudWindSpeed;
uniform int uCloudSteps;
uniform int uCloudLightSteps;
uniform float uAlpenglow;
uniform float uRainHaze;
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialRefY;

uniform vec3 uCloudSunVis;
#ifndef ASHFOX_SKY_BAKE
varying vec3 vDir;
uniform highp sampler2DArray uSkyMap;
#if !defined(ASHFOX_INDIRECT_SKY) && !defined(TONE_MAPPING)
uniform float toneMappingExposure;
#endif
#endif

uniform float uSkyUnit;
uniform float uSkySlice;
// Each slice is a separate instant. A cut reads exactly one, even if another contains invalid terms.
vec4 ashfoxSkySample(highp sampler2DArray pages, vec2 uv) {
  float layer = floor(uSkySlice);
  vec4 a = texture(pages, vec3(uv, layer));
  float t = fract(uSkySlice);
  if (t == 0.0) return a;
  return mix(a, texture(pages, vec3(uv, mod(layer + 1.0, 3.0))), t);
}
uniform highp sampler2DArray uSkyTerms;
uniform sampler2D uSkyLut;
vec3 ashfoxSkyScatter(vec3 dir);
// The sky table: elevation along x, even in the square root of the view cosine; along y the three
// sky terms, what the sun disc takes from the sun path, and what a stage reads once.
vec4 ashfoxSkyTable(float dirY, float column) {
  vec2 size = vec2(uSkySlice < 0.0 ? textureSize(uSkyLut, 0) : textureSize(uSkyTerms, 0).xy);
  float s = sqrt(clamp((dirY - 0.001) / 0.999, 0.0, 1.0));
  vec2 uv = vec2(s * (size.x - 1.0) + 0.5, column + 0.5) / size;
  return uSkySlice < 0.0 ? texture(uSkyLut, uv) : ashfoxSkySample(uSkyTerms, uv);
}

// @ashfox:generated-start noise
// @ashfox:generated-end noise
// Local preview-only physical single-scattering Rayleigh/Mie + ozone sky and tiered 1..3 layer procedural clouds.
// @section physical
uniform vec4 uPlanet[4];
vec4 ashfoxPlanet(int row) { return uPlanet[row]; }
// @ashfox:generated-start skyPhysical
// @ashfox:generated-end skyPhysical

// @section clouds
// World-space 3D density, shell geometry, and extinction helpers are injected from cloudDensity.glsl.
// @ashfox:generated-start skyClouds
// @ashfox:generated-end skyClouds

void main() {
#ifdef ASHFOX_SKY_BAKE
  vec3 dir = ashfoxSkyDirection(gl_FragCoord.xy);
  float h = dir.y;
  vec3 ground = mix(uHaze, uGround, 0.45);
  // Below the deck a downward ray misses the shell. Keep the horizon blend and above-cloud views.
  if (h <= -0.04 && uCloudCamPos.y < clamp(uCloudAltitude, 90.0, 900.0)) {
    gl_FragColor = vec4(ground / uSkyUnit, 1.0);
    return;
  }
  float storm = clamp(uRainHaze, 0.0, 1.0);
  vec4 layer = ashfoxCloudLayerState(uCloudCover, uCloudDensity, uCloudContrast, storm);
  vec3 scatter = ashfoxSkyScatter(dir);
  vec3 sunDisc = ashfoxEvalSunDisc(dir, uSunDir, uDirectNormal, ashfoxSkyTable(h, 3.0));
  vec4 cloud = ashfoxEvalCloudTransportSlab(
    uCloudSteps, uCloudLightSteps, uCloudCamPos, dir, uSunDir, uDirectNormal, uSkyMean,
    scatter, layer.x, layer.y, layer.z, uCloudAltitude, uTime, uCloudWindDir,
    max(uCloudWindSpeed, 0.0), uAerialFogDensity, uAerialHeightFalloff, uAerialRefY,
    uCloudSunVis, sunDisc
  );
  vec3 background = mix(ground, scatter, smoothstep(-0.04, 0.0, h));
  gl_FragColor = vec4((background * (1.0 - cloud.a) + cloud.rgb) / uSkyUnit, 1.0 - cloud.a);
#else
  vec3 dir = normalize(vDir);
  vec4 sky;
  if (uSkySlice < 0.0) {
    vec3 ground = mix(uHaze, uGround, 0.45);
    sky = vec4(mix(ground, ashfoxSkyScatter(dir), smoothstep(-0.04, 0.0, dir.y)) / uSkyUnit, 1.0);
  } else {
    sky = ashfoxSkySample(uSkyMap, ashfoxSkyUv(dir));
  }
  vec3 celestial = ashfoxStars(dir, uSunDir, uZenith);
  #ifndef ASHFOX_INDIRECT_SKY
    celestial += ashfoxEvalSunDisc(dir, uSunDir, uDirectNormal, ashfoxSkyTable(dir.y, 3.0));
  #endif
  vec3 col = sky.rgb * uSkyUnit + celestial * sky.a;
  if (uRainHaze > 0.001) {
    float storm = clamp(uRainHaze, 0.0, 1.0);
    float dayHaze = smoothstep(-0.12, 0.06, uSunDir.y);
    float hazeLuma = dot(uHaze, vec3(0.2126, 0.7152, 0.0722));
    vec3 mistCol = mix(uHaze, vec3(hazeLuma), 0.78 + 0.22 * storm) * mix(1.0, mix(0.68, 0.36, storm), dayHaze);
    float band = exp(-max(dir.y, 0.0) * mix(5.6, 3.8, storm));
    col = mix(col, mistCol, clamp(uRainHaze * 0.62 * band, 0.0, 0.72));
  }
  if (uAshfoxUnderwater > 0.0 && !uAshfoxWaterCapture) col = uAshfoxWaterScatter;
  #ifdef ASHFOX_INDIRECT_SKY
    col /= uSkyUnit;
  #elif !defined(TONE_MAPPING)
    col *= toneMappingExposure;
  #endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#endif
}

vec3 ashfoxSkyScatter(vec3 dir) {
  float h = dir.y;
  mat3 terms = mat3(ashfoxSkyTable(h, 0.0).rgb, ashfoxSkyTable(h, 1.0).rgb, ashfoxSkyTable(h, 2.0).rgb);
  return uSkyScale * ashfoxSkyFromTerms(dir, uSunDir, uSunColor, uAlpenglow, terms);
}
