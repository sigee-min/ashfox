// Pure foliage distance-collapse and cantilever wind-sway kernels.
float ashfoxFloraFade(float camDist) {
  return 1.0 - smoothstep(95.0, 130.0, camDist);
}

vec3 ashfoxFloraWindDisp(vec2 uv1, vec2 originXZ, float time, float amp, float freq, float fade) {
  float tSway = uv1.y;
  if (tSway <= 0.0) {
    return vec3(0.0, 0.0, 0.0);
  }
  float hPacked = floor(uv1.x);
  float phase01 = uv1.x - hPacked;
  float bladeH = max(0.15, hPacked * 0.015625);
  float instPhase = fract(originXZ.x * 0.11 + originXZ.y * 0.08);
  float rootPhase = fract(phase01 + instPhase) * 6.2831853;
  float tWind = time * freq;
  float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
  float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
  float f = saturate(fade);
  float yArm = bladeH * tSway;
  float yEff = yArm * f;
  float bendW = tSway * tSway * f;
  vec2 rawDisp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (amp * bladeH * bendW);
  float maxHoriz = 0.34 * yEff;
  float rawLen = length(rawDisp);
  vec2 dispXZ = rawDisp * (maxHoriz / max(0.000001, maxHoriz + rawLen));
  float dyWorld = -yArm + sqrt(max(0.0, yEff * yEff - dot(dispXZ, dispXZ)));
  return vec3(dispXZ.x, dyWorld, dispXZ.y);
}

vec3 ashfoxFloraLocalDisp(vec3 worldDisp, vec3 c0, vec3 c1, vec3 c2) {
  return vec3(
    dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
    dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
    dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
  );
}
