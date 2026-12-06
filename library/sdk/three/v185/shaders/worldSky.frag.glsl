uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uHaze;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
uniform float uCloudCover;
varying vec3 vDir;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm2(vec2 p) {
  return 0.5 * noise(p) + 0.25 * noise(p * 2.03 + vec2(11.7, 7.3));
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = p * 2.03 + vec2(11.7, 7.3);
    a *= 0.5;
  }
  return v;
}

float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

float cumulusDensity(vec2 uv) {
  vec2 warp = vec2(fbm(uv * 0.65), fbm(uv * 0.65 + vec2(5.2, 1.3))) * 0.32;
  float d = fbm(uv + warp);
  float puff = fbm((uv + warp) * 2.35 + vec2(2.7, 4.1));
  return d * 0.72 + puff * 0.28;
}

float cumulusCoarseDensity(vec2 uv) {
  return fbm2(uv) * 0.72 + fbm2(uv * 2.35 + vec2(2.7, 4.1)) * 0.28;
}

void main() {
  vec3 dir = normalize(vDir);
  float h = dir.y;
  float up = clamp(h, 0.0, 1.0);

  vec3 col = mix(uHorizon, uZenith, 1.0 - exp(-up * ASHFOX_RAYLEIGH_ZENITH_POWER));
  col = mix(col, uHaze, exp(-up * ASHFOX_HORIZON_HAZE_FALLOFF) * ASHFOX_HORIZON_HAZE_STRENGTH);
  col = mix(col, mix(uHaze, uGround, 0.45), smoothstep(0.0, -0.18, h));

  float sdRaw = clamp(dot(dir, uSunDir), -1.0, 1.0);
  float sd = max(sdRaw, 0.0);
  float mie = hgPhase(sdRaw, ASHFOX_MIE_ANISOTROPY);
  col += uSunColor * (mie * ASHFOX_MIE_GLOW_STRENGTH + pow(sd, ASHFOX_SUN_HALO_WIDE_POWER) * ASHFOX_SUN_HALO_WIDE_GAIN + pow(sd, ASHFOX_SUN_HALO_CORE_POWER) * ASHFOX_SUN_HALO_CORE_GAIN);

  if (h > 0.0 && uCloudCover > 0.0) {
    vec2 baseUv = dir.xz / (h + 0.14);
    vec2 uv1 = baseUv * ASHFOX_CLOUD_LAYER1_SCALE + vec2(uTime * ASHFOX_CLOUD_SPEED_X, uTime * ASHFOX_CLOUD_SPEED_Z);
    float shape1 = cumulusDensity(uv1);
    float thr1 = 0.65 - uCloudCover * 0.42;
    float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
    vec2 sunStep = normalize(uSunDir.xz + vec2(0.0001, 0.0)) * 0.12;
    float dSun = cumulusCoarseDensity(uv1 + sunStep);
    float selfShadow = smoothstep(-0.14, 0.14, dSun - shape1);
    float underShade = smoothstep(0.36, 0.78, shape1);
    vec3 cloudTop = mix(vec3(1.0, 0.99, 0.97), uSunColor * 1.06, ASHFOX_CLOUD_WARM_TOP_MIX) * (1.0 + pow(sd, 4.0) * 0.35);
    vec3 cloudShade = mix(vec3(0.44, 0.54, 0.70), uZenith, 0.46) * 0.82;
    vec3 col1 = mix(cloudTop, cloudShade, clamp(selfShadow * 0.66 + underShade * 0.34, 0.0, 0.84));

    vec2 uv2 = baseUv * ASHFOX_CLOUD_LAYER2_SCALE + vec2(uTime * ASHFOX_CLOUD_SPEED2_X, uTime * ASHFOX_CLOUD_SPEED2_Z) + vec2(17.3, -9.1);
    float shape2 = fbm(uv2) * 0.65 + fbm(uv2 * 2.6 + vec2(5.7, 3.1)) * 0.35;
    float thr2 = 0.68 - uCloudCover * 0.38;
    float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
    vec3 col2 = mix(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));

    float fade = smoothstep(ASHFOX_CLOUD_HORIZON_FADE_MIN, ASHFOX_CLOUD_HORIZON_FADE_MAX, h);
    float cloudAlpha = clamp(max(c1, c2) * fade * ASHFOX_CLOUD_DENSITY_OPACITY, 0.0, 1.0);
    vec3 cloudCol = mix(col2, col1, smoothstep(0.05, 0.55, c1));
    col = mix(col, cloudCol, cloudAlpha);
  }

  float disc = smoothstep(ASHFOX_SUN_DISC_INNER_COS, ASHFOX_SUN_DISC_OUTER_COS, sd);
  col += uSunColor * disc * ASHFOX_SUN_DISC_INTENSITY;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
