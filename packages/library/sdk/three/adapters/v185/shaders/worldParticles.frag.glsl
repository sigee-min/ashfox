uniform int uSpriteShape;
uniform float uIsAdditive;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vSeed;
varying float vPhase;
varying float vEmissive;
#ifdef ASHFOX_PARTICLE_LIGHTS
uniform bool uParticlePost;
uniform highp sampler2D uParticleDepth;
uniform mat4 uParticleProjectionInverse;
varying vec2 vParticleDepth;

float particleFade() {
  float z = texelFetch(uParticleDepth,ivec2(gl_FragCoord.xy),0).r;
  #ifndef USE_REVERSED_DEPTH_BUFFER
    z = z * 2.0 - 1.0;
  #endif
  vec4 view = uParticleProjectionInverse * vec4(0.0,0.0,z,1.0);
  float gap = -view.z / view.w - vParticleDepth.x;
  return vParticleDepth.y > 0.0 ? smoothstep(0.0,vParticleDepth.y,gap) : step(0.0,gap);
}
#endif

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
  #ifdef ASHFOX_PARTICLE_LIGHTS
    if (uParticlePost) alpha *= particleFade();
  #endif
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
    color = vColor * (0.88 + 0.12 * vCorner.y);
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
}
