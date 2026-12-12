uniform sampler2D tDiffuse;
uniform sampler2D tPostEffects;
uniform sampler3D tGradeLut;
uniform float uBloomIntensity;
uniform float uUnderwater;
uniform float uUnderwaterTime;
uniform highp float uExposureBias;
#ifdef ASHFOX_POST_AUTO_EXPOSURE
uniform highp sampler2D tAdaptedExposure;
#endif
varying vec2 vUv;

const vec3 ASHFOX_POST_LUMA = vec3(0.2126, 0.7152, 0.0722);

vec3 ashfoxLinearToSrgb(vec3 c) {
  vec3 toe = min(c, 0.0031308) * 12.92;
  vec3 shoulder = pow(c, vec3(1.0 / 2.4)) * 1.055 - 0.055;
  // A capped linear toe meets the power curve at the sRGB breakpoint.
  return max(toe, shoulder);
}

#ifdef ASHFOX_POST_VOLUME
uniform sampler2D tVolumeColor;
uniform highp sampler2D tVolumeDepth;
uniform highp mat4 uVolumeProjectionInverse;
uniform bool uVolumeReversedDepth;

highp float ashfoxVolumeViewZ(highp float depth) {
  highp float clipZ = uVolumeReversedDepth ? depth : depth * 2.0 - 1.0;
  highp vec4 h = uVolumeProjectionInverse * vec4(0.0, 0.0, clipZ, 1.0);
  return min(-h.z / h.w, 65504.0);
}

vec3 ashfoxUpsampleVolume() {
  float viewZ = ashfoxVolumeViewZ(texture2D(tVolumeDepth, vUv).r);
  ivec2 size = textureSize(tVolumeColor, 0);
  highp vec2 highpSize = vec2(size);
  highp vec2 samplePoint = vUv * highpSize - 0.5;
  ivec2 base = ivec2(floor(samplePoint));
  vec2 f = fract(samplePoint);
  vec3 radiance = vec3(0.0);
  float weights = 0.0;
  float tolerance = max(0.08, viewZ * 0.06);
  for (int y = 0; y < 2; y++) {
    for (int x = 0; x < 2; x++) {
      ivec2 pixel = clamp(base + ivec2(x, y), ivec2(0), size - 1);
      vec4 tap = texelFetch(tVolumeColor, pixel, 0);
      float spatial = (x == 0 ? 1.0 - f.x : f.x) * (y == 0 ? 1.0 - f.y : f.y);
      float weight = spatial * max(0.0, 1.0 - abs(tap.a - viewZ) / tolerance);
      radiance += tap.rgb * weight;
      weights += weight;
    }
  }
  return radiance / max(weights, 0.0625);
}
#endif

#ifdef ASHFOX_POST_SSR
uniform highp sampler2D tDepth;
uniform sampler2D tReflection;
uniform highp mat4 uInverse;
uniform bool uReverse;

vec3 ashfoxSsrUpsample(highp vec2 uv) {
  highp float depth = texture2D(tDepth, uv).r;
  highp vec4 p = uInverse * vec4(uv * 2.0 - 1.0, uReverse ? depth : depth * 2.0 - 1.0, 1.0);
  highp float viewDepth = -p.z / p.w;
  // A flat footprint has equal bilateral range weights. Hardware filtering
  // handles it with one fetch; resolve depth discontinuities tap by tap.
  vec4 linear = texture2D(tReflection, uv);
  if (abs(linear.a - viewDepth) < max(0.004, viewDepth * 0.002)) {
    return linear.rgb;
  }
  ivec2 size = textureSize(tReflection, 0);
  highp vec2 pos = uv * vec2(size) - 0.5;
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int y = 0; y < 2; ++y) {
    for (int x = 0; x < 2; ++x) {
      ivec2 at = clamp(ivec2(floor(pos)) + ivec2(x, y), ivec2(0), size - 1);
      vec4 sampleValue = texelFetch(tReflection, at, 0);
      vec2 w = 1.0 - abs(vec2(x, y) - fract(pos));
      float weight = w.x * w.y * exp2(-abs(sampleValue.a - viewDepth) * 80.0 / max(1.0, viewDepth));
      sum += sampleValue.rgb * weight;
      total += weight;
    }
  }
  return sum / max(total, 0.0001);
}
#endif

void main() {
  vec4 src = texture2D(tDiffuse, vUv);
  vec4 effects = texture2D(tPostEffects, vUv);
#ifdef ASHFOX_POST_SSR
  if (src.a > 0.0) src.rgb += src.a * ashfoxSsrUpsample(vUv);
#endif
#ifdef ASHFOX_POST_COVERAGE
  // Grade straight color, then premultiply for the WebGL canvas.
  float coverage = clamp(src.a, 0.0, 1.0);
  src.rgb /= max(coverage, 0.0001);
#else
  const float coverage = 1.0;
#endif
  vec3 c = max(src.rgb, 0.0);
#ifdef ASHFOX_POST_DOF
  c = ashfoxDofBlend(c, vUv);
#endif
#ifdef ASHFOX_POST_GTAO
  float luma = dot(c, ASHFOX_POST_LUMA);
  // Keep channel ratios and trust the baked lighting for bright HDR surfaces.
  c *= 1.0 - (1.0 - effects.a) * max(0.65 - 0.5 * luma, 0.0);
#endif
#ifdef ASHFOX_POST_VOLUME
  c += ashfoxUpsampleVolume();
#endif
  c += effects.rgb * uBloomIntensity;
  highp float ev = uExposureBias;
#ifdef ASHFOX_POST_AUTO_EXPOSURE
  highp vec2 adapted = texelFetch(tAdaptedExposure, ivec2(0), 0).rg;
  ev += adapted.x + adapted.y;
#endif
  vec3 hdr = min(c * (exp2(ev) / 0.6), ASHFOX_GRADE_HDR_LIMIT);
  vec3 lutUv = log2(hdr + ASHFOX_GRADE_SHADOW_OFFSET) * ASHFOX_GRADE_UV_SCALE + ASHFOX_GRADE_UV_OFFSET;
  c = texture(tGradeLut, lutUv).rgb;

  vec2 d = vUv - 0.5;
  c *= 1.0 - 0.18 * smoothstep(0.25, 0.85, dot(d, d) * 2.2);

#ifdef ASHFOX_POST_UNDERWATER
    vec3 uwTint = vec3(ASHFOX_UW_TINT_RGB);
    float beam = pow(max(0.0, 0.5 + 0.5 * sin(vUv.x * 16.0 + vUv.y * 4.0 + uUnderwaterTime * 0.9) * cos(vUv.x * 9.0 - uUnderwaterTime * 0.6)), 2.2);
    float rayBand = smoothstep(0.15, 0.95, vUv.y) * beam * 0.085;
    vec3 uwColor = mix(c * vec3(0.45, 0.88, 0.96), uwTint * 1.35, 0.28) + vec3(0.12, 0.38, 0.44) * rayBand;
    c = mix(c, uwColor, clamp(uUnderwater, 0.0, 1.0));
#endif

  gl_FragColor = vec4(ashfoxLinearToSrgb(clamp(c, 0.0, 1.0)) * coverage, coverage);
}
