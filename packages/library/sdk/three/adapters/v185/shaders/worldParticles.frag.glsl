uniform sampler2D uParticleAtlas;
uniform int uSpriteShape;
uniform float uIsAdditive;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vSeed;
varying float vPhase;
varying float vEmissive;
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
vec2 ashfoxParticleUv(int spriteId, vec2 p) {
  return (vec2(0.5) + p * 0.46875 + vec2(0.0, float(spriteId))) * vec2(1.0, 0.25);
}

float ashfoxParticleGain(bool isAdditive, float emissive, float y) {
  return isAdditive ? max(emissive, 0.25) : 0.88 + 0.12 * y + emissive;
}
// @ashfox:generated-end particleMask

void main() {
  vec4 sprite = texture2D(uParticleAtlas, ashfoxParticleUv(uSpriteShape, vCorner));
  float alpha = sprite.a * vAlpha;
  #ifdef ASHFOX_PARTICLE_LIGHTS
    if (uParticlePost) alpha *= particleFade();
  #endif

  vec3 color = vColor * sprite.rgb * ashfoxParticleGain(uIsAdditive > 0.5, vEmissive, vCorner.y);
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
