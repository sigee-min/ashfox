uniform float uMode;
uniform vec3 uSkyTint;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vPhase;

#include <fog_pars_fragment>

// @ashfox:generated-start weatherMask
// Generated from packages/library/sdk/shader-core/weatherMask.core.glsl (glsl); do not edit.
float ashfoxWeatherMask(int kind, vec2 p, float age) {
  float mask = 1.0 - smoothstep(0.2, 1.0, length(p));
  if (kind == 0) {
    mask = (1.0 - smoothstep(0.15, 0.95, abs(p.x))) * (1.0 - smoothstep(0.35, 1.0, abs(p.y)));
  } else if (kind == 2) {
    float r = length(p * vec2(1.0, 1.35));
    float ring = (1.0 - smoothstep(0.62, 0.98, r)) * smoothstep(0.25, 0.58, r);
    float crown = 1.0 - smoothstep(0.15, 0.75, length(p - vec2(0.0,0.25)));
    mask = max(ring, crown * (1.0 - age) * 0.8);
  }
  return mask;
}

float ashfoxWeatherGain(float y) {
  return 0.9 + 0.1 * y;
}
// @ashfox:generated-end weatherMask

void main() {
  float mask;
  vec3 color = vColor * uSkyTint * ashfoxWeatherGain(vCorner.y);
  if (uMode < 0.5) {
    // Razor-thin perspective-correct rain streak with soft leading lower droplet tip.
    float core = exp(-vCorner.x * vCorner.x * 22.0);
    float tail = smoothstep(-1.0, -0.55, vCorner.y) * smoothstep(1.0, 0.1, vCorner.y);
    float head = 0.6 + 0.4 * (1.0 - (vCorner.y * 0.5 + 0.5));
    mask = core * tail * head;
    color *= 0.92;
  } else {
    mask = ashfoxWeatherMask(1, vCorner, vPhase);
  }
  float alpha = mask * vAlpha;
  gl_FragColor = vec4(color, alpha);
  #include <fog_fragment>
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
