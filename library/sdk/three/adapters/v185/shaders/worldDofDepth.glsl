uniform highp sampler2D tDofDepth;
uniform highp mat4 uDofProjectionInverse;
uniform bool uDofReverseDepth;

highp float ashfoxDofViewDepth(vec2 uv) {
  highp float d = texture2D(tDofDepth, uv).r;
  highp float clipZ = uDofReverseDepth ? d : d * 2.0 - 1.0;
  highp vec4 view = uDofProjectionInverse * vec4(uv * 2.0 - 1.0, clipZ, 1.0);
  return -view.z / max(view.w, 0.000001);
}
