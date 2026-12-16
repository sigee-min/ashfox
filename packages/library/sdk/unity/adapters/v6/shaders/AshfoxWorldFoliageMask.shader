Shader "Ashfox/WorldFoliageMask"
{
    Properties
    {
        _MainTex ("Albedo (RGB) Alpha (A)", 2D) = "white" {}
        _Color ("Tint", Color) = (1,1,1,1)
        _Cutoff ("Alpha Cutoff", Range(0, 1)) = 0.5
        _FloraAmp ("Flora Amp", Float) = 0.09
        _FloraFreq ("Flora Freq", Float) = 1.45
        _AshfoxHasSkyExposure ("Has Sky Exposure", Float) = 0
    }
    SubShader
    {
        Tags { "Queue"="AlphaTest" "RenderType"="TransparentCutout" }
        Cull Off
        AlphaToMask On
        HLSLINCLUDE
            // @ashfox:ssr-receiver
            #include "UnityCG.cginc"
            #include "AutoLight.cginc"
            // @ashfox:tuning

            sampler2D _MainTex;
        // @ashfox:foliage

            CBUFFER_START(UnityPerMaterial)
                float4 _MainTex_ST;
                fixed4 _Color;
                float _Cutoff;
                float _FloraAmp;
                float _FloraFreq;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            float _AshfoxFloraTime;
            float4 _AshfoxSunDir;
            float4 _AshfoxSunColor;
            float4 _AshfoxZenithColor;
            float4 _AshfoxHorizonColor;
            float4 _AshfoxFogColor;
            float _AshfoxFogDensity;
            float _AshfoxFogHeightFalloff;
            float _AshfoxFogRefY;
            float4 _AshfoxValleyMist;
            float _AshfoxAerialMid;
            float _AshfoxAerialFar;
            float _AshfoxCameraSubterranean;
            float _AshfoxSubOpeningCount;
            float4 _AshfoxSubOpenings[32];
            float _AshfoxSubZoneCount;
            float4 _AshfoxSubZonesXZ[16];
            float4 _AshfoxSubZonesY[16];
            float uAshfoxRainIntensity;
            float uAshfoxSurfaceWetness;
            float uAshfoxPuddleCoverage;
            float uAshfoxRippleTime;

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
            // @ashfox:generated-start wetness
            // Generated from packages/library/sdk/shader-core/wetness.core.glsl (hlsl); do not edit.
            // Global rain wetness PBR; requires noise.
            // Rain is gated strictly by _SKY_EXPOSURE; the cave-only _SKY_ACCESS never gates rain.
            float ashfoxWetSkyMask(float skyExposure, float surfaceWetness, float dryCutoff) {
              if (surfaceWetness <= 0.0 || skyExposure <= dryCutoff) {
                return 0.0;
              }
              return saturate(surfaceWetness) * smoothstep(dryCutoff, 1.0, skyExposure);
            }

            float ashfoxWetPuddleMask(float wetMask, float puddleCoverage, float cavity, float upFacing) {
              if (wetMask <= 0.0 || puddleCoverage <= 0.0) {
                return 0.0;
              }
              float level = smoothstep(0.85, 0.97, upFacing);
              float threshold = 1.0 - puddleCoverage;
              return wetMask * level * smoothstep(threshold - 0.08, threshold + 0.08, cavity);
            }

            float3 ashfoxWetRippleNormal(float2 worldXZ, float time, float rainIntensity, float2 frequencySpeed) {
              float rain = saturate(rainIntensity);
              if (rain <= 0.0) {
                return float3(0.0, 1.0, 0.0);
              }
              float freq = max(frequencySpeed.x, 0.1) * 1.15;
              float phase = time * frequencySpeed.y * 6.2831853;
              float w1 = ashfoxValueNoise(worldXZ * 1.65 + float2(time * 0.31, -time * 0.23));
              float w2 = ashfoxValueNoise(worldXZ * 2.25 + float2(-time * 0.27, time * 0.37));
              float p1 = dot(worldXZ, float2(0.8660, 0.5000)) * freq - phase + w1 * 6.2831853;
              float p2 = dot(worldXZ, float2(-0.5000, 0.8660)) * (freq * 1.17) - phase * 1.23 + w2 * 6.2831853;
              float p3 = dot(worldXZ, float2(0.2588, -0.9659)) * (freq * 1.37) + phase * 0.89 + (w1 - w2) * 4.712389;
              float2 grad = float2(0.8660, 0.5000) * cos(p1) + float2(-0.5000, 0.8660) * cos(p2) * 0.85 + float2(0.2588, -0.9659) * cos(p3) * 0.7;
              float amp = rain * 0.18;
              return normalize(float3(grad.x * amp, 1.0, grad.y * amp));
            }

            float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
              float vertical = 1.0 - saturate(abs(upFacing));
              return wetMask * vertical * viewFresnel * gain;
            }

            float ashfoxWetShoreMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float skyExposure, float dryCutoff) {
              if (shoreProximity <= 0.001 || skyExposure <= dryCutoff) {
                return 0.0;
              }
              float shoreH = worldY - localWaterY;
              if (shoreH < -0.05 || shoreH > 0.35) {
                return 0.0;
              }
              float heightFade = 1.0 - smoothstep(0.0, 0.35, max(shoreH, 0.0));
              float expFade = smoothstep(dryCutoff, 1.0, skyExposure);
              return saturate(shoreProximity) * heightFade * 0.85 * smoothstep(0.05, 0.45, upFacing) * expFade;
            }

            void ashfoxApplyWetnessPbr(inout float3 albedo, inout float roughness, inout float3 normal, float wetMask, float puddleMask, float porosity, float4 darkenDropMinFlatten) {
              if (wetMask <= 0.0 && puddleMask <= 0.0) {
                return;
              }
              albedo *= 1.0 - darkenDropMinFlatten.x * saturate(porosity) * wetMask;
              float wetRough = max(roughness * (1.0 - darkenDropMinFlatten.y * wetMask), darkenDropMinFlatten.z);
              roughness = lerp(min(roughness, wetRough), darkenDropMinFlatten.z, puddleMask);
              normal = normalize(lerp(normal, float3(0.0, 1.0, 0.0), ((float3)(saturate(darkenDropMinFlatten.w * puddleMask)))));
            }
            // @ashfox:generated-end wetness
            // @ashfox:generated-start aerial
            // Generated from packages/library/sdk/shader-core/aerial.core.glsl (hlsl); do not edit.
            // Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
            float ashfoxAerialMiePhase(float sunDot) {
              float m2 = sunDot * sunDot;
              float m4 = m2 * m2;
              float m8 = m4 * m4;
              return m4 * 0.42 + m8 * m8 * m8 * 0.38;
            }

            float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
              return saturate(max(1.0 - skyAccess, cameraSubterranean * 0.85));
            }

            float3 ashfoxAerialSubShadow(float3 scatter, float subMix) {
              return lerp(scatter, float3(0.0024, 0.0034, 0.0056), subMix);
            }

            // Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
            float ashfoxHeightFogOpticalDepth(
              float dist,
              float camY,
              float worldY,
              float refY,
              float density,
              float heightFalloff
            ) {
              float d = max(dist, 0.0);
              float rho = max(density, 0.0);
              if (d <= 0.0 || rho <= 0.0) {
                return 0.0;
              }
              // Density is capped at rho below refY. Sort endpoints so the integral
              // is orientation independent, then integrate the two actual segment lengths.
              float lo = min(camY, worldY) - refY;
              float hi = max(camY, worldY) - refY;
              if (hi <= 0.0) {
                return rho * d;
              }
              float k = max(heightFalloff, 0.0);
              float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
              float h0 = max(lo, 0.0);
              float x = k * (hi - h0);
              float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
              return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
            }

            // Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
            float4 ashfoxEvalAerialFog(
              float dist,
              float camY,
              float worldY,
              float refY,
              float density,
              float heightFalloff,
              float mistAltitude,
              float mistDensity,
              float3 skyScatter,
              float skyAccess,
              float cameraSubterranean
            ) {
              float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
              od += ashfoxHeightFogOpticalDepth(
                dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04)
              );
              float fogAlpha = saturate(1.0 - exp(-od));
              float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
              float3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
              return float4(inscatter, min(fogAlpha, 0.96));
            }

            // Shared native aerial perspective, height fog, and valley mist (Godot 4, Unity 6).
            float4 ashfoxEvalNativeAerial(
              float3 camPos, float3 worldPos, float midM, float farM, float refY, float density, float heightFalloff,
              float2 valleyMist, float3 zenith, float3 horizon, float3 fogColor, float3 sunDir, float3 sunColor,
              float skyAccess, float cameraSubterranean
            ) {
              float3 ray = worldPos - camPos;
              float dist = length(ray);
              float farMix = smoothstep(midM, farM, dist);
              float sunLen = length(sunDir);
              float sunDot = max(dot(ray / max(dist, 0.0001), sunLen > 0.0001 ? sunDir / sunLen : float3(0.0, 1.0, 0.0)), 0.0);
              float3 midSteel = lerp(zenith * 1.12, lerp(float3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
              float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
              float3 scatter = lerp(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
              return ashfoxEvalAerialFog(
                dist, camPos.y, worldPos.y, refY, density, heightFalloff,
                valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean
              );
            }
            // @ashfox:generated-end aerial
            // @ashfox:generated-start flora
            // Generated from packages/library/sdk/shader-core/flora.core.glsl (hlsl); do not edit.
            // Pure foliage distance-collapse and cantilever wind-sway kernels.
            float ashfoxFloraFade(float camDist) {
              return 1.0 - smoothstep(95.0, 130.0, camDist);
            }

            float3 ashfoxFloraWindDisp(float2 uv1, float2 originXZ, float time, float amp, float freq, float fade) {
              float tSway = uv1.y;
              if (tSway <= 0.0) {
                return float3(0.0, 0.0, 0.0);
              }
              float hPacked = floor(uv1.x);
              float phase01 = uv1.x - hPacked;
              float bladeH = max(0.15, hPacked * 0.015625);
              float instPhase = frac(originXZ.x * 0.11 + originXZ.y * 0.08);
              float rootPhase = frac(phase01 + instPhase) * 6.2831853;
              float tWind = time * freq;
              float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
              float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
              float f = saturate(fade);
              float yArm = bladeH * tSway;
              float yEff = yArm * f;
              float bendW = tSway * tSway * f;
              float2 rawDisp = (float2(0.82, 0.57) * gust + float2(-0.57, 0.82) * flutter) * (amp * bladeH * bendW);
              float maxHoriz = 0.34 * yEff;
              float rawLen = length(rawDisp);
              float2 dispXZ = rawDisp * (maxHoriz / max(0.000001, maxHoriz + rawLen));
              float dyWorld = -yArm + sqrt(max(0.0, yEff * yEff - dot(dispXZ, dispXZ)));
              return float3(dispXZ.x, dyWorld, dispXZ.y);
            }

            float3 ashfoxFloraLocalDisp(float3 worldDisp, float3 c0, float3 c1, float3 c2) {
              return float3(
                dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
                dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
                dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
              );
            }
            // @ashfox:generated-end flora

            float ashfoxFloraSkyAccess(float3 wp)
            {
                if (_AshfoxSubOpeningCount < 0.5 || _AshfoxSubZoneCount < 0.5) return 1.0;
                bool inside = false;
                for (int zi = 0; zi < 16; zi++)
                {
                    if ((float)zi >= _AshfoxSubZoneCount) break;
                    float4 xz = _AshfoxSubZonesXZ[zi];
                    float4 yy = _AshfoxSubZonesY[zi];
                    if (wp.x >= xz.x && wp.x <= xz.z && wp.z >= xz.y && wp.z <= xz.w && wp.y >= yy.x && wp.y <= yy.y) { inside = true; break; }
                }
                if (!inside) return 1.0;
                float minD = 1e6;
                for (int oi = 0; oi < 32; oi++)
                {
                    if ((float)oi >= _AshfoxSubOpeningCount) break;
                    float4 op = _AshfoxSubOpenings[oi];
                    minD = min(minD, max(length(wp - op.xyz) - op.w, 0.0));
                }
                return clamp(exp(-minD / 11.0), 0.03, 1.0);
            }

            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float2 uv2 : TEXCOORD2;
                fixed4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float2 uv : TEXCOORD0;
                fixed4 color : COLOR;
                SHADOW_COORDS(1)
                float3 worldNorm : TEXCOORD2;
                float3 vViewDir : TEXCOORD3;
                float vFloraFade : TEXCOORD4;
                float4 vAshfoxAerial : TEXCOORD5;
                float vSkyExposure : TEXCOORD6;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                float3 baseWorld = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                float floraCollapse = ashfoxFloraFade(length(_WorldSpaceCameraPos - baseWorld));
                o.vFloraFade = floraCollapse;
                if (v.uv1.y > 0.0)
                {
                    float4x4 floraM = UNITY_MATRIX_M;
                    float3 dispGltf = ashfoxFloraWindDisp(v.uv1, float2(-floraM._m03, floraM._m23), _AshfoxFloraTime, _FloraAmp, _FloraFreq, floraCollapse);
                    float3 worldDisp = float3(-dispGltf.x, dispGltf.y, dispGltf.z);
                    v.vertex.xyz += ashfoxFloraLocalDisp(worldDisp, float3(floraM._m00, floraM._m10, floraM._m20), float3(floraM._m01, floraM._m11, floraM._m21), float3(floraM._m02, floraM._m12, floraM._m22));
                }
                o.pos = UnityObjectToClipPos(float4(v.vertex.xyz, 1.0));
                o.uv = TRANSFORM_TEX(v.uv, _MainTex);
                o.color = v.color * _Color;
                TRANSFER_SHADOW(o);
                float3 worldPos = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                o.worldNorm = normalize(mul((float3x3)unity_ObjectToWorld, v.normal));
                float3 camVec = _WorldSpaceCameraPos - worldPos;
                o.vViewDir = camVec / max(length(camVec), 0.0001);
                float midM = _AshfoxAerialMid > 0.5 ? _AshfoxAerialMid : ASHFOX_AERIAL_MID_M;
                float farM = _AshfoxAerialFar > 0.5 ? _AshfoxAerialFar : ASHFOX_AERIAL_FAR_M;
                float skyAccess = ashfoxFloraSkyAccess(worldPos);
                o.vAshfoxAerial = ashfoxEvalNativeAerial(_WorldSpaceCameraPos, worldPos, midM, farM,
                    _AshfoxFogRefY, _AshfoxFogDensity, _AshfoxFogHeightFalloff, _AshfoxValleyMist.xy,
                    _AshfoxZenithColor.rgb, _AshfoxHorizonColor.rgb, _AshfoxFogColor.rgb, _AshfoxSunDir.xyz,
                    _AshfoxSunColor.rgb, skyAccess, _AshfoxCameraSubterranean);
                o.vSkyExposure = _AshfoxHasSkyExposure > 0.5 && v.uv2.x >= 0.0 ? saturate(v.uv2.x) : 1.0;
                return o;
            }

            float4 shade(v2f i, bool receiver)
            {
                if (i.vFloraFade <= 0.002) discard;
                fixed4 col = ashfoxFoliageSample(i.uv) * i.color;
                clip(col.a - _Cutoff);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 viewDirW = normalize(i.vViewDir);
                float3 n = normalize(i.worldNorm);
                float wetMask = ashfoxWetSkyMask(i.vSkyExposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
                float wetRough = 0.92;
                if (wetMask > 0.0)
                {
                    ashfoxApplyWetnessPbr(
                        col.rgb,
                        wetRough,
                        n,
                        wetMask,
                        0.0,
                        0.45,
                        float4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
                    );
                }
                if (receiver) return float4(n, ashfoxSsrReceiverWeight(wetRough, n.y));
                float ndl = saturate(dot(n, sunDir) * 0.5 + 0.5);
                float hemiUp = 0.5 + 0.5 * n.y;
                float3 sssHalf = normalize(sunDir + n * 0.45);
                float sssRaw = saturate(dot(viewDirW, -sssHalf));
                float backDot = sssRaw * sssRaw;
                float dayFade = max(0.15, saturate(sunDir.y * 1.5 + 0.35));
                float3 sssTint = float3(0.58, 0.74, 0.24);
                float3 shade = float3(0.46, 0.54, 0.48);
                float3 ambient = shade + lerp(float3(0.04, 0.06, 0.04), float3(0.10, 0.14, 0.06), hemiUp) * dayFade;
                float3 direct = (float3(1.05, 1.02, 0.94) - shade) * ndl + sssTint * (backDot * 0.45 * dayFade);
                float3 lit = col.rgb * (ambient + direct * SHADOW_ATTENUATION(i));
                lit = lerp(lit, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return fixed4(lit, col.a);
            }
            fixed4 frag(v2f i) : SV_Target { return shade(i, false); }
        ENDHLSL
        Pass
        {
            Tags { "LightMode"="ForwardBase" }
            HLSLPROGRAM
            #pragma target 3.0
            #pragma vertex vert
            #pragma fragment frag
            #pragma multi_compile_instancing
            #pragma multi_compile_fwdbase nolightmap nodirlightmap nodynlightmap novertexlight
            ENDHLSL
        }
        Pass
        {
            Name "DepthNormals"
            Tags { "LightMode"="DepthNormals" }
            ZWrite On
            AlphaToMask Off
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex vert
            #pragma fragment Receiver
            #pragma multi_compile_instancing
            float4 Receiver(v2f i) : SV_Target
            {
                return shade(i, true);
            }
            ENDHLSL
        }
    }
}
