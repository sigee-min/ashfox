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
            // Generated from packages/library/sdk/shader-core/noise.core.glsl (hlsl); do not edit.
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
            // Generated from packages/library/sdk/shader-core/sky.core.glsl (hlsl); do not edit.
            // Physical single-scattering Rayleigh/Mie + ozone sky and tiered 1..3 layer procedural clouds; requires noise.
            float ashfoxRayleighPhase(float cosTheta) {
              return 0.0596831 * (1.0 + cosTheta * cosTheta);
            }

            float ashfoxHgPhase(float cosTheta, float g) {
              float g2 = g * g;
              return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
            }

            // Analytic distance from radius r along direction cosine mu to concentric sphere of radius targetR.
            float ashfoxAtmoRayDist(float r, float mu, float targetR) {
              float disc = r * r * (mu * mu - 1.0) + targetR * targetR;
              return max(-r * mu + sqrt(max(disc, 0.0)), 0.0);
            }

            // Analytic 3-sample quadratic-spaced optical depth along the sun ray (R, M, ozone) — no LUT texture.
            float3 ashfoxSunOpticalDepth(float r, float muSun) {
              float tSun = ashfoxAtmoRayDist(r, muSun, 6420.0);
              float3 od = ((float3)(0.0));
              for (int j = 0; j < 3; j++) {
                float u = (float(j) + 0.5) / 3.0;
                float t = tSun * u * u;
                float ds = tSun * (2.0 * u / 3.0);
                float rSample = sqrt(max(r * r + 2.0 * r * t * muSun + t * t, 6360.0 * 6360.0));
                float alt = max(rSample - 6360.0, 0.0);
                float dR = exp(-alt / 8.0);
                float dM = exp(-alt / 1.2);
                float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0);
                od += float3(dR, dM, dO) * ds;
              }
              return od;
            }

            // Physical single-scattering Rayleigh + Mie + ozone sky (8 view x 3 light samples, <= 16 x 4).
            // Always finite for sun elevations from -10 deg to 90 deg and monotonic in sun elevation.
            float3 ashfoxEvalPhysicalSky(
              float3 dir,
              float3 sunDir,
              float3 sunColor,
              float3 zenithTint,
              float3 horizonTint,
              float mieHalo,
              float alpenglow
            ) {
              float mu = clamp(dir.y, 0.001, 1.0);
              float3 nightBase = lerp(float3(0.052, 0.068, 0.110), float3(0.024, 0.036, 0.068), 1.0 - exp(-mu * 3.5));
              float3 nightGrad = lerp(horizonTint, zenithTint, 1.0 - exp(-mu * 4.0));
              float3 nightFloor = nightBase + nightGrad * 0.18;
              float sunLift = smoothstep(-0.18, 0.06, sunDir.y);
              if (sunLift <= 0.0) {
                return max(nightFloor, ((float3)(0.0)));
              }
              float r0 = 6360.2;
              float tMax = ashfoxAtmoRayDist(r0, mu, 6420.0);
              float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
              float phaseR = ashfoxRayleighPhase(cosTheta);
              float phaseM = ashfoxHgPhase(cosTheta, 0.76);

              float3 betaR = float3(0.005802, 0.013558, 0.0331);
              float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
              float betaMScat = 0.003996 * mieScale;
              float betaMExt = 0.00440 * mieScale;
              float3 betaO = float3(0.000650, 0.001881, 0.000085);

              float3 sumR = ((float3)(0.0));
              float3 sumM = ((float3)(0.0));
              float3 odView = ((float3)(0.0));

              for (int i = 0; i < 8; i++) {
                float s0 = float(i) / 8.0;
                float s1 = float(i + 1) / 8.0;
                float t0 = tMax * s0 * s0;
                float t1 = tMax * s1 * s1;
                float tMid = 0.5 * (t0 + t1);
                float ds = t1 - t0;

                float r = sqrt(max(r0 * r0 + 2.0 * r0 * tMid * mu + tMid * tMid, 6360.0 * 6360.0));
                float alt = max(r - 6360.0, 0.0);
                float dR = exp(-alt / 8.0) * ds;
                float dM = exp(-alt / 1.2) * ds;
                float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0) * ds;
                odView += float3(dR, dM, dO);

                float muSun = clamp(sunDir.y, -1.0, 1.0);
                float muHoriz = -sqrt(max(1.0 - (6360.0 / r) * (6360.0 / r), 0.0));
                float sunVis = smoothstep(muHoriz - 0.06, muHoriz + 0.03, muSun);
                float3 odSun = ashfoxSunOpticalDepth(r, max(muSun, -0.25));
                float3 odTotal = odView + odSun;
                float3 tau = betaR * odTotal.x + ((float3)(betaMExt * odTotal.y)) + betaO * odTotal.z;
                float3 trans = exp(-min(tau, ((float3)(40.0)))) * sunVis;
                sumR += trans * dR;
                sumM += trans * dM;
              }

              float3 scatter = (sumR * betaR * phaseR + sumM * (betaMScat * phaseM)) * 18.0 * sunColor * sunLift;
              float lowHorizon = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
              scatter += sunColor * float3(0.24, 0.11, 0.03) * lowHorizon * (0.4 + 0.6 * max(cosTheta, 0.0));

              return max(scatter + nightFloor, ((float3)(0.0)));
            }

            // Fast 3-octave value noise for procedural tiered cloud layers.
            float ashfoxCloudFbm3(float2 p) {
              float s = 0.55 * ashfoxValueNoise(p);
              float2 q = p * 2.04 + float2(13.7, 7.3);
              s += 0.30 * ashfoxValueNoise(q);
              q = q * 2.03 + float2(5.1, 19.4);
              s += 0.15 * ashfoxValueNoise(q);
              return s;
            }

            // Evaluates 1..3 procedural cloud layers at distinct altitudes and drift speeds.
            float4 ashfoxEvalCloudLayers(
              int layerCount,
              float3 dir,
              float3 sunDir,
              float3 sunColor,
              float3 skyHorizon,
              float3 skyZenith,
              float coverage,
              float altitude,
              float time
            ) {
              if (dir.y <= 0.01 || coverage <= 0.001 || layerCount <= 0) {
                return float4(0.0, 0.0, 0.0, 0.0);
              }
              float altScale = clamp(altitude, 60.0, 1200.0) / 220.0;
              float skyLum = saturate(dot(skyHorizon, float3(0.2126, 0.7152, 0.0722)) * 2.5);
              float cloudDay = smoothstep(0.04, 0.42, skyLum);
              float sdRaw = clamp(dot(dir, sunDir), -1.0, 1.0);
              float sd = max(sdRaw, 0.0);
              float forward = pow(sd, 4.0) * 0.32 + ashfoxHgPhase(sdRaw, 0.62) * 0.10;
              float3 dayTop = lerp(float3(1.0, 0.99, 0.97), sunColor * 1.06, 0.26) * (1.0 + forward);
              float3 cloudTop = lerp(lerp(skyHorizon * 1.35, skyZenith * 1.65, 0.45), dayTop, cloudDay);
              float3 dayShade = lerp(float3(0.42, 0.52, 0.68), skyZenith, 0.46) * 0.82;
              float3 cloudShade = lerp(skyZenith * 0.92, dayShade, cloudDay);

              float3 accCol = ((float3)(0.0));
              float accAlpha = 0.0;

              if (layerCount >= 3) {
                float2 uv2 = (dir.xz / (dir.y + 0.10)) * float2(1.45, 0.55) / (altScale * 2.8) + float2(time * 0.024, time * 0.007) + float2(-5.3, 4.1);
                float n2 = ashfoxCloudFbm3(uv2);
                float thr2 = 0.72 - coverage * 0.30;
                float a2 = smoothstep(thr2, thr2 + 0.18, n2) * 0.38;
                float3 c2 = lerp(cloudTop * 1.02, skyHorizon * 1.05, 0.25);
                accCol = c2 * a2;
                accAlpha = a2;
              }

              if (layerCount >= 2) {
                float2 uv1 = (dir.xz / (dir.y + 0.13)) * (0.72 / (altScale * 1.65)) + float2(time * 0.015, time * 0.0055) + float2(3.7, -2.1);
                float n1 = ashfoxCloudFbm3(uv1);
                float thr1 = 0.69 - coverage * 0.36;
                float a1 = smoothstep(thr1, thr1 + 0.16, n1) * 0.62;
                float3 c1 = lerp(cloudTop * 0.98, cloudShade * 1.06, smoothstep(0.42, 0.78, n1));
                accCol = lerp(accCol, c1, a1);
                accAlpha = a1 + accAlpha * (1.0 - a1);
              }

              float2 uv0 = (dir.xz / (dir.y + 0.16)) * (0.42 / altScale) + float2(time * 0.009, time * 0.0035);
              float n0 = ashfoxCloudFbm3(uv0);
              float n0Sun = ashfoxCloudFbm3(uv0 + sunDir.xz * 0.06);
              float thr0 = 0.66 - coverage * 0.42;
              float a0 = smoothstep(thr0, thr0 + 0.14, n0);
              float selfShadow = smoothstep(-0.12, 0.14, n0Sun - n0);
              float underShade = smoothstep(0.38, 0.78, n0);
              float3 c0 = lerp(cloudTop, cloudShade, clamp(selfShadow * 0.62 + underShade * 0.38, 0.0, 0.84));
              accCol = lerp(accCol, c0, a0);
              accAlpha = a0 + accAlpha * (1.0 - a0);

              float fade = smoothstep(0.015, 0.12, dir.y) * 0.95;
              // Premultiplied RGBA: also safe to interpolate across sky mesh vertices.
              return float4(accCol * fade, accAlpha * fade);
            }

            // Physical solar disc blended smoothly above the horizon.
            float3 ashfoxEvalSunDisc(float3 dir, float3 sunDir, float3 sunColor) {
              float sd = max(dot(dir, sunDir), 0.0);
              float disc = smoothstep(0.99955, 0.99978, sd) * smoothstep(-0.02, 0.04, sunDir.y);
              return sunColor * disc * 5.5;
            }
            // @ashfox:generated-end sky

            fixed4 frag(v2f i) : SV_Target
            {
                float3 dir = normalize(i.dir);
                float h = dir.y;
                float3 sdir = normalize(_SunDir.xyz);

                float3 col = ashfoxEvalPhysicalSky(dir, sdir, _SunColor.rgb, _ZenithColor.rgb, _HorizonColor.rgb, 0.34, 0.25);
                col = lerp(col, lerp(_HazeColor.rgb, _GroundColor.rgb, 0.45), smoothstep(0.0, -0.18, h));

                if (h > 0.01 && _CloudCover > 0.001)
                {
                    float4 cloud = ashfoxEvalCloudLayers(2, dir, sdir, _SunColor.rgb, _HorizonColor.rgb, _ZenithColor.rgb, _CloudCover, 220.0, _SkyTime);
                    col = col * (1.0 - cloud.a) + cloud.rgb;
                }

                col += ashfoxEvalSunDisc(dir, sdir, _SunColor.rgb);
                return fixed4(col, 1.0);
            }
            ENDHLSL
        }
    }
}
