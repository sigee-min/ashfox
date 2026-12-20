// WebGL2 GLSL projection of packages/library/sdk/shader-core/voxelGi/canopyFoliage.core.glsl.
// Shared canopy deformation, backlit transmission and layered parallax (Track A, #3047).

vec3 ashfoxCanopyDisp(vec3 wp, float swayW, float time, float amp, float freq) {
  if (swayW <= 0.0 || amp <= 0.0) {
    return vec3(0.0);
  }
  float t = time * freq;
  float p1 = dot(wp.xz, vec2(0.29, 0.21)) + wp.y * 0.14;
  float p2 = dot(wp.xz, vec2(-0.17, 0.26)) + wp.y * 0.09;
  float gust = sin(t + p1) * (0.68 + 0.32 * sin(t * 0.43 + p2));
  float flutter = 0.22 * sin(t * 1.85 + dot(wp, vec3(0.71, 0.53, -0.61)));
  float w = clamp(swayW, 0.0, 0.75) * amp;
  return vec3(
    (0.82 * gust - 0.57 * flutter) * w,
    0.12 * flutter * w,
    (0.57 * gust + 0.82 * flutter) * w
  );
}

vec3 ashfoxCanopyBlendNormal(vec3 faceN, vec3 volN, float blend) {
  float vl = length(volN);
  float fl = max(length(faceN), 0.00001);
  vec3 fn = faceN / fl;
  if (vl <= 0.00001) {
    return fn;
  }
  vec3 vn = volN / vl;
  vec3 b = mix(fn, vn, clamp(blend, 0.0, 1.0));
  float bl = length(b);
  return bl <= 0.00001 ? fn : b / bl;
}

vec3 ashfoxCanopyTransmission(
  vec3 normal,
  vec3 viewDir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 albedo,
  float thickness,
  float strength,
  float power
) {
  float sLen = max(length(sunDir), 0.00001);
  vec3 s = sunDir / sLen;
  vec3 h = normalize(s + normal * 0.38);
  float backDot = pow(clamp(dot(viewDir, -h), 0.0, 1.0), power);
  float wrapSun = clamp(0.48 - 0.52 * dot(normal, s), 0.0, 1.0);
  float dayFade = clamp(s.y * 1.5 + 0.2, 0.0, 1.0);
  float atten = exp(-max(thickness, 0.0) * 1.85);
  float k = (backDot * 1.85 + wrapSun * 0.36) * strength * dayFade * atten;
  vec3 tint = mix(vec3(1.12, 1.24, 0.38), vec3(1.42, 1.26, 0.44), backDot);
  return albedo * sunColor * tint * k;
}

vec2 ashfoxCanopyParallaxUv(vec2 uv, vec3 viewDirTangent, float layerHeight, float depthScale) {
  float vz = max(abs(viewDirTangent.z), 0.35);
  vec2 shift = (viewDirTangent.xy / vz) * ((1.0 - clamp(layerHeight, 0.0, 1.0)) * depthScale);
  return uv - shift;
}
