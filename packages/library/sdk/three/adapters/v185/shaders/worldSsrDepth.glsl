uniform highp sampler2D tSource;
uniform bool uReverse;
uniform bool uFirst;

void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 2;
  ivec2 high = min(base + 1, textureSize(tSource, 0) - 1);
  vec4 block = vec4(texelFetch(tSource, base, 0).r,
                    texelFetch(tSource, ivec2(high.x, base.y), 0).r,
                    texelFetch(tSource, ivec2(base.x, high.y), 0).r,
                    texelFetch(tSource, high, 0).r);
  if (uFirst && uReverse) block = 1.0 - block;
  gl_FragColor = vec4(min(min(block.x, block.y), min(block.z, block.w)));
}
