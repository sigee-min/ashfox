#ifdef ASHFOX_POST_SSR
uniform sampler2D tReflection;
#endif
uniform highp sampler2D tDofSource;
varying vec2 vUv;
layout(location = 0) out vec4 nearField;
layout(location = 1) out vec4 farField;

void main() {
  float coc = ashfoxDofCoc(vUv);
  vec4 source = texture2D(tDofSource, vUv);
  vec3 color = source.rgb;
#ifdef ASHFOX_POST_SSR
  color += source.a * texture2D(tReflection, vUv).rgb;
#endif
  float nearCoc = max(-coc, 0.0);
  float farCoc = max(coc, 0.0);
  nearField = vec4(color * nearCoc, nearCoc);
  farField = vec4(color * farCoc, farCoc);
}
