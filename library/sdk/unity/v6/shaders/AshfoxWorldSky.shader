Shader "Ashfox/WorldSky"
{
    Properties
    {
        _ZenithColor ("Zenith Color", Color) = (0.28, 0.50, 0.79, 1)
        _HorizonColor ("Horizon Color", Color) = (0.81, 0.89, 0.97, 1)
        _HazeColor ("Haze Color", Color) = (0.81, 0.89, 0.97, 1)
        _GroundColor ("Ground Color", Color) = (0.28, 0.34, 0.42, 1)
        _SunDir ("Sun Direction", Vector) = (0.45, 0.78, -0.42, 0)
        _SunColor ("Sun Color", Color) = (1, 0.96, 0.88, 1)
        _CloudCover ("Cloud Coverage", Range(0, 1)) = 0.5
        _SkyTime ("Sky Time", Float) = 0
        _CloudLut ("Cloud LUT", 2D) = "black" {}
    }
    SubShader
    {
        Tags { "Queue"="Geometry+400" "RenderType"="Background" "PreviewType"="Skybox" }
        Cull Off ZWrite Off ZTest LEqual

        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #pragma multi_compile_instancing
            #include "UnityCG.cginc"
            // @ashfox:tuning

            sampler2D _CloudLut;

            CBUFFER_START(UnityPerMaterial)
                float4 _ZenithColor;
                float4 _HorizonColor;
                float4 _HazeColor;
                float4 _GroundColor;
                float4 _SunDir;
                float4 _SunColor;
                float _CloudCover;
                float _SkyTime;
                float4 _CloudLut_ST;
            CBUFFER_END

            struct appdata
            {
                float4 vertex : POSITION;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };
            struct v2f
            {
                float4 pos : SV_POSITION;
                float3 dir : TEXCOORD0;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.pos = o.pos.xyww;
                #if defined(UNITY_REVERSED_Z)
                    o.pos.z = 0.0;
                #endif
                o.dir = normalize(v.vertex.xyz);
                return o;
            }

            float hgPhase(float cosTheta, float g)
            {
                float g2 = g * g;
                return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float3 dir = normalize(i.dir);
                float h = dir.y;
                float up = saturate(h);

                float3 col = lerp(_HorizonColor.rgb, _ZenithColor.rgb, 1.0 - exp(-up * ASHFOX_RAYLEIGH_ZENITH_POWER));
                col = lerp(col, _HazeColor.rgb, exp(-up * ASHFOX_HORIZON_HAZE_FALLOFF) * ASHFOX_HORIZON_HAZE_STRENGTH);
                col = lerp(col, lerp(_HazeColor.rgb, _GroundColor.rgb, 0.45), smoothstep(0.0, -0.18, h));

                float3 sdir = normalize(_SunDir.xyz);
                float sdRaw = clamp(dot(dir, sdir), -1.0, 1.0);
                float sd = max(sdRaw, 0.0);
                float mie = hgPhase(sdRaw, ASHFOX_MIE_ANISOTROPY);
                col += _SunColor.rgb * (mie * ASHFOX_MIE_GLOW_STRENGTH + pow(sd, ASHFOX_SUN_HALO_WIDE_POWER) * ASHFOX_SUN_HALO_WIDE_GAIN + pow(sd, ASHFOX_SUN_HALO_CORE_POWER) * ASHFOX_SUN_HALO_CORE_GAIN);

                if (h > 0.0 && _CloudCover > 0.0)
                {
                    // 2 bilinear cloud LUT fetches: R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail.
                    float2 baseUv = dir.xz / (h + 0.14);
                    float2 uv1 = baseUv * (ASHFOX_CLOUD_LAYER1_SCALE * 0.18) + float2(_SkyTime * ASHFOX_CLOUD_SPEED_X, _SkyTime * ASHFOX_CLOUD_SPEED_Z) * 0.18;
                    float2 uv2 = baseUv * (ASHFOX_CLOUD_LAYER2_SCALE * 0.14) + float2(_SkyTime * ASHFOX_CLOUD_SPEED2_X, _SkyTime * ASHFOX_CLOUD_SPEED2_Z) * 0.14 + float2(0.37, -0.19);
                    float4 lut1 = tex2D(_CloudLut, uv1);
                    float4 lut2 = tex2D(_CloudLut, uv2);
                    float shape1 = lut1.r * 0.72 + lut1.a * 0.28;
                    float thr1 = 0.65 - _CloudCover * 0.42;
                    float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
                    float selfShadow = smoothstep(-0.14, 0.14, lut1.g - shape1);
                    float underShade = smoothstep(0.36, 0.78, shape1);
                    float3 cloudTop = lerp(float3(1.0, 0.99, 0.97), _SunColor.rgb * 1.06, ASHFOX_CLOUD_WARM_TOP_MIX) * (1.0 + pow(sd, 4.0) * 0.35);
                    float3 cloudShade = lerp(float3(0.44, 0.54, 0.70), _ZenithColor.rgb, 0.46) * 0.82;
                    float3 col1 = lerp(cloudTop, cloudShade, saturate(selfShadow * 0.66 + underShade * 0.34) * 0.84);

                    float shape2 = lut2.b * 0.65 + lut2.a * 0.35;
                    float thr2 = 0.68 - _CloudCover * 0.38;
                    float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
                    float3 col2 = lerp(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));

                    float fade = smoothstep(ASHFOX_CLOUD_HORIZON_FADE_MIN, ASHFOX_CLOUD_HORIZON_FADE_MAX, h);
                    float cloudAlpha = saturate(max(c1, c2) * fade * ASHFOX_CLOUD_DENSITY_OPACITY);
                    float3 cloudCol = lerp(col2, col1, smoothstep(0.05, 0.55, c1));
                    col = lerp(col, cloudCol, cloudAlpha);
                }

                float disc = smoothstep(ASHFOX_SUN_DISC_INNER_COS, ASHFOX_SUN_DISC_OUTER_COS, sd);
                col += _SunColor.rgb * disc * ASHFOX_SUN_DISC_INTENSITY;
                return fixed4(col, 1.0);
            }
            ENDHLSL
        }
    }
}
