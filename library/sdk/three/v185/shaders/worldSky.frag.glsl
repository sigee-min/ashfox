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

float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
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
    // 2 bilinear cloud LUT fetches: R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail.
    vec2 baseUv = dir.xz / (h + 0.14);
    vec2 uv1 = baseUv * (ASHFOX_CLOUD_LAYER1_SCALE * 0.18) + vec2(uTime * ASHFOX_CLOUD_SPEED_X, uTime * ASHFOX_CLOUD_SPEED_Z) * 0.18;
    vec2 uv2 = baseUv * (ASHFOX_CLOUD_LAYER2_SCALE * 0.14) + vec2(uTime * ASHFOX_CLOUD_SPEED2_X, uTime * ASHFOX_CLOUD_SPEED2_Z) * 0.14 + vec2(0.37, -0.19);
    vec4 lut1 = texture2D(uCloudLut, uv1);
    vec4 lut2 = texture2D(uCloudLut, uv2);
    float shape1 = lut1.r * 0.72 + lut1.a * 0.28;
    float thr1 = 0.65 - uCloudCover * 0.42;
    float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
    float selfShadow = smoothstep(-0.14, 0.14, lut1.g - shape1);
    float underShade = smoothstep(0.36, 0.78, shape1);
    float skyLum = clamp(dot(uHorizon, vec3(0.2126, 0.7152, 0.0722)) * 2.5, 0.0, 1.0);
    float cloudDay = smoothstep(0.08, 0.55, skyLum);
    vec3 dayCloudTop = mix(vec3(1.0, 0.99, 0.97), uSunColor * 1.06, ASHFOX_CLOUD_WARM_TOP_MIX) * (1.0 + pow(sd, 4.0) * 0.35);
    vec3 nightCloudTop = mix(uHorizon * 1.45, uZenith * 1.85, 0.45);
    vec3 cloudTop = mix(nightCloudTop, dayCloudTop, cloudDay);
    vec3 dayCloudShade = mix(vec3(0.44, 0.54, 0.70), uZenith, 0.46) * 0.82;
    vec3 nightCloudShade = uZenith * 0.95;
    vec3 cloudShade = mix(nightCloudShade, dayCloudShade, cloudDay);
    vec3 col1 = mix(cloudTop, cloudShade, clamp(selfShadow * 0.66 + underShade * 0.34, 0.0, 0.84));

    float shape2 = lut2.b * 0.65 + lut2.a * 0.35;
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
