Shader "Hidden/Ashfox/Camera"
{
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" }
        ZWrite Off ZTest Always Cull Off
        HLSLINCLUDE
        #pragma target 4.5
        #pragma vertex Vert
        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareDepthTexture.hlsl"
        #include "Packages/com.unity.render-pipelines.core/Runtime/Utilities/Blit.hlsl"
        // @ashfox:camera
        TEXTURE2D_X(_Auxiliary);
        TEXTURE2D_X(_Second);
        TEXTURE2D(_History);
        float _HasHistory, _FieldScale;
        float4 _Meter, _Exposure, _Frame, _Focus, _Lens;
        float _Taps;
        float4 _Disc[@TAPS@];

        float4 Source(float2 uv)
        {
            return SAMPLE_TEXTURE2D_X_LOD(_BlitTexture, sampler_LinearClamp, uv, 0);
        }

        float DepthAt(float2 uv)
        {
            return LinearEyeDepth(SampleSceneDepth(uv), _ZBufferParams);
        }

        float HistoryValue()
        {
            return LOAD_TEXTURE2D(_History, int2(0,0)).r;
        }

        float TrackFocus(Varyings i) : SV_Target
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            float2 uv = _Focus.xy;
            if (_ProjectionParams.x < 0) uv.y = 1.0 - uv.y;
            float measured = DepthAt(uv);
            if (_HasHistory == 0) return measured;
            return lerp(HistoryValue(), measured, 1.0 - exp(-12.0 * _Frame.z));
        }

        float Coc(float2 uv)
        {
            float focus = _Focus.z > 0 ? HistoryValue() : _Focus.w;
            float radius = ashfoxCircleOfConfusion(DepthAt(uv), focus, _Lens.x, _Lens.y, _Lens.z);
            return clamp(radius / _Lens.w, -1.0, 1.0);
        }

        struct Fields { float4 foreground : SV_Target0; float4 background : SV_Target1; };

        Fields SplitFields(Varyings i)
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            float coc = Coc(i.texcoord);
            float4 color = float4(Source(i.texcoord).rgb, 1);
            Fields result;
            result.foreground = color * max(-coc, 0.0);
            result.background = color * max(coc, 0.0);
            return result;
        }

        Fields GatherFields(Varyings i)
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            float2 uv = i.texcoord;
            float4 nearSum = Source(uv);
            float4 farSum = SAMPLE_TEXTURE2D_X_LOD(_Auxiliary, sampler_LinearClamp, uv, 0);
            float radius = farSum.a;
            float coverage = min(nearSum.a, 1.0);
            [loop] for (int j = 0; j < _Taps; ++j)
            {
                float3 disc = _Disc[j].xyz;
                float2 offset = disc.xy * _Lens.w / _Frame.xy;
                float4 front = Source(uv + offset);
                float weight = saturate((front.a - disc.z) * (_Lens.w * _FieldScale) + 0.5);
                nearSum += front * weight;
                coverage += weight * min(front.a, 1.0);
                float4 back = SAMPLE_TEXTURE2D_X_LOD(_Auxiliary, sampler_LinearClamp, uv + offset * radius, 0);
                farSum += back * smoothstep(0.0, max(radius, 0.0001), back.a);
            }
            coverage = saturate(coverage * 4.0 / float(_Taps + 1));
            Fields result;
            result.foreground = float4(nearSum.rgb * coverage / max(nearSum.a, 0.0001), coverage);
            result.background = float4(farSum.rgb / max(farSum.a, 0.0001), min(farSum.a, 1.0));
            return result;
        }

        float4 ResolveFields(Varyings i) : SV_Target
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            float2 uv = i.texcoord;
            float4 sharp = Source(uv);
            float4 front = SAMPLE_TEXTURE2D_X_LOD(_Auxiliary, sampler_LinearClamp, uv, 0);
            float4 back = SAMPLE_TEXTURE2D_X_LOD(_Second, sampler_LinearClamp, uv, 0);
            float weight = smoothstep(0.25, 1.0, Coc(uv) * _Lens.w) * back.a;
            return float4(lerp(sharp.rgb, back.rgb, weight) * (1.0 - front.a) + front.rgb, sharp.a);
        }

        float4 Meter(Varyings i) : SV_Target
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            float2 sum = 0;
            [unroll] for (int y = 0; y < 4; y++)
            [unroll] for (int x = 0; x < 4; x++)
            {
                float2 pixel = floor(i.positionCS.xy) * 4 + float2(x,y);
                if (any(pixel >= _Meter.xy)) continue;
                float2 uv = (pixel + 0.5) / _Meter.xy;
                float weight = ashfoxMeterWeight(uv, _Meter.z);
                float luma = dot(max(Source(uv).rgb, 0), float3(0.2126, 0.7152, 0.0722));
                sum += float2(log2(max(luma, 0.0000152587890625)), 1) * weight;
            }
            return float4(sum, 0, 1);
        }

        float Adapt(Varyings i) : SV_Target
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            if (_HasHistory == 0) return clamp(0.0, _Exposure.x, _Exposure.y);
            int2 size = int2(ceil(_Meter.xy / 4));
            float2 sum = 0;
            [loop] for (int y = 0; y < size.y; ++y)
            [loop] for (int x = 0; x < size.x; ++x)
                sum += LOAD_TEXTURE2D_X(_BlitTexture, int2(x,y)).rg;
            float target = clamp(0.25 * (log2(0.18) - sum.x / sum.y), _Exposure.x, _Exposure.y);
            return ashfoxAdaptExposure(HistoryValue(), target, _Exposure.z, _Exposure.w, _Frame.z);
        }

        float4 Expose(Varyings i) : SV_Target
        {
            UNITY_SETUP_STEREO_EYE_INDEX_POST_VERTEX(i);
            float4 hdr = Source(i.texcoord);
            float ev = _Frame.w + (_Meter.w > 0 ? HistoryValue() : 0);
            return float4(min(hdr.rgb * exp2(ev), 65504.0), hdr.a);
        }
        ENDHLSL
        Pass
        {
            HLSLPROGRAM
            #pragma fragment TrackFocus
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment SplitFields
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment GatherFields
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment ResolveFields
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment Meter
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment Adapt
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment Expose
            ENDHLSL
        }
    }
}
