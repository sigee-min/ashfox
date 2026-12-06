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
    }
    SubShader
    {
        Tags { "Queue"="Background" "RenderType"="Background" "PreviewType"="Skybox" }
        Cull Off ZWrite Off

        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"
            // @ashfox:tuning

            float4 _ZenithColor;
            float4 _HorizonColor;
            float4 _HazeColor;
            float4 _GroundColor;
            float4 _SunDir;
            float4 _SunColor;
            float _CloudCover;
            float _SkyTime;

            struct appdata { float4 vertex : POSITION; };
            struct v2f { float4 pos : SV_POSITION; float3 dir : TEXCOORD0; };

            v2f vert(appdata v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.dir = normalize(v.vertex.xyz);
                return o;
            }

            float hash21(float2 p)
            {
                float3 p3 = frac(float3(p.xyx) * 0.1031);
                p3 += dot(p3, p3.yzx + 33.33);
                return frac((p3.x + p3.y) * p3.z);
            }

            float noise2d(float2 p)
            {
                float2 i = floor(p);
                float2 f = frac(p);
                float2 u = f * f * (3.0 - 2.0 * f);
                return lerp(lerp(hash21(i), hash21(i + float2(1.0, 0.0)), u.x), lerp(hash21(i + float2(0.0, 1.0)), hash21(i + float2(1.0, 1.0)), u.x), u.y);
            }

            float fbm(float2 p)
            {
                float v = 0.0;
                float a = 0.5;
                for (int i = 0; i < 5; i++) { v += a * noise2d(p); p = p * 2.03 + float2(11.7, 7.3); a *= 0.5; }
                return v;
            }

            float hgPhase(float cosTheta, float g)
            {
                float g2 = g * g;
                return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
            }

            float fbm2(float2 p)
            {
                return 0.5 * noise2d(p) + 0.25 * noise2d(p * 2.03 + float2(11.7, 7.3));
            }

            float cumulusCoarseDensity(float2 uv)
            {
                return fbm2(uv) * 0.72 + fbm2(uv * 2.35 + float2(2.7, 4.1)) * 0.28;
            }

            float cumulusDensity(float2 uv)
            {
                float2 warp = float2(fbm(uv * 0.65), fbm(uv * 0.65 + float2(5.2, 1.3))) * 0.32;
                float d = fbm(uv + warp);
                float puff = fbm((uv + warp) * 2.35 + float2(2.7, 4.1));
                return d * 0.72 + puff * 0.28;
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
                    float2 baseUv = dir.xz / (h + 0.14);
                    float2 uv1 = baseUv * ASHFOX_CLOUD_LAYER1_SCALE + float2(_SkyTime * ASHFOX_CLOUD_SPEED_X, _SkyTime * ASHFOX_CLOUD_SPEED_Z);
                    float shape1 = cumulusDensity(uv1);
                    float thr1 = 0.65 - _CloudCover * 0.42;
                    float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
                    float2 sunStep = normalize(sdir.xz + float2(0.0001, 0.0)) * 0.12;
                    float dSun = cumulusCoarseDensity(uv1 + sunStep);
                    float selfShadow = smoothstep(-0.14, 0.14, dSun - shape1);
                    float underShade = smoothstep(0.36, 0.78, shape1);
                    float3 cloudTop = lerp(float3(1.0, 0.99, 0.97), _SunColor.rgb * 1.06, ASHFOX_CLOUD_WARM_TOP_MIX) * (1.0 + pow(sd, 4.0) * 0.35);
                    float3 cloudShade = lerp(float3(0.44, 0.54, 0.70), _ZenithColor.rgb, 0.46) * 0.82;
                    float3 col1 = lerp(cloudTop, cloudShade, saturate(selfShadow * 0.66 + underShade * 0.34) * 0.84);

                    float2 uv2 = baseUv * ASHFOX_CLOUD_LAYER2_SCALE + float2(_SkyTime * ASHFOX_CLOUD_SPEED2_X, _SkyTime * ASHFOX_CLOUD_SPEED2_Z) + float2(17.3, -9.1);
                    float shape2 = fbm(uv2) * 0.65 + fbm(uv2 * 2.6 + float2(5.7, 3.1)) * 0.35;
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
