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
            // @ashfox:grade
            float4 Frag(Varyings i) : SV_Target
            {
                UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
                float4 src = SAMPLE_TEXTURE2D_X(_BlitTexture, sampler_LinearClamp, i.texcoord);
                return float4(displayLinear(src.rgb, _AshfoxCool.rgb, _AshfoxWarm.rgb, _AshfoxWarm.a, _AshfoxCool.a, _AshfoxEV), src.a);
            }
            ENDHLSL
        }
    }
}
