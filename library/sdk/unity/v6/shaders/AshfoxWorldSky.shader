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

            // @ashfox:generated-start noise
            // Generated from library/sdk/shader-core/noise.core.glsl (hlsl); do not edit.
            // Pure value-noise kernels shared by sky clouds, wetness ripples and terrain detail.
            float ashfoxHash21(float2 p) {
              float3 p3 = frac(p.xyx * 0.1031);
              p3 += dot(p3, p3.yzx + 33.33);
              return frac((p3.x + p3.y) * p3.z);
            }

            float ashfoxValueNoise(float2 p) {
              float2 i = floor(p);
              float2 f = frac(p);
              float2 u = f * f * (3.0 - 2.0 * f);
              float a = ashfoxHash21(i);
              float b = ashfoxHash21(i + float2(1.0, 0.0));
              float c = ashfoxHash21(i + float2(0.0, 1.0));
              float d = ashfoxHash21(i + float2(1.0, 1.0));
              return lerp(lerp(a, b, u.x), lerp(c, d, u.x), u.y);
            }

            float ashfoxFbm2(float2 p, float gain) {
              float2 q = p;
              float sum = 0.0;
              float amp = 0.5;
              for (int i = 0; i < 5; i++) {
                sum += amp * ashfoxValueNoise(q);
                q = q * 2.02 + float2(17.0, 9.2);
                amp *= gain;
              }
              return sum;
            }
            // @ashfox:generated-end noise
            // @ashfox:generated-start sky
            // Generated from library/sdk/shader-core/sky.core.glsl (hlsl); do not edit.
            // Sky Mie phase and day/night cloud radiance shared by every engine sky; requires noise.
            float ashfoxHgPhase(float cosTheta, float g) {
              float g2 = g * g;
              return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
            }

            // Two Cloud LUT taps (R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail) -> cloud rgb + coverage.
            // Clouds darken toward the horizon/zenith night palette as horizon luminance falls.
            float4 ashfoxEvalCloudLayers(float4 lut1, float4 lut2, float cover, float sunDot, float3 sunColor, float3 horizon, float3 zenith, float warmTopMix, float shadeMix) {
              float skyLum = saturate(dot(horizon, float3(0.2126, 0.7152, 0.0722)) * 2.5);
              float cloudDay = smoothstep(0.08, 0.55, skyLum);
              float3 dayTop = lerp(float3(1.0, 0.99, 0.97), sunColor * 1.06, warmTopMix) * (1.0 + pow(sunDot, 4.0) * 0.35);
              float3 cloudTop = lerp(lerp(horizon * 1.45, zenith * 1.85, 0.45), dayTop, cloudDay);
              float3 dayShade = lerp(float3(0.44, 0.54, 0.70), zenith, shadeMix) * 0.82;
              float3 cloudShade = lerp(zenith * 0.95, dayShade, cloudDay);
              float shape1 = lut1.r * 0.72 + lut1.a * 0.28;
              float thr1 = 0.65 - cover * 0.42;
              float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
              float selfShadow = smoothstep(-0.14, 0.14, lut1.g - shape1);
              float underShade = smoothstep(0.36, 0.78, shape1);
              float3 col1 = lerp(cloudTop, cloudShade, clamp(selfShadow * 0.66 + underShade * 0.34, 0.0, 0.84));
              float shape2 = lut2.b * 0.65 + lut2.a * 0.35;
              float thr2 = 0.68 - cover * 0.38;
              float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
              float3 col2 = lerp(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));
              return float4(lerp(col2, col1, smoothstep(0.05, 0.55, c1)), max(c1, c2));
            }
            // @ashfox:generated-end sky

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
                float mie = ashfoxHgPhase(sdRaw, ASHFOX_MIE_ANISOTROPY);
                col += _SunColor.rgb * (mie * ASHFOX_MIE_GLOW_STRENGTH + pow(sd, ASHFOX_SUN_HALO_WIDE_POWER) * ASHFOX_SUN_HALO_WIDE_GAIN + pow(sd, ASHFOX_SUN_HALO_CORE_POWER) * ASHFOX_SUN_HALO_CORE_GAIN);

                if (h > 0.0 && _CloudCover > 0.0)
                {
                    // 2 bilinear cloud LUT fetches: R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail.
                    float2 baseUv = dir.xz / (h + 0.14);
                    float2 uv1 = baseUv * (ASHFOX_CLOUD_LAYER1_SCALE * 0.18) + float2(_SkyTime * ASHFOX_CLOUD_SPEED_X, _SkyTime * ASHFOX_CLOUD_SPEED_Z) * 0.18;
                    float2 uv2 = baseUv * (ASHFOX_CLOUD_LAYER2_SCALE * 0.14) + float2(_SkyTime * ASHFOX_CLOUD_SPEED2_X, _SkyTime * ASHFOX_CLOUD_SPEED2_Z) * 0.14 + float2(0.37, -0.19);
                    float4 lut1 = tex2D(_CloudLut, uv1);
                    float4 lut2 = tex2D(_CloudLut, uv2);
                    float4 cloud = ashfoxEvalCloudLayers(lut1, lut2, _CloudCover, sd, _SunColor.rgb, _HorizonColor.rgb, _ZenithColor.rgb, ASHFOX_CLOUD_WARM_TOP_MIX, ASHFOX_CLOUD_SHADE_MIX);
                    float fade = smoothstep(ASHFOX_CLOUD_HORIZON_FADE_MIN, ASHFOX_CLOUD_HORIZON_FADE_MAX, h);
                    float cloudAlpha = saturate(cloud.a * fade * ASHFOX_CLOUD_DENSITY_OPACITY);
                    col = lerp(col, cloud.rgb, cloudAlpha);
                }

                float disc = smoothstep(ASHFOX_SUN_DISC_INNER_COS, ASHFOX_SUN_DISC_OUTER_COS, sd);
                col += _SunColor.rgb * disc * ASHFOX_SUN_DISC_INTENSITY;
                return fixed4(col, 1.0);
            }
            ENDHLSL
        }
    }
}
