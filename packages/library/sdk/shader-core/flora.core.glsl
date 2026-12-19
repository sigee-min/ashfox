// Pure foliage distance-collapse, cantilever wind-sway and two-sided lighting kernels.
float ashfoxFloraFade(float camDist) {
  return 1.0 - smoothstep(95.0, 130.0, camDist);
}

vec3 ashfoxFloraWindDisp(vec2 uv1, vec2 worldXZ, float time, float amp, float freq, float fade) {
  float tSway = uv1.y;
  if (tSway <= 0.0) {
    return vec3(0.0, 0.0, 0.0);
  }
  float hPacked = floor(uv1.x);
  float phase01 = uv1.x - hPacked;
  float bladeH = max(0.15, hPacked * 0.015625);
  float p1 = fract(dot(worldXZ, vec2(0.055, 0.04)) + phase01) * 6.2831853;
  float p2 = fract(dot(worldXZ, vec2(0.031, -0.024)) + phase01 * 2.0) * 6.2831853;
  float p3 = fract(dot(worldXZ, vec2(-0.083, 0.067)) + phase01 * 3.0) * 6.2831853;
  float tWind = time * freq;
  float gust = (0.32 + 0.68 * sin(tWind + p1)) * (0.72 + 0.28 * sin(tWind * 0.41 + p2));
  float flutter = 0.24 * sin(tWind * 1.73 + p3);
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

vec3 ashfoxFloraSssWrap(vec3 normal, vec3 sunDir, vec3 viewDir, vec3 sunColor, float sssPower, float transmission, float dayFade) {
  vec3 sssHalf = normalize(sunDir + normal * 0.45);
  float backDot = pow(max(saturate(dot(viewDir, -sssHalf)), 0.00001), sssPower);
  float wrapK = mix(0.25, 0.5, saturate(sunColor.r - sunColor.b));
  float wrapSun = saturate(wrapK - (1.0 - wrapK) * dot(normal, sunDir));
  return sunColor * (backDot * 0.95 + 0.16 * wrapSun) * transmission * dayFade;
}
