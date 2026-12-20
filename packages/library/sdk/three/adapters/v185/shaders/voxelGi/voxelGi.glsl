// WebGL2 GLSL projection of packages/library/sdk/shader-core/voxelGi/voxelGi.core.glsl.
// Pure directional L1-SH Voxel GI helpers (Track A, #3047).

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
  return clamp(1.0 - block, 0.0, 1.0);
}

vec3 ashfoxGiCombine(vec3 directRgb, vec3 lpvIndirectRgb, float skyVisibility, float staticBounceExcluded) {
  float giMask = staticBounceExcluded > 0.5 ? 1.0 : 0.0;
  return directRgb + max(lpvIndirectRgb, vec3(0.0)) * giMask * clamp(skyVisibility, 0.0, 1.0);
}
