uniform highp sampler2D tBloomSource;
varying vec2 vUv;

#ifdef ASHFOX_BLOOM_PREFILTER
uniform vec2 uBloomSize;
uniform float uBloomThreshold;

vec3 ashfoxBloomTap(vec3 color, float threshold) {
  vec3 hdr = max(color, 0.0);
  float luma = dot(hdr, vec3(0.2126, 0.7152, 0.0722));
  return hdr * (max(luma - threshold, 0.0) / max(luma, 0.0001));
}

vec3 ashfoxBloomPrefilter(highp sampler2D source, vec2 pixel, vec2 size, float threshold) {
  vec2 sourceSize = vec2(textureSize(source, 0));
  // Partition the source into texel footprints, including edges at odd sizes.
  vec2 start = floor(pixel * sourceSize / size);
  vec2 end = floor((pixel + 1.0) * sourceSize / size);
  vec3 sum = vec3(0.0);
  for (float y = start.y; y < end.y; y++) {
    for (float x = start.x; x < end.x; x++) {
      vec3 color = texelFetch(source, ivec2(x, y), 0).rgb;
      sum += ashfoxBloomTap(color, threshold);
    }
  }
  vec2 extent = end - start;
  return sum / (extent.x * extent.y);
}
#endif

void main() {
#ifdef ASHFOX_BLOOM_PREFILTER
  gl_FragColor = vec4(ashfoxBloomPrefilter(tBloomSource, floor(gl_FragCoord.xy), uBloomSize, uBloomThreshold), 0.0);
#else
  gl_FragColor = vec4(texture2D(tBloomSource, vUv).rgb, 0.0);
#endif
}
