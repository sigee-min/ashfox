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

// @ashfox:generated-start particleIds
// Generated from packages/library/sdk/shader-core/particleIds.core.glsl (glsl); do not edit.
const int ASHFOX_EMITTER_POINT = 0;
const int ASHFOX_EMITTER_BOX = 1;
const int ASHFOX_EMITTER_SURFACE = 2;
const int ASHFOX_SPRITE_PUFF = 0;
const int ASHFOX_SPRITE_VOXEL_CUBE = 1;
const int ASHFOX_SPRITE_CROSS_CARD = 2;
const int ASHFOX_SPRITE_SHARD = 3;

// Emitter shapes are packed as exact integer values in the origin texel.
bool ashfoxParticlePoint(float shape) {
  return int(shape) == ASHFOX_EMITTER_POINT;
}
// @ashfox:generated-end particleIds
// @ashfox:generated-start particleMask
// Generated from packages/library/sdk/shader-core/particleMask.core.glsl (glsl); do not edit.
float ashfoxParticleMask(int spriteId, vec2 p, float h) {
  if (spriteId == ASHFOX_SPRITE_VOXEL_CUBE) return 1.0 - smoothstep(0.58, 0.95, max(abs(p.x), abs(p.y)));
  if (spriteId == ASHFOX_SPRITE_CROSS_CARD) {
    float wave = sin(p.y * 4.5 + h * 12.0) * 0.08;
    return 1.0 - smoothstep(0.42, 0.95, length(vec2((p.x + wave) * 1.45, p.y)));
  }
  if (spriteId == ASHFOX_SPRITE_SHARD) return 1.0 - smoothstep(0.28, 0.98, abs(p.x) * 2.1 + abs(p.y) * 0.85);
  vec2 q = p * 3.0 + h * 31.0;
  float lumps = sin(q.x * 1.7 + sin(q.y * 1.3)) * sin(q.y * 1.9 + sin(q.x * 1.1));
  return 1.0 - smoothstep(0.14, 1.0, length(p) + lumps * 0.15);
}

float ashfoxParticleGain(bool isAdditive, float emissive, float y) {
  return isAdditive ? max(emissive, 0.25) : 0.88 + 0.12 * y;
}
// @ashfox:generated-end particleMask

void main() {
  float mask = ashfoxParticleMask(uSpriteShape, vCorner, vSeed);
  float alpha = mask * vAlpha;
  #ifdef ASHFOX_PARTICLE_LIGHTS
    if (uParticlePost) alpha *= particleFade();
  #endif
  if (alpha < 0.004) discard;

  vec3 color = vColor * ashfoxParticleGain(uIsAdditive > 0.5, vEmissive, vCorner.y);
  if (uIsAdditive > 0.5) {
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
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
}
