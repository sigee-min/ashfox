uniform sampler2D tDiffuse;
uniform float uVibrance;
uniform float uContrast;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;
uniform float uVignette;
uniform float uUnderwater;
uniform float uUnderwaterTime;
varying vec2 vUv;

void main() {
  vec4 src = texture2D(tDiffuse, vUv);
  vec3 c = max(src.rgb, 0.0);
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
  gl_FragColor = vec4(c * vig, src.a);
}
