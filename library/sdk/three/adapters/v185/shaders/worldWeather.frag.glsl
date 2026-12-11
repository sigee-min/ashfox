uniform float uMode;
uniform vec3 uSkyTint;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vPhase;

#include <fog_pars_fragment>

void main() {
  float mask = 0.0;
  if (uMode < 0.5) {
    float xFade = 1.0 - smoothstep(0.15, 0.95, abs(vCorner.x));
    float yFade = 1.0 - smoothstep(0.35, 1.0, abs(vCorner.y));
    mask = xFade * yFade;
  } else if (uMode < 1.5) {
    float d = length(vCorner);
    mask = smoothstep(1.0, 0.2, d);
  } else {
    float r = length(vec2(vCorner.x, vCorner.y * 1.35));
    float ring = smoothstep(0.98, 0.62, r) * smoothstep(0.25, 0.58, r);
    float crown = smoothstep(0.75, 0.15, length(vCorner - vec2(0.0, 0.25)));
    mask = max(ring, crown * (1.0 - vPhase) * 0.8);
  }

  float alpha = mask * vAlpha;
  if (alpha < 0.004) discard;

  vec3 color = vColor * uSkyTint * (0.9 + 0.1 * vCorner.y);
  gl_FragColor = vec4(color, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
