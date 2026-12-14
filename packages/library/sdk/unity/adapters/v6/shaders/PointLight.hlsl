#include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
#include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/RealtimeLights.hlsl"

TEXTURE2D_ARRAY(_AshfoxFaces);
SAMPLER(sampler_AshfoxFaces);
float4 _AshfoxPoint[ASHFOX_MAX_CUBES];
float _AshfoxCubeCount;

// Mirror GetAdditionalLight's index translation before reading the full position.
float4 AshfoxLightPosition(uint index)
{
    #if !USE_CLUSTER_LIGHT_LOOP && !USE_FORWARD_PLUS
        index = GetPerObjectLightIndex(index);
    #endif
    #if USE_STRUCTURED_BUFFER_FOR_LIGHT_DATA
        return _AdditionalLightsBuffer[index].position;
    #else
        return _AdditionalLightsPosition[index];
    #endif
}

half AshfoxVisibility(float3 worldPos, uint index)
{
    if (_AshfoxCubeCount == 0.0) return 1.0;
    float4 source = AshfoxLightPosition(index);
    if (source.w == 0.0) return 1.0;
    for (int i = 0; i < _AshfoxCubeCount; ++i)
    {
        float3 delta = worldPos - _AshfoxPoint[i].xyz;
        float range = _AshfoxPoint[i].w;
        if (range <= 0.0 || any(source.xyz != _AshfoxPoint[i].xyz)) continue;
        delta.x = -delta.x;
        float3 d = abs(delta);
        int axis = d.x >= max(d.y,d.z) ? 0 : d.y >= d.z ? 1 : 2;
        float2 planeUv = float2(delta[(axis + 1) % 3], delta[(axis + 2) % 3]) / max(d[axis], 1e-6);
        float face = float(i * 6 + axis * 2 + (delta[axis] < 0.0 ? 1 : 0));
        float depth = SAMPLE_TEXTURE2D_ARRAY_LOD(_AshfoxFaces, sampler_AshfoxFaces, planeUv * 0.5 + 0.5, face, 0).r;
        return step(length(delta) / range, depth + 1.0 / ASHFOX_FACE_SIZE);
    }
    return 1.0;
}

Light AshfoxAdditional(uint index, InputData data, half4 mask, AmbientOcclusionFactor ao)
{
    Light light = GetAdditionalLight(index, data, mask, ao);
    light.shadowAttenuation *= AshfoxVisibility(data.positionWS, index);
    return light;
}
Light AshfoxAdditional(uint index, float3 positionWS)
{
    Light light = GetAdditionalLight(index, positionWS);
    light.shadowAttenuation *= AshfoxVisibility(positionWS, index);
    return light;
}
Light AshfoxAdditional(uint index, float3 positionWS, half4 mask)
{
    Light light = GetAdditionalLight(index, positionWS, mask);
    light.shadowAttenuation *= AshfoxVisibility(positionWS, index);
    return light;
}
#define GetAdditionalLight AshfoxAdditional
#include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl"
#undef GetAdditionalLight
