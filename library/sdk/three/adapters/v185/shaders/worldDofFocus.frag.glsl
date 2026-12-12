uniform highp sampler2D tPreviousFocus;
uniform vec2 uFocusUv;
uniform float uFocusBlend;
uniform bool uHasFocusHistory;

void main() {
  float previous = texelFetch(tPreviousFocus, ivec2(0), 0).r;
  float measured = ashfoxDofViewDepth(uFocusUv);
  float depth = uHasFocusHistory ? mix(previous, measured, uFocusBlend) : measured;
  gl_FragColor = vec4(depth, 0.0, 0.0, 1.0);
}
