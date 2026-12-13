uniform highp sampler2D tNearBlur;
uniform highp sampler2D tFarBlur;

float ashfoxDofFarMix(vec2 uv) {
  return smoothstep(0.25, 1.0, ashfoxDofCoc(uv) * uMaxCoc);
}

vec3 ashfoxDofResolve(vec3 sharp, vec4 nearBlur, vec4 farBlur, float farMix) {
  return mix(sharp, farBlur.rgb, farMix) * (1.0 - nearBlur.a) + nearBlur.rgb;
}

vec3 ashfoxDofBlend(vec3 sharp, vec2 uv) {
  vec4 nearBlur = texture2D(tNearBlur, uv);
  vec4 farBlur = texture2D(tFarBlur, uv);
  return ashfoxDofResolve(sharp, nearBlur, farBlur, ashfoxDofFarMix(uv) * farBlur.a);
}
