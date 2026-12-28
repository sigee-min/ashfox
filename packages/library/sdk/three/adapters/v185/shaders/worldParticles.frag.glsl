uniform sampler2D uParticleAtlas;
uniform int uSpriteShape;
uniform float uIsAdditive;
uniform float uHasSceneDepth;
uniform sampler2D uSceneDepthTex;
uniform mat4 uSceneProjectionInverse;
uniform vec2 uResolution;
uniform float uReversedDepth;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vSeed;
varying float vPhase;
varying float vEmissive;
varying float vViewDepth;
varying float vSoftFade;
varying float vPixelRadius;
varying vec3 vWaterView;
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

float ashfoxParticleSceneDepthM(vec2 screenUv) {
  float rawD = texture2D(uSceneDepthTex, screenUv).r;
  bool valid = uReversedDepth > 0.5
    ? (rawD > 0.000001 && rawD <= 1.0)
    : (rawD >= 0.0 && rawD < 0.999999);
  if (!valid) return -1.0;
  float ndcZ = uReversedDepth > 0.5 ? rawD : rawD * 2.0 - 1.0;
  float z = uSceneProjectionInverse[2].z * ndcZ + uSceneProjectionInverse[3].z;
  float w = uSceneProjectionInverse[2].w * ndcZ + uSceneProjectionInverse[3].w;
  return abs(w) > 1e-6 ? -z / w : -1.0;
}

void main() {
  vec4 sprite = texture2D(uParticleAtlas, ashfoxParticleUv(uSpriteShape, vCorner));
  float r2 = dot(vCorner, vCorner);
  float r = sqrt(r2);
  if (uSpriteShape == ASHFOX_SPRITE_CROSS_CARD) {
    float detail = smoothstep(2.5, 6.0, vPixelRadius);
    float softA = max(0.0, 1.0 - r2);
    sprite = vec4(mix(vec3(1.0), sprite.rgb, detail), mix(softA, sprite.a, detail));
  } else if (uSpriteShape == ASHFOX_SPRITE_SHARD) {
    float detail = smoothstep(1.5, 4.0, vPixelRadius);
    float softA = exp(-r2 * 2.8) * (1.0 - smoothstep(0.55, 1.0, r));
    sprite = vec4(mix(vec3(1.0), sprite.rgb, detail), mix(softA, sprite.a, detail));
  } else if (uSpriteShape == ASHFOX_SPRITE_VOXEL_CUBE) {
    float detail = smoothstep(1.25, 3.0, vPixelRadius);
    float softA = 1.0 - smoothstep(0.2, 0.98, r);
    sprite = vec4(mix(vec3(1.0), sprite.rgb, detail), mix(softA, sprite.a, detail));
  }
  float alpha = sprite.a * vAlpha;
  if (uSpriteShape == ASHFOX_SPRITE_PUFF) {
    if (uIsAdditive <= 0.5) {
      float feather = 1.0 - smoothstep(0.18, 0.96, r);
      alpha *= feather * feather * 0.52;
    } else {
      alpha *= 1.0 - smoothstep(0.12, 0.98, r);
    }
  }
  if (uHasSceneDepth > 0.5 && vViewDepth > 0.0) {
    vec2 screenUv = clamp(gl_FragCoord.xy / max(uResolution, vec2(1.0)), vec2(0.001), vec2(0.999));
    float sceneZ = ashfoxParticleSceneDepthM(screenUv);
    if (sceneZ > 0.0) {
      float sepM = sceneZ - vViewDepth;
      if (sepM <= 0.0) {
        alpha = 0.0;
      } else {
        float fadeWidth = max(vSoftFade * 2.2, 1.35);
        alpha *= smoothstep(0.0, fadeWidth, sepM);
      }
    }
  }
  if (alpha <= 0.002) discard;

  vec3 color = vColor * sprite.rgb * ashfoxParticleGain(uIsAdditive > 0.5, vEmissive, vCorner.y);
  if (uAshfoxUnderwater > 0.0) {
    if (!uAshfoxWaterCapture) color = ashfoxWaterPath(color, length(vWaterView), 1.0 - uIsAdditive);
  } else if (uIsAdditive > 0.5) {
    #ifdef USE_FOG
      #ifdef FOG_EXP2
        float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
      #else
        float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
      #endif
      color *= 1.0 - clamp(fogFactor, 0.0, 1.0);
    #endif
  }
  gl_FragColor = vec4(color, alpha);
  if (uIsAdditive <= 0.5) {
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    if (uAshfoxUnderwater == 0.0) {
      #include <fog_fragment>
    }
  }
}
