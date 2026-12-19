Shader "Hidden/Ashfox/SunShafts"
{
    Properties
    {
        _MainTex ("Color", 2D) = "white" {}
        _DepthTex ("Depth", 2D) = "white" {}
        _SunDepthAtlas ("Sun Depth Atlas", 2D) = "white" {}
    }
    SubShader
    {
        Cull Off ZWrite Off ZTest Always
        Pass
        {
            Name "HalfResShafts"
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "SunVisibility.hlsl"

            TEXTURE2D(_DepthTex); SAMPLER(sampler_DepthTex);
            TEXTURE2D(_SunDepthAtlas); SAMPLER(sampler_SunDepthAtlas);
            float _SunVisReady;
            float4 _SunVisTier;
            float4 _CascadeOrtho[4];
            float4 _CascadeSplits;
            float4x4 _CascadeMatrices[4];
            float4 _CloudShadow;
            float4 _CloudWind;
            float4 _SunVisDir;
            float3 _SunVisColor;
            float4 _ShaftParams;
            float4x4 _InvProjection;
            float4x4 _CameraWorld;

            struct Attributes { uint vertexID : SV_VertexID; };
            struct Varyings { float4 positionHCS : SV_POSITION; float2 uv : TEXCOORD0; };

            Varyings vert(Attributes input)
            {
                Varyings o;
                o.uv = float2((input.vertexID << 1) & 2, input.vertexID & 2);
                o.positionHCS = float4(o.uv * 2.0 - 1.0, 0.0, 1.0);
                return o;
            }

            float3 ReconstructWorld(float2 uv, float depthSample)
            {
                float4 ndc = float4(uv * 2.0 - 1.0, depthSample * 2.0 - 1.0, 1.0);
                float4 vp = mul(_InvProjection, ndc);
                vp /= max(abs(vp.w), 0.00001);
                return mul(_CameraWorld, vp).xyz;
            }

            float SampleCascadeVis(float3 wp, float viewDistM, int count)
            {
                if (_SunVisReady < 0.5 || count <= 0) return 1.0;
                int idx = count - 1;
                if (count > 1 && viewDistM <= _CascadeSplits.x) idx = 0;
                else if (count > 2 && viewDistM <= _CascadeSplits.y) idx = 1;
                else if (count > 3 && viewDistM <= _CascadeSplits.z) idx = 2;
                float4 sc = mul(_CascadeMatrices[idx], float4(wp, 1.0));
                float3 p = sc.xyz / max(sc.w, 0.00001);
                if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z < 0.0 || p.z > 1.0) return 1.0;
                float2 atlasUv = float2((p.x + (float)idx) / (float)max(count, 1), p.y);
                float blocker01 = SAMPLE_TEXTURE2D(_SunDepthAtlas, sampler_SunDepthAtlas, atlasUv).r;
                float span = max(_CascadeOrtho[idx].w - _CascadeOrtho[idx].z, 1.0);
                float bias = max(0.0004, (_CascadeOrtho[idx].x / 1024.0) / span);
                return p.z - bias <= blocker01 ? 1.0 : 0.0;
            }

            float Ign(float2 p) { return frac(52.9829189 * frac(dot(p, float2(0.06711056, 0.00583715)))); }

            float4 frag(Varyings input) : SV_Target
            {
                float daylight = _SunVisDir.w;
                int steps = (int)(_SunVisTier.z + 0.5);
                int count = (int)(_SunVisTier.w + 0.5);
                float ext = _ShaftParams.x;
                if (daylight <= 0.001 || steps <= 0 || ext <= 0.00001) return float4(0.0, 0.0, 0.0, 0.0);
                float rawDepth = SAMPLE_TEXTURE2D(_DepthTex, sampler_DepthTex, input.uv).r;
                float3 camPos = mul(_CameraWorld, float4(0.0, 0.0, 0.0, 1.0)).xyz;
                float3 ray = ReconstructWorld(input.uv, rawDepth) - camPos;
                float rayLen = max(length(ray), 0.0001);
                float3 rayDir = ray / rayLen;
                float marchDist = min(rayLen, _ShaftParams.z);
                float3 sunDir = normalize(_SunVisDir.xyz);
                float phase = ashfoxSunVisHgPhase(dot(rayDir, sunDir), _ShaftParams.y);
                float stepLen = marchDist / (float)steps;
                float jitter = Ign(input.positionHCS.xy);
                int layers = (int)(_CloudWind.w + 0.5);
                float viewTrans = 1.0;
                float scatter = 0.0;
                [loop]
                for (int i = 0; i < 16; i++)
                {
                    if (i >= steps) break;
                    float t = ((float)i + jitter) * stepLen;
                    float3 wp = camPos + rayDir * t;
                    float vis = SampleCascadeVis(wp, t, count);
                    float ct = ashfoxSunVisCloudTransmittance(wp, sunDir, _CloudShadow.x, _CloudShadow.y, _CloudShadow.z, _CloudWind.z, _CloudShadow.w, _CloudWind.xy, layers);
                    float2 stepRes = ashfoxSunVisShaftStep(vis, ct, phase, ext, stepLen, viewTrans);
                    scatter += stepRes.x;
                    viewTrans = stepRes.y;
                }
                return float4(_SunVisColor * scatter * daylight, saturate(1.0 - viewTrans));
            }
            ENDHLSL
        }
        Pass
        {
            Name "BilateralUpsample"
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "SunVisibility.hlsl"

            TEXTURE2D(_MainTex); SAMPLER(sampler_MainTex);
            TEXTURE2D(_DepthTex); SAMPLER(sampler_DepthTex);
            TEXTURE2D(_ShaftTex); SAMPLER(sampler_ShaftTex);
            float2 _HalfTexel;
            float2 _CameraNearFar;
            float _DepthRejectSigmaM;
            float _ShaftIntensity;

            struct Attributes { uint vertexID : SV_VertexID; };
            struct Varyings { float4 positionHCS : SV_POSITION; float2 uv : TEXCOORD0; };

            Varyings vert(Attributes input)
            {
                Varyings o;
                o.uv = float2((input.vertexID << 1) & 2, input.vertexID & 2);
                o.positionHCS = float4(o.uv * 2.0 - 1.0, 0.0, 1.0);
                return o;
            }

            float LinearViewDepth(float depthSample)
            {
                float ndcZ = depthSample * 2.0 - 1.0;
                float n = _CameraNearFar.x;
                float f = _CameraNearFar.y;
                return (2.0 * n * f) / max(f + n - ndcZ * (f - n), 0.0001);
            }

            float4 frag(Varyings input) : SV_Target
            {
                float4 baseCol = SAMPLE_TEXTURE2D(_MainTex, sampler_MainTex, input.uv);
                float centerDepthM = LinearViewDepth(SAMPLE_TEXTURE2D(_DepthTex, sampler_DepthTex, input.uv).r);
                float2 baseUv = floor(input.uv / _HalfTexel) * _HalfTexel + _HalfTexel * 0.5;
                float3 acc = float3(0.0, 0.0, 0.0);
                float wSum = 0.0;
                [unroll]
                for (int y = 0; y <= 1; y++)
                {
                    [unroll]
                    for (int x = 0; x <= 1; x++)
                    {
                        float2 sUv = clamp(baseUv + float2((float)x - 0.5, (float)y - 0.5) * _HalfTexel, float2(0.0, 0.0), float2(1.0, 1.0));
                        float sDepthM = LinearViewDepth(SAMPLE_TEXTURE2D(_DepthTex, sampler_DepthTex, sUv).r);
                        float w = ashfoxSunVisBilateralWeight(centerDepthM, sDepthM, _DepthRejectSigmaM);
                        acc += SAMPLE_TEXTURE2D(_ShaftTex, sampler_ShaftTex, sUv).rgb * w;
                        wSum += w;
                    }
                }
                float3 shaft = wSum > 0.0001 ? acc / wSum : SAMPLE_TEXTURE2D(_ShaftTex, sampler_ShaftTex, input.uv).rgb;
                return float4(baseCol.rgb + shaft * _ShaftIntensity, baseCol.a);
            }
            ENDHLSL
        }
    }
}
