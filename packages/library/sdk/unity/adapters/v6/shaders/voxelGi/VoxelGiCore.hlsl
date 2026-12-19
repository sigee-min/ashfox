// HLSL projection of packages/library/sdk/shader-core/voxelGi/voxelGi.core.glsl (Track A, #3047).
#ifndef ASHFOX_VOXEL_GI_CORE_INCLUDED
#define ASHFOX_VOXEL_GI_CORE_INCLUDED

float ashfoxLpvEvalFlux(float4 sh, float3 dir) {
    float v = sh.x * 0.28209479 + dot(sh.yzw, dir) * 0.48860251;
    return max(v, 0.0);
}

float4 ashfoxLpvAddDir(float4 sh, float energy, float3 dir) {
    return sh + float4(energy * 0.28209479, dir * (energy * 0.48860251));
}

float ashfoxLpvEvalChannel(float4 sh, float3 normal) {
    float nLen = length(normal);
    float3 n = nLen > 0.00001 ? normal / nLen : float3(0.0, 1.0, 0.0);
    return max(sh.x * 0.88622693 + dot(sh.yzw, n) * 1.02332671, 0.0);
}

float3 ashfoxLpvEvalIndirect(float4 shR, float4 shG, float4 shB, float3 normal) {
    return float3(
        ashfoxLpvEvalChannel(shR, normal),
        ashfoxLpvEvalChannel(shG, normal),
        ashfoxLpvEvalChannel(shB, normal)
    );
}

float ashfoxLpvPassThrough(float opacity, float transmittance) {
    float block = opacity * (1.0 - transmittance);
    return saturate(1.0 - block);
}

float3 ashfoxGiCombine(float3 directRgb, float3 lpvIndirectRgb, float skyVisibility, float staticBounceExcluded) {
    float giMask = staticBounceExcluded > 0.5 ? 1.0 : 0.0;
    return directRgb + max(lpvIndirectRgb, (float3)0.0) * giMask * saturate(skyVisibility);
}

#endif
