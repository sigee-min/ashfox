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
    // Razor-thin silver-white rain hairline with soft leading lower droplet tip.
    float core = exp(-vCorner.x * vCorner.x * 13.0);
    float tail = smoothstep(-1.0, -0.60, vCorner.y) * smoothstep(1.0, 0.12, vCorner.y);
    float head = 0.65 + 0.35 * (1.0 - (vCorner.y * 0.5 + 0.5));
    mask = core * tail * head;
    vec3 silver = vec3(0.84, 0.89, 0.96);
    float tintLum = max(dot(uSkyTint, vec3(0.2126, 0.7152, 0.0722)), 0.05);
    vec3 litTint = mix(vec3(0.82), (uSkyTint / tintLum) * 0.92, 0.35);
    color = mix(vColor, silver, 0.55) * litTint * ashfoxWeatherGain(vCorner.y);
  } else {
    mask = ashfoxWeatherMask(1, vCorner, vPhase);
  }
  float alpha = mask * vAlpha;
  gl_FragColor = vec4(color, alpha);
  #include <fog_fragment>
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
