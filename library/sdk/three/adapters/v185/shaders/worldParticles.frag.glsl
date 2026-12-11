uniform vec3 uSkyTint;
uniform int uSpriteShape;
uniform float uIsAdditive;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vSeed;
varying float vPhase;
varying float vEmissive;
varying float vLitTint;

#include <fog_pars_fragment>

void main() {
  float mask = 0.0;
  if (uSpriteShape == 0) {
    vec2 p = vCorner * 3.0 + vSeed * 31.0;
    float lumps = sin(p.x * 1.7 + sin(p.y * 1.3)) * sin(p.y * 1.9 + sin(p.x * 1.1));
    mask = smoothstep(1.0, 0.14, length(vCorner) + lumps * 0.15);
  } else if (uSpriteShape == 1) {
    float boxD = max(abs(vCorner.x), abs(vCorner.y));
    mask = smoothstep(0.95, 0.58, boxD);
  } else if (uSpriteShape == 2) {
    float wave = sin(vCorner.y * 4.5 + vSeed * 12.0) * 0.08;
    float leafD = length(vec2((vCorner.x + wave) * 1.45, vCorner.y));
    mask = smoothstep(0.95, 0.42, leafD);
  } else {
    float shardD = abs(vCorner.x) * 2.1 + abs(vCorner.y) * 0.85;
    mask = smoothstep(0.98, 0.28, shardD);
  }

  float alpha = mask * vAlpha;
  if (alpha < 0.004) discard;

  vec3 color;
  if (uIsAdditive > 0.5) {
    color = vColor * max(vEmissive, 0.25);
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #ifdef USE_FOG
      #ifdef FOG_EXP2
        float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
      #else
        float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
      #endif
      gl_FragColor.rgb *= 1.0 - clamp(fogFactor, 0.0, 1.0);
    #endif
  } else {
    vec3 tint = mix(vec3(1.0), uSkyTint, vLitTint);
    color = vColor * tint * (0.88 + 0.12 * vCorner.y);
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
}
