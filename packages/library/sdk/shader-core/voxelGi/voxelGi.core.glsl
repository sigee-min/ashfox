// Pure GLSL subset: directional L1-SH Voxel GI (Track A, #3047).
// Zero uniform/varying/sampler/preprocessor directives; scalar broadcast via ashfoxVec3(s).
// Weights: direct = 0.25, side = 0.125 (sum = 0.75 <= 1.0 energy-conserving).

float ashfoxLpvEvalFlux(vec4 sh, vec3 dir) {
  float v = sh.x * 0.28209479 + dot(sh.yzw, dir) * 0.48860251;
  return max(v, 0.0);
}

vec4 ashfoxLpvAddDir(vec4 sh, float energy, vec3 dir) {
  return sh + vec4(energy * 0.28209479, dir * (energy * 0.48860251));
}

float ashfoxLpvEvalChannel(vec4 sh, vec3 normal) {
  float nLen = length(normal);
  vec3 n = nLen > 0.00001 ? normal / nLen : vec3(0.0, 1.0, 0.0);
  return max(sh.x * 0.88622693 + dot(sh.yzw, n) * 1.02332671, 0.0);
}

vec3 ashfoxLpvEvalIndirect(vec4 shR, vec4 shG, vec4 shB, vec3 normal) {
  return vec3(
    ashfoxLpvEvalChannel(shR, normal),
    ashfoxLpvEvalChannel(shG, normal),
    ashfoxLpvEvalChannel(shB, normal)
  );
}

float ashfoxLpvPassThrough(float opacity, float transmittance) {
  float block = opacity * (1.0 - transmittance);
  return saturate(1.0 - block);
}

// Guard against double-counting baked static bounce against indirect GI RGB.
vec3 ashfoxGiCombine(vec3 directRgb, vec3 lpvIndirectRgb, float skyVisibility, float staticBounceExcluded) {
  float giMask = staticBounceExcluded > 0.5 ? 1.0 : 0.0;
  return directRgb + max(lpvIndirectRgb, ashfoxVec3(0.0)) * giMask * saturate(skyVisibility);
}

// Sanitizes radiance to finite non-negative linear RGB capped at maxRadiance.
vec3 ashfoxGiClampRadiance(vec3 rad, float maxRadiance) {
  float r = (rad.r >= 0.0 && rad.r <= maxRadiance) ? rad.r : (rad.r > maxRadiance ? maxRadiance : 0.0);
  float g = (rad.g >= 0.0 && rad.g <= maxRadiance) ? rad.g : (rad.g > maxRadiance ? maxRadiance : 0.0);
  float b = (rad.b >= 0.0 && rad.b <= maxRadiance) ? rad.b : (rad.b > maxRadiance ? maxRadiance : 0.0);
  return vec3(r, g, b);
}

// Opacity-aware conservative 2x2x2 mip reduction (flux-conserving RGB, wall-safe opacity).
vec4 ashfoxGiOpacityAwareReduce(
  vec4 c0,
  vec4 c1,
  vec4 c2,
  vec4 c3,
  vec4 c4,
  vec4 c5,
  vec4 c6,
  vec4 c7,
  float maxRadiance
) {
  vec3 sumRad = c0.rgb + c1.rgb + c2.rgb + c3.rgb + c4.rgb + c5.rgb + c6.rgb + c7.rgb;
  float sumAlpha = c0.a + c1.a + c2.a + c3.a + c4.a + c5.a + c6.a + c7.a;
  float outAlpha = saturate(sumAlpha * 0.25);
  return vec4(ashfoxGiClampRadiance(sumRad * 0.125, maxRadiance), outAlpha);
}
