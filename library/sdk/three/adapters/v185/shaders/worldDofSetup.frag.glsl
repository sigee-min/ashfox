uniform highp sampler2D tDofSource;
varying vec2 vUv;
layout(location = 0) out vec4 nearField;
layout(location = 1) out vec4 farField;

void main() {
  float coc = ashfoxDofCoc(vUv);
  vec3 color = texture2D(tDofSource, vUv).rgb;
  float nearCoc = max(-coc, 0.0);
  float farCoc = max(coc, 0.0);
  nearField = vec4(color * nearCoc, nearCoc);
  farField = vec4(color * farCoc, farCoc);
}
