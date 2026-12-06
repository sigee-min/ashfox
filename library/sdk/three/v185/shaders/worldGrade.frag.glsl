uniform sampler2D tDiffuse;
uniform vec2 uTexelSize;
uniform float uBloomStrength;
uniform float uBloomThreshold;
uniform float uVibrance;
uniform float uContrast;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;
uniform float uVignette;
uniform float uUnderwater;
uniform float uUnderwaterTime;
uniform float uExposure;
varying vec2 vUv;

vec3 ashfoxHighlightTap(vec2 uv, float threshold) {
  vec3 s = max(texture2D(tDiffuse, clamp(uv, vec2(0.0), vec2(1.0))).rgb, 0.0);
  float l = dot(s, vec3(0.2126, 0.7152, 0.0722));
  float excess = max(0.0, l - threshold);
  return s * (excess / max(l, 0.0001));
}

vec3 ashfoxRrtAndOdtFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

vec3 ashfoxAcesFilmic(vec3 color) {
  mat3 acesInput = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777)
  );
  mat3 acesOutput = mat3(
    vec3(1.60475, -0.10208, -0.00327),
    vec3(-0.53108, 1.10813, -0.07276),
    vec3(-0.07367, -0.00605, 1.07602)
  );
  color *= uExposure / 0.6;
  color = acesInput * color;
  color = ashfoxRrtAndOdtFit(color);
  color = acesOutput * color;
  return clamp(color, 0.0, 1.0);
}

vec3 ashfoxLinearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) * 1.055 - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

void main() {
  vec4 src = texture2D(tDiffuse, vUv);
  vec3 c = max(src.rgb, 0.0);

  if (uBloomStrength > 0.0001) {
    vec2 off = uTexelSize * 2.5;
    float cLuma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    vec3 cGlow = c * (max(0.0, cLuma - uBloomThreshold) / max(cLuma, 0.0001));
    vec3 glow =
      cGlow * 0.28 +
      (ashfoxHighlightTap(vUv + vec2(-off.x, -off.y), uBloomThreshold) +
        ashfoxHighlightTap(vUv + vec2(off.x, -off.y), uBloomThreshold) +
        ashfoxHighlightTap(vUv + vec2(-off.x, off.y), uBloomThreshold) +
        ashfoxHighlightTap(vUv + vec2(off.x, off.y), uBloomThreshold)) *
        0.18;
    c += glow * uBloomStrength;
  }

  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float maxc = max(c.r, max(c.g, c.b));
  float minc = min(c.r, min(c.g, c.b));
  float sat = maxc - minc;
  c = mix(vec3(luma), c, 1.0 + uVibrance * (1.0 - clamp(sat * 1.6, 0.0, 1.0)));

  float t = smoothstep(0.02, 0.9, luma / (luma + 0.35));
  c *= mix(uShadowTint, uHighlightTint, t);

  vec3 p = c / (c + 0.18);
  p = clamp((p - 0.5) * uContrast + 0.5, 0.0, 0.9999);
  c = 0.18 * p / (1.0 - p);

  if (uUnderwater > 0.001) {
    vec3 uwTint = vec3(ASHFOX_UW_TINT_RGB);
    float beam = pow(max(0.0, 0.5 + 0.5 * sin(vUv.x * 16.0 + vUv.y * 4.0 + uUnderwaterTime * 0.9) * cos(vUv.x * 9.0 - uUnderwaterTime * 0.6)), 2.2);
    float rayBand = smoothstep(0.15, 0.95, vUv.y) * beam * 0.085;
    vec3 uwColor = mix(c * vec3(0.45, 0.88, 0.96), uwTint * 1.35, 0.28) + vec3(0.12, 0.38, 0.44) * rayBand;
    c = mix(c, uwColor, clamp(uUnderwater, 0.0, 1.0));
  }

  vec2 d = vUv - 0.5;
  float vig = 1.0 - uVignette * smoothstep(0.25, 0.85, dot(d, d) * 2.2);
  c *= vig;

  vec3 srgb = ashfoxLinearToSrgb(ashfoxAcesFilmic(c));
  gl_FragColor = vec4(srgb, src.a);
}
