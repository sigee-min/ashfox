uniform float uMode;
uniform vec3 uSkyTint;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vPhase;

varying vec3 vWaterView;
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
    // Smooth continuous translucent rain hairline (soft core prevents dotted/aliased streaks).
    float core = exp(-vCorner.x * vCorner.x * 5.2);
    float tail = smoothstep(-1.0, -0.52, vCorner.y) * smoothstep(1.0, 0.10, vCorner.y);
    float head = 0.60 + 0.40 * (1.0 - (vCorner.y * 0.5 + 0.5));
    mask = core * tail * head;
    vec3 silver = vec3(0.76, 0.83, 0.92);
    float tintLum = max(dot(uSkyTint, vec3(0.2126, 0.7152, 0.0722)), 0.05);
    vec3 litTint = mix(vec3(0.78), (uSkyTint / tintLum) * 0.88, 0.32);
    // Preserve warm lantern-scattered vColor without washing it out with sky tint.
    float sat = length(vColor - vec3(dot(vColor, vec3(0.2126, 0.7152, 0.0722))));
    color = mix(mix(vColor, silver, 0.42) * litTint, vColor * 1.25, clamp(sat * 2.2, 0.0, 1.0)) * ashfoxWeatherGain(vCorner.y);
  } else if (uMode >= 1.5) {
    // Delicate ground-lying micro ripple ring (no thick cartoon donut).
    float r = length(vCorner);
    float ringPos = mix(0.25, 0.88, vPhase);
    float ring = exp(-pow((r - ringPos) / 0.11, 2.0)) * (1.0 - vPhase);
    float dotCore = exp(-r * r * 14.0) * max(1.0 - vPhase * 2.2, 0.0);
    mask = clamp(ring * 0.58 + dotCore * 0.65, 0.0, 1.0);
    color = mix(vec3(0.88, 0.93, 0.98), color, 0.35);
  } else {
    mask = ashfoxWeatherMask(1, vCorner, vPhase);
  }
  float alpha = mask * vAlpha;
  gl_FragColor = vec4(color, alpha);
  if (uAshfoxUnderwater > 0.0) {
    if (!uAshfoxWaterCapture) gl_FragColor.rgb = ashfoxWaterPath(gl_FragColor.rgb, length(vWaterView), 1.0);
  } else {
    #include <fog_fragment>
  }
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
