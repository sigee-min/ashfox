#ifdef ASHFOX_PARTICLE_LIGHTS
uniform bool uParticlePost;
uniform highp sampler2D uParticleDepth;
uniform mat4 uParticleProjectionInverse;
varying vec2 vParticleDepth;

// @ashfox:generated-start particleSurface
// Generated from packages/library/sdk/shader-core/particleSurface.core.glsl (glsl); do not edit.
vec3 ashfoxSplashNormal(float dx, float dz, float span) {
  return normalize(vec3(-dx, span, -dz));
}

float ashfoxDepthFade(float gap, float width) {
  if (width > 0.0) { return smoothstep(0.0, width, gap); }
  return step(0.0, gap);
}
// @ashfox:generated-end particleSurface
float particleFade() {
  float z = texelFetch(uParticleDepth,ivec2(gl_FragCoord.xy),0).r;
  #ifndef USE_REVERSED_DEPTH_BUFFER
    z = z * 2.0 - 1.0;
  #endif
  vec4 view = uParticleProjectionInverse * vec4(0.0,0.0,z,1.0);
  float gap = -view.z / view.w - vParticleDepth.x;
  return ashfoxDepthFade(gap,vParticleDepth.y);
}
#endif
