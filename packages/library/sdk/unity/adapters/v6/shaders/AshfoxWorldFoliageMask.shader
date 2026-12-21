Shader "Ashfox/WorldFoliageMask"
{
    Properties
    {
        _MainTex ("Albedo (RGB) Alpha (A)", 2D) = "white" {}
        _BumpMap ("Normal Map", 2D) = "bump" {}
        _BumpScale ("Normal Scale", Float) = 0.75
        _MetallicGlossMap ("ORM / MetallicRoughness", 2D) = "white" {}
        _OcclusionMap ("Occlusion", 2D) = "white" {}
        _OcclusionStrength ("Occlusion Strength", Range(0, 1)) = 1.0
        _Roughness ("Roughness", Range(0, 1)) = 1.0
        _Metallic ("Metallic", Range(0, 1)) = 0.0
        _Glossiness ("Smoothness", Range(0, 1)) = 0.0
        _HasNormalMap ("Has Normal Map", Float) = 0
        _HasMetallicGlossMap ("Has Metallic Gloss Map", Float) = 0
        _HasOcclusionMap ("Has Occlusion Map", Float) = 0
        _GltfOrmPacked ("glTF Packed ORM", Float) = 0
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
            #include "UnityCG.cginc"
            #include "AutoLight.cginc"
            // @ashfox:tuning

            sampler2D _MainTex;
            sampler2D _BumpMap;
            sampler2D _MetallicGlossMap;
            sampler2D _OcclusionMap;
        // @ashfox:foliage

            CBUFFER_START(UnityPerMaterial)
                float4 _MainTex_ST;
                float4 _BumpMap_ST;
                float4 _MetallicGlossMap_ST;
                float4 _OcclusionMap_ST;
                float _BumpScale;
                float _OcclusionStrength;
                float _Roughness;
                float _Metallic;
                float _Glossiness;
                float _HasNormalMap;
                float _HasMetallicGlossMap;
                float _HasOcclusionMap;
                float _GltfOrmPacked;
                fixed4 _Color;
                float _Cutoff;
                float _FloraAmp;
                float _FloraFreq;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            float _AshfoxFloraTime;
            float4 _AshfoxBlockLight;
            float4 _AshfoxSunDir;
            float4 _AshfoxSunColor;
            float4 _AshfoxZenithColor;
            float4 _AshfoxHorizonColor;
            float _AshfoxFogDensity;
            float _AshfoxFogHeightFalloff;
            float _AshfoxFogRefY;
            float4 _AshfoxValleyMist;
            float4 _AshfoxHorizonBase;
            float4 _AshfoxHorizonRayleigh;
            float4 _AshfoxHorizonMie;
            float4 _AshfoxUpperRayleigh;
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

            float2 ashfoxWetRingLayerGrad(float2 worldXZ, float t, float scale, float speed, float freq) {
              float2 uv = worldXZ * scale;
              float2 cell = floor(uv);
              float2 local = frac(uv);
              float2 grad = float2(0.0, 0.0);
              for (int dy = -1; dy <= 1; dy++) {
                for (int dx = -1; dx <= 1; dx++) {
                  float2 offset = float2(float(dx), float(dy));
                  float2 id = cell + offset;
                  float h0 = ashfoxHash21(id);
                  float h1 = ashfoxHash21(id + float2(17.13, 31.7));
                  float h2 = ashfoxHash21(id + float2(43.9, 11.4));
                  float cycle = t * speed * (0.85 + 0.30 * h1) + h2;
                  float age = frac(cycle);
                  float dropSeed = floor(cycle);
                  float2 center = offset + float2(
                    0.2 + 0.6 * ashfoxHash21(id + float2(dropSeed * 3.17, 1.3)),
                    0.2 + 0.6 * ashfoxHash21(id + float2(7.7, 19.3 + dropSeed * 5.23))
                  );
                  float2 delta = local - center;
                  float dist = length(delta);
                  // Max radius 0.72 + half-width 0.18 = 0.90 stays strictly inside the 3x3 cell margin (> 1.18),
                  // guaranteeing C1 continuity across tile and chunk boundaries.
                  float radius = age * 0.72;
                  float band = dist - radius;
                  float ageEnv = smoothstep(0.0, 0.08, age) * (1.0 - age) * (1.0 - age);
                  float radialEnv = 1.0 - smoothstep(0.0, 0.18, abs(band));
                  radialEnv *= radialEnv;
                  float centerFade = smoothstep(0.0, 0.06, dist);
                  float2 radialDir = delta / max(dist, 0.001);
                  float amp = (0.55 + 0.45 * h0) * ageEnv * radialEnv * centerFade;
                  grad += radialDir * (sin(band * freq) * amp);
                }
              }
              return grad;
            }

            float3 ashfoxWetRippleNormal(float2 worldXZ, float time, float rainIntensity, float2 frequencySpeed) {
              float rain = saturate(rainIntensity);
              if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
                return float3(0.0, 1.0, 0.0);
              }
              float scale = clamp(frequencySpeed.x * 0.16, 0.45, 2.2);
              float speed = frequencySpeed.y * 0.65;
              float2 grad = ashfoxWetRingLayerGrad(worldXZ, time, scale, speed, 34.0) * 0.68
                + ashfoxWetRingLayerGrad(worldXZ + float2(3.71, 5.19), time + 0.37, scale * 1.55, speed * 1.27, 40.0) * 0.32;
              float amp = rain * 0.22;
              return normalize(float3(grad.x * amp, 1.0, grad.y * amp));
            }

            // Shared pooled-film world normal starting from flattened (0, 1, 0),
            // filtered smoothly by world-space pixel footprint so distant films stay calm.
            float3 ashfoxWetPoolNormal(float2 worldXZ, float time, float rainIntensity, float2 frequencySpeed, float footprint) {
              float rain = saturate(rainIntensity);
              if (rain <= 0.001 || frequencySpeed.y <= 0.0) {
                return float3(0.0, 1.0, 0.0);
              }
              float filterFade = 1.0 - smoothstep(0.08, 0.42, max(footprint, 0.0));
              if (filterFade <= 0.001) {
                return float3(0.0, 1.0, 0.0);
              }
              float3 ripN = ashfoxWetRippleNormal(worldXZ, time, rain, frequencySpeed);
              return normalize(lerp(float3(0.0, 1.0, 0.0), ripN, ((float3)(saturate(rain * 0.65 * filterFade)))));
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
            float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
              return saturate(max(1.0 - skyAccess, cameraSubterranean * 0.85));
            }

            float3 ashfoxAerialSubShadow(float3 scatter, float subMix) {
              return lerp(scatter, float3(0.0024, 0.0034, 0.0056), subMix);
            }

            // Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
            float ashfoxHeightFogOpticalDepth(float dist, float camY, float worldY, float refY, float density, float heightFalloff) {
              float d = max(dist, 0.0);
              float rho = max(density, 0.0);
              if (d <= 0.0 || rho <= 0.0) { return 0.0; }
              // Density is capped at rho below refY. Sort endpoints so the integral
              // is orientation independent, then integrate the two actual segment lengths.
              float lo = min(camY, worldY) - refY;
              float hi = max(camY, worldY) - refY;
              if (hi <= 0.0) { return rho * d; }
              float k = max(heightFalloff, 0.0);
              float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
              float h0 = max(lo, 0.0);
              float x = k * (hi - h0);
              float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
              return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
            }

            // Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
            float4 ashfoxEvalAerialFog(float dist, float camY, float worldY, float refY, float density, float heightFalloff, float mistAltitude, float mistDensity, float3 skyScatter, float skyAccess, float cameraSubterranean) {
              float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
              od += ashfoxHeightFogOpticalDepth(dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04));
              float fogAlpha = saturate(1.0 - exp(-od));
              float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
              float3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
              return float4(inscatter, min(fogAlpha, 0.96));
            }

            // Shared zero-loop physical-sky aerial perspective, height fog, and valley mist (Three, Unity 6, Godot 4).
            float4 ashfoxEvalNativeAerial(float3 camPos, float3 worldPos, float refY, float density, float heightFalloff, float2 valleyMist, float3 horizonBase, float3 horizonRayleigh, float3 horizonMie, float3 upperRayleigh, float3 sunDir, float skyAccess, float cameraSubterranean) {
              float3 ray = worldPos - camPos;
              float dist = length(ray);
              float3 dir = ray / max(dist, 0.0001);
              float sunLen = length(sunDir);
              float3 sDir = sunLen > 0.0001 ? sunDir / sunLen : float3(0.0, 1.0, 0.0);
              float cosTheta = clamp(dot(dir, sDir), -1.0, 1.0);
              float dm = max(clamp(dir.y, 0.001, 1.0) - 0.001, 0.0);
              float phaseR = 0.0596831 * (1.0 + cosTheta * cosTheta);
              // Cornette-Shanks Mie phase with anisotropy g derived from the physical Mie-to-total scattering ratio.
              float mieRatio = length(horizonMie) / max(length(horizonRayleigh) + length(horizonMie), 0.0001);
              float g = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
              float g2 = g * g;
              float phaseM = 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
              float3 rVec = lerp(horizonRayleigh, upperRayleigh, saturate(dm / 0.139));
              float3 mVec = horizonMie / (1.0 + dm * 38.0);
              float3 scatter = max(horizonBase + rVec * phaseR + mVec * phaseM, float3(0.0, 0.0, 0.0));
              return ashfoxEvalAerialFog(dist, camPos.y, worldPos.y, refY, density, heightFalloff, valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean);
            }
            // @ashfox:generated-end aerial
            // @ashfox:generated-start flora
            // Generated from packages/library/sdk/shader-core/flora.core.glsl (hlsl); do not edit.
            // Pure foliage distance-collapse, cantilever wind-sway and two-sided lighting kernels.
            float ashfoxFloraFade(float camDist) {
              return 1.0 - smoothstep(95.0, 130.0, camDist);
            }

            float3 ashfoxFloraWindDisp(float2 uv1, float2 worldXZ, float time, float amp, float freq, float fade) {
              float tSway = uv1.y;
              if (tSway <= 0.0) {
                return float3(0.0, 0.0, 0.0);
              }
              float hPacked = floor(uv1.x);
              float phase01 = uv1.x - hPacked;
              float bladeH = max(0.15, hPacked * 0.015625);
              float p1 = frac(dot(worldXZ, float2(0.055, 0.04)) + phase01) * 6.2831853;
              float p2 = frac(dot(worldXZ, float2(0.031, -0.024)) + phase01 * 2.0) * 6.2831853;
              float p3 = frac(dot(worldXZ, float2(-0.083, 0.067)) + phase01 * 3.0) * 6.2831853;
              float tWind = time * freq;
              float gust = (0.32 + 0.68 * sin(tWind + p1)) * (0.72 + 0.28 * sin(tWind * 0.41 + p2));
              float flutter = 0.24 * sin(tWind * 1.73 + p3);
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

            float3 ashfoxFloraSssWrap(float3 normal, float3 sunDir, float3 viewDir, float3 sunColor, float sssPower, float transmission, float dayFade) {
              float3 sssHalf = normalize(sunDir + normal * 0.45);
              float backDot = pow(max(saturate(dot(viewDir, -sssHalf)), 0.00001), sssPower);
              float wrapK = lerp(0.25, 0.5, saturate(sunColor.r - sunColor.b));
              float wrapSun = saturate(wrapK - (1.0 - wrapK) * dot(normal, sunDir));
              return sunColor * (backDot * 0.95 + 0.16 * wrapSun) * transmission * dayFade;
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
                float4 tangent : TANGENT;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float2 uv2 : TEXCOORD2;
                float4 lightSt : TEXCOORD5;
                fixed4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float4 uv : TEXCOORD0;
                fixed4 color : COLOR;
                SHADOW_COORDS(1)
                float4 worldNorm : TEXCOORD2;
                float4 vViewDir : TEXCOORD3;
                float4 worldTan : TEXCOORD4;
                float4 vAshfoxAerial : TEXCOORD5;
                float4 vLightBake : TEXCOORD6;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                float3 baseWorld = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                float floraCollapse = ashfoxFloraFade(length(_WorldSpaceCameraPos - baseWorld));
                if (v.uv1.y > 0.0)
                {
                    float4x4 floraM = UNITY_MATRIX_M;
                    float3 dispGltf = ashfoxFloraWindDisp(v.uv1, float2(-baseWorld.x, baseWorld.z), _AshfoxFloraTime, _FloraAmp, _FloraFreq, floraCollapse);
                    float3 worldDisp = float3(-dispGltf.x, dispGltf.y, dispGltf.z);
                    v.vertex.xyz += ashfoxFloraLocalDisp(worldDisp, float3(floraM._m00, floraM._m10, floraM._m20), float3(floraM._m01, floraM._m11, floraM._m21), float3(floraM._m02, floraM._m12, floraM._m22));
                }
                o.pos = UnityObjectToClipPos(float4(v.vertex.xyz, 1.0));
                o.uv = float4(TRANSFORM_TEX(v.uv, _MainTex), v.uv);
                o.color = v.color * _Color;
                TRANSFER_SHADOW(o);
                float3 worldPos = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                float3 wn = normalize(mul((float3x3)unity_ObjectToWorld, v.normal));
                float3 rawTan = mul((float3x3)unity_ObjectToWorld, v.tangent.xyz);
                float tanLen = length(rawTan);
                float3 wt = tanLen > 0.0001
                    ? rawTan / tanLen
                    : normalize(cross(abs(wn.y) < 0.99 ? float3(0.0, 1.0, 0.0) : float3(1.0, 0.0, 0.0), wn));
                float tanSign = (v.tangent.w == 0.0 ? 1.0 : v.tangent.w) * unity_WorldTransformParams.w;
                float3 camVec = _WorldSpaceCameraPos - worldPos;
                float skyExposure = _AshfoxHasSkyExposure > 0.5 && v.uv2.x >= 0.0 ? saturate(v.uv2.x) : 1.0;
                o.worldNorm = float4(wn, skyExposure);
                o.vViewDir = float4(camVec / max(length(camVec), 0.0001), floraCollapse);
                o.worldTan = float4(wt, tanSign);
                float skyAccess = ashfoxFloraSkyAccess(worldPos);
                o.vAshfoxAerial = ashfoxEvalNativeAerial(_WorldSpaceCameraPos, worldPos,
                    _AshfoxFogRefY, _AshfoxFogDensity, _AshfoxFogHeightFalloff, _AshfoxValleyMist.xy,
                    _AshfoxHorizonBase.rgb, _AshfoxHorizonRayleigh.rgb, _AshfoxHorizonMie.rgb,
                    _AshfoxUpperRayleigh.rgb, _AshfoxSunDir.xyz, skyAccess, _AshfoxCameraSubterranean);
                uint packedTint = (uint)v.lightSt.x;
                uint3 tintIdx = uint3(packedTint, packedTint >> 2, packedTint >> 4) & 3u;
                float3 bounce = 1.0 + min(float3(tintIdx), 2.0) * 0.175;
                o.vLightBake = float4(bounce, saturate(v.lightSt.y / 30.0));
                return o;
            }

            float4 shade(v2f i, bool receiver)
            {
                if (i.vViewDir.w <= 0.002) discard;
                fixed4 col = ashfoxFoliageSample(i.uv.xy) * i.color;
                clip(col.a - _Cutoff);
                bool gltf = _GltfOrmPacked > 0.5;
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 viewDirW = normalize(i.vViewDir.xyz);
                float3 n = normalize(i.worldNorm.xyz);
                if (_HasNormalMap > 0.5)
                {
                    float2 normalUv = i.uv.zw * _BumpMap_ST.xy + _BumpMap_ST.zw;
                    float4 packed = tex2D(_BumpMap, normalUv);
                    float3 tsN = gltf ? (packed.rgb * 2.0 - 1.0) : UnpackNormal(packed);
                    tsN.xy *= _BumpScale;
                    float3 t = normalize(i.worldTan.xyz);
                    float3 b = cross(n, t) * i.worldTan.w;
                    float3 mappedN = t * tsN.x + b * tsN.y + n * tsN.z;
                    float mLen = length(mappedN);
                    if (mLen > 0.0001) n = mappedN / mLen;
                }
                float2 mrUv = i.uv.zw * _MetallicGlossMap_ST.xy + _MetallicGlossMap_ST.zw;
                float4 mg = _HasMetallicGlossMap > 0.5 ? tex2D(_MetallicGlossMap, mrUv) : float4(1.0, 1.0, 1.0, 1.0);
                float metallic = (gltf ? mg.b : mg.r) * _Metallic;
                float wetRough = gltf ? mg.g * _Roughness : saturate(1.0 - mg.a * _Glossiness);
                float2 aoUv = i.uv.zw * _OcclusionMap_ST.xy + _OcclusionMap_ST.zw;
                float aoSample = _HasOcclusionMap > 0.5 ? (gltf ? tex2D(_OcclusionMap, aoUv).r : tex2D(_OcclusionMap, aoUv).g) : 1.0;
                float ao = lerp(1.0, aoSample, _OcclusionStrength);
                float wetMask = ashfoxWetSkyMask(i.worldNorm.w, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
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
                if (receiver) return float4(n, 0.0);
                float ndl = saturate(dot(n, sunDir));
                float hemiUp = 0.5 + 0.5 * n.y;
                float dayFade = saturate(sunDir.y * 1.5 + 0.2);
                float3 baseCol = col.rgb * i.vLightBake.rgb;
                float3 diffuseAlbedo = baseCol * (1.0 - metallic);
                float3 f0 = lerp(float3(0.04, 0.04, 0.04), baseCol, metallic);
                float3 hVec = normalize(sunDir + viewDirW);
                float ndh = saturate(dot(n, hVec));
                float specPow = exp2(10.0 * saturate(1.0 - wetRough) + 1.0);
                float specNorm = (specPow + 2.0) * 0.125;
                float3 spec = f0 * _AshfoxSunColor.rgb * (pow(max(ndh, 0.00001), specPow) * specNorm * ndl * (1.0 - wetRough * 0.5));
                float3 ambient = lerp(_AshfoxHorizonColor.rgb * 0.45, _AshfoxZenithColor.rgb * 0.55, hemiUp) * max(0.15, dayFade) * ao;
                float3 sssWrap = ashfoxFloraSssWrap(n, sunDir, viewDirW, _AshfoxSunColor.rgb, 2.2, 0.22, dayFade);
                float3 direct = _AshfoxSunColor.rgb * ndl + sssWrap;
                float3 blockFill = _AshfoxBlockLight.rgb * i.vLightBake.w;
                float shadow = SHADOW_ATTENUATION(i);
                float3 lit = diffuseAlbedo * (ambient + direct * shadow + blockFill) + spec * shadow;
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
