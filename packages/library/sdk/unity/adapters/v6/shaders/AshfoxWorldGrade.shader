Shader "Ashfox/WorldGrade"
{
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" }
        Pass
        {
            ZWrite Off ZTest Always Cull Off
            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment Frag
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "Packages/com.unity.render-pipelines.core/Runtime/Utilities/Blit.hlsl"
            float4 _AshfoxCool, _AshfoxWarm;
            float _AshfoxEV;
            float4 _AshfoxBloom;
            // @ashfox:grade

            // Filter thresholded HDR taps from the immutable URP color copy.
            float3 bloomAt(float2 uv)
            {
                float3 sum = 0;
                float total = 0;
                float sigma = 1.0 + _AshfoxBloom.z;
                [unroll] for (int y = -2; y <= 2; ++y)
                [unroll] for (int x = -2; x <= 2; ++x)
                {
                    float2 offset = float2(x, y);
                    float weight = exp(-dot(offset, offset) / (2.0 * sigma * sigma));
                    float2 tap = uv + offset * _BlitTexture_TexelSize.xy;
                    float3 hdr = SAMPLE_TEXTURE2D_X(_BlitTexture, sampler_LinearClamp, tap).rgb;
                    sum += weight * extractBloom(hdr, _AshfoxBloom.x);
                    total += weight;
                }
                return sum * (_AshfoxBloom.y / total);
            }

            float4 Frag(Varyings i) : SV_Target
            {
                UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
                float4 src = SAMPLE_TEXTURE2D_X(_BlitTexture, sampler_LinearClamp, i.texcoord);
                float3 hdr = src.rgb + bloomAt(i.texcoord);
                return float4(displayLinear(hdr, _AshfoxCool.rgb, _AshfoxWarm.rgb, _AshfoxWarm.a, _AshfoxCool.a, _AshfoxEV), src.a);
            }
            ENDHLSL
        }
    }
}
