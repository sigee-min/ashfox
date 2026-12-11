uniform sampler2D tBloomSource;
uniform vec2 uBloomOffset;
uniform float uBloomThreshold;
varying vec2 vUv;

#ifdef ASHFOX_BLOOM_PREFILTER
vec3 ashfoxBloomTap(vec2 uv) {
  vec3 hdr = max(texture2D(tBloomSource, uv).rgb, 0.0);
  float luma = dot(hdr, vec3(0.2126, 0.7152, 0.0722));
  return hdr * (max(luma - uBloomThreshold, 0.0) / max(luma, 0.0001));
}
#endif

void main() {
#ifdef ASHFOX_BLOOM_PREFILTER
  vec2 d = uBloomOffset;
  vec3 sum = ashfoxBloomTap(vUv + vec2(-d.x, -d.y));
  sum += ashfoxBloomTap(vUv + vec2(d.x, -d.y));
  sum += ashfoxBloomTap(vUv + vec2(-d.x, d.y));
  sum += ashfoxBloomTap(vUv + d);
  gl_FragColor = vec4(sum * 0.25, 0.0);
#else
  gl_FragColor = vec4(texture2D(tBloomSource, vUv).rgb, 0.0);
#endif
}
