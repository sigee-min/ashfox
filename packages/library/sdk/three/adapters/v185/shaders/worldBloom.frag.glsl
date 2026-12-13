uniform highp sampler2D tBloomSource;
varying vec2 vUv;

#ifdef ASHFOX_BLOOM_PREFILTER
#ifdef ASHFOX_POST_SSR
uniform sampler2D tReflection;
#endif
uniform vec2 uBloomSize;
uniform float uBloomThreshold;

vec4 ashfoxBloomPrefilter(highp sampler2D source, vec2 pixel, vec2 size, float threshold, vec3 reflection) {
  vec2 sourceSize = vec2(textureSize(source, 0));
  // Partition the source into texel footprints, including edges at odd sizes.
  vec2 start = floor(pixel * sourceSize / size);
  vec2 end = floor((pixel + 1.0) * sourceSize / size);
  vec3 sum = vec3(0.0);
#ifdef ASHFOX_BLOOM_METER
  highp float rawLuma = 0.0;
#endif
#ifdef ASHFOX_POST_DOF
  vec4 dofNear = texture2D(tNearBlur, vUv);
  vec4 dofFar = texture2D(tFarBlur, vUv);
  float farMix = ashfoxDofFarMix(vUv) * dofFar.a;
#endif
  for (float y = start.y; y < end.y; y++) {
    for (float x = start.x; x < end.x; x++) {
      vec4 tap = texelFetch(source, ivec2(x, y), 0);
      vec3 color = tap.rgb + tap.a * reflection;
#ifdef ASHFOX_POST_DOF
      color = ashfoxDofResolve(color, dofNear, dofFar, farMix);
#endif
      color = max(color, 0.0);
      float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
#ifdef ASHFOX_BLOOM_METER
      rawLuma += luma;
#endif
      sum += color * (max(luma - threshold, 0.0) / max(luma, 0.0001));
    }
  }
  vec2 extent = end - start;
  float samples = extent.x * extent.y;
#ifdef ASHFOX_BLOOM_METER
  return vec4(sum / samples, log2(max(rawLuma / samples, 0.0000152587890625)));
#else
  return vec4(sum / samples, 0.0);
#endif
}
#endif

void main() {
#ifdef ASHFOX_BLOOM_PREFILTER
  vec3 reflection = vec3(0.0);
#ifdef ASHFOX_POST_SSR
  reflection = texture2D(tReflection, vUv).rgb;
#endif
  gl_FragColor = ashfoxBloomPrefilter(tBloomSource, floor(gl_FragCoord.xy), uBloomSize, uBloomThreshold, reflection);
#else
  gl_FragColor = vec4(texture2D(tBloomSource, vUv).rgb, 0.0);
#endif
}
