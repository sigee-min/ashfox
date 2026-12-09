uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uHaze;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
uniform float uCloudCover;
uniform sampler2D uCloudLut;
varying vec3 vDir;

// @ashfox:generated-start noise
// Generated from library/sdk/shader-core/noise.core.glsl (glsl); do not edit.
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
// @ashfox:generated-start sky
// Generated from library/sdk/shader-core/sky.core.glsl (glsl); do not edit.
// Sky Mie phase and day/night cloud radiance shared by every engine sky; requires noise.
float ashfoxHgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

// Two Cloud LUT taps (R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail) -> cloud rgb + coverage.
// Clouds darken toward the horizon/zenith night palette as horizon luminance falls.
vec4 ashfoxEvalCloudLayers(vec4 lut1, vec4 lut2, float cover, float sunDot, vec3 sunColor, vec3 horizon, vec3 zenith, float warmTopMix, float shadeMix) {
  float skyLum = clamp(dot(horizon, vec3(0.2126, 0.7152, 0.0722)) * 2.5, 0.0, 1.0);
  float cloudDay = smoothstep(0.08, 0.55, skyLum);
  vec3 dayTop = mix(vec3(1.0, 0.99, 0.97), sunColor * 1.06, warmTopMix) * (1.0 + pow(sunDot, 4.0) * 0.35);
  vec3 cloudTop = mix(mix(horizon * 1.45, zenith * 1.85, 0.45), dayTop, cloudDay);
  vec3 dayShade = mix(vec3(0.44, 0.54, 0.70), zenith, shadeMix) * 0.82;
  vec3 cloudShade = mix(zenith * 0.95, dayShade, cloudDay);
  float shape1 = lut1.r * 0.72 + lut1.a * 0.28;
  float thr1 = 0.65 - cover * 0.42;
  float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
  float selfShadow = smoothstep(-0.14, 0.14, lut1.g - shape1);
  float underShade = smoothstep(0.36, 0.78, shape1);
  vec3 col1 = mix(cloudTop, cloudShade, clamp(selfShadow * 0.66 + underShade * 0.34, 0.0, 0.84));
  float shape2 = lut2.b * 0.65 + lut2.a * 0.35;
  float thr2 = 0.68 - cover * 0.38;
  float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
  vec3 col2 = mix(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));
  return vec4(mix(col2, col1, smoothstep(0.05, 0.55, c1)), max(c1, c2));
}
// @ashfox:generated-end sky

void main() {
  vec3 dir = normalize(vDir);
  float h = dir.y;
  float up = clamp(h, 0.0, 1.0);

  vec3 col = mix(uHorizon, uZenith, 1.0 - exp(-up * ASHFOX_RAYLEIGH_ZENITH_POWER));
  col = mix(col, uHaze, exp(-up * ASHFOX_HORIZON_HAZE_FALLOFF) * ASHFOX_HORIZON_HAZE_STRENGTH);
  col = mix(col, mix(uHaze, uGround, 0.45), smoothstep(0.0, -0.18, h));

  float sdRaw = clamp(dot(dir, uSunDir), -1.0, 1.0);
  float sd = max(sdRaw, 0.0);
  float mie = ashfoxHgPhase(sdRaw, ASHFOX_MIE_ANISOTROPY);
  col += uSunColor * (mie * ASHFOX_MIE_GLOW_STRENGTH + pow(sd, ASHFOX_SUN_HALO_WIDE_POWER) * ASHFOX_SUN_HALO_WIDE_GAIN + pow(sd, ASHFOX_SUN_HALO_CORE_POWER) * ASHFOX_SUN_HALO_CORE_GAIN);

  if (h > 0.0 && uCloudCover > 0.0) {
    // 2 bilinear cloud LUT fetches: R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail.
    vec2 baseUv = dir.xz / (h + 0.14);
    vec2 uv1 = baseUv * (ASHFOX_CLOUD_LAYER1_SCALE * 0.18) + vec2(uTime * ASHFOX_CLOUD_SPEED_X, uTime * ASHFOX_CLOUD_SPEED_Z) * 0.18;
    vec2 uv2 = baseUv * (ASHFOX_CLOUD_LAYER2_SCALE * 0.14) + vec2(uTime * ASHFOX_CLOUD_SPEED2_X, uTime * ASHFOX_CLOUD_SPEED2_Z) * 0.14 + vec2(0.37, -0.19);
    vec4 lut1 = texture2D(uCloudLut, uv1);
    vec4 lut2 = texture2D(uCloudLut, uv2);
    vec4 cloud = ashfoxEvalCloudLayers(lut1, lut2, uCloudCover, sd, uSunColor, uHorizon, uZenith, ASHFOX_CLOUD_WARM_TOP_MIX, ASHFOX_CLOUD_SHADE_MIX);
    float fade = smoothstep(ASHFOX_CLOUD_HORIZON_FADE_MIN, ASHFOX_CLOUD_HORIZON_FADE_MAX, h);
    float cloudAlpha = clamp(cloud.a * fade * ASHFOX_CLOUD_DENSITY_OPACITY, 0.0, 1.0);
    col = mix(col, cloud.rgb, cloudAlpha);
  }

  float disc = smoothstep(ASHFOX_SUN_DISC_INNER_COS, ASHFOX_SUN_DISC_OUTER_COS, sd);
  col += uSunColor * disc * ASHFOX_SUN_DISC_INTENSITY;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
