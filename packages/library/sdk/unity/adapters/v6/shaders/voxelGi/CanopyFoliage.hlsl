// HLSL projection of packages/library/sdk/shader-core/voxelGi/canopyFoliage.core.glsl (Track A, #3047).
#ifndef ASHFOX_CANOPY_FOLIAGE_INCLUDED
#define ASHFOX_CANOPY_FOLIAGE_INCLUDED

float3 ashfoxCanopyDisp(float3 wp, float swayW, float time, float amp, float freq) {
    if (swayW <= 0.0 || amp <= 0.0) {
        return (float3)0.0;
    }
    float t = time * freq;
    float p1 = dot(wp.xz, float2(0.29, 0.21)) + wp.y * 0.14;
    float p2 = dot(wp.xz, float2(-0.17, 0.26)) + wp.y * 0.09;
    float gust = sin(t + p1) * (0.68 + 0.32 * sin(t * 0.43 + p2));
    float flutter = 0.22 * sin(t * 1.85 + dot(wp, float3(0.71, 0.53, -0.61)));
    float w = clamp(swayW, 0.0, 0.75) * amp;
    return float3(
        (0.82 * gust - 0.57 * flutter) * w,
        0.12 * flutter * w,
        (0.57 * gust + 0.82 * flutter) * w
    );
}

float3 ashfoxCanopyBlendNormal(float3 faceN, float3 volN, float blend) {
    float vl = length(volN);
    float fl = max(length(faceN), 0.00001);
    float3 fn = faceN / fl;
    if (vl <= 0.00001) {
        return fn;
    }
    float3 vn = volN / vl;
    float3 b = lerp(fn, vn, saturate(blend));
    float bl = length(b);
    return bl <= 0.00001 ? fn : b / bl;
}

float3 ashfoxCanopyTransmission(
    float3 normal,
    float3 viewDir,
    float3 sunDir,
    float3 sunColor,
    float3 albedo,
    float thickness,
    float strength,
    float power
) {
    float sLen = max(length(sunDir), 0.00001);
    float3 s = sunDir / sLen;
    float3 h = normalize(s + normal * 0.42);
    float backDot = pow(clamp(dot(viewDir, -h), 0.0, 1.0), power);
    float wrapSun = clamp(0.45 - 0.55 * dot(normal, s), 0.0, 1.0);
    float dayFade = clamp(s.y * 1.5 + 0.2, 0.0, 1.0);
    float atten = exp(-max(thickness, 0.0) * 1.15);
    float k = (backDot * 0.78 + wrapSun * 0.18) * strength * dayFade * atten;
    return albedo * sunColor * float3(1.18, 0.96, 0.68) * k;
}

float2 ashfoxCanopyParallaxUv(float2 uv, float3 viewDirTangent, float layerHeight, float depthScale) {
    float vz = max(abs(viewDirTangent.z), 0.35);
    float2 shift = (viewDirTangent.xy / vz) * ((1.0 - saturate(layerHeight)) * depthScale);
    return uv - shift;
}

#endif
