Shader "Ashfox/WorldLeafBlock"
{
    Properties
    {
        _BakedStructure ("Baked structure", Float) = 0
        _AlphaToMask ("Cutout coverage", Float) = 1
        _MainTex ("Albedo (RGB) Alpha (A)", 2D) = "white" {}
        _BumpMap ("Normal Map", 2D) = "bump" {}
        _BumpScale ("Normal Scale", Float) = 1.0
        _MetallicGlossMap ("Metallic (R) Smoothness (A)", 2D) = "white" {}
        _Glossiness ("Smoothness", Range(0, 1)) = 0.25
        _Metallic ("Metallic", Range(0, 1)) = 0.0
        _Color ("Tint", Color) = (1,1,1,1)
        _Cutoff ("Alpha Cutoff", Range(0, 1)) = 0.5
        _Cull ("Cull", Float) = 2
        _SrcBlend ("Source blend", Float) = 1
        _DstBlend ("Destination blend", Float) = 0
        _ZWrite ("Depth write", Float) = 1
        _AlphaClip ("Alpha clip", Float) = 1
        _ActorMaterial ("Actor material", Float) = 0
        _ActorVertexColor ("Actor vertex color", Float) = 1
        _ActorPremultiply ("Actor premultiplied alpha", Float) = 0
        _ActorGltfPbr ("Actor glTF PBR layout", Float) = 0
        _ActorRoughness ("Actor roughness factor", Range(0, 1)) = 1
        _MainTex_ActorUv ("_MainTex actor UV binding", Vector) = (0,0,0,0)
        _MetallicGlossMap_ActorUv ("_MetallicGlossMap actor UV binding", Vector) = (0,0,0,0)
        _BumpMap_ActorUv ("_BumpMap actor UV binding", Vector) = (0,0,0,0)
        _OcclusionMap_ActorUv ("_OcclusionMap actor UV binding", Vector) = (0,0,0,0)
        _EmissionMap_ActorUv ("_EmissionMap actor UV binding", Vector) = (0,0,0,0)
        _ActorHasMetallicMap ("Actor metallic map", Float) = 0
        _ActorHasNormalMap ("Actor normal map", Float) = 0
        _ActorSmoothnessAlbedo ("Actor smoothness from albedo", Float) = 0
        _OcclusionMap ("Occlusion", 2D) = "white" {}
        _OcclusionStrength ("Occlusion Strength", Range(0,1)) = 1
        _EmissionMap ("Emission", 2D) = "white" {}
        _EmissionColor ("Emission Color", Color) = (0,0,0,0)
        _FloraAmp ("Flora Amp", Float) = 0.10
        _FloraFreq ("Flora Freq", Float) = 1.15
        _IsOpaque ("Is Opaque", Float) = 0.0
        _AshfoxEntitySkyExposure ("Entity Sky Exposure", Float) = -1.0
        _AshfoxEntitySurfaceWetness ("Entity Wetness", Float) = 0.0
        _AshfoxScatterSkyExposure ("Scatter Instance Sky Exposure", Float) = -1.0
        _AshfoxPuddleHorizonColor ("Puddle horizon color", Vector) = (0,0,0,0)
        _AshfoxPuddleZenithColor ("Puddle zenith color", Vector) = (0,0,0,0)
    }
    // @ashfox:urp-actor
    SubShader
    {
        Tags { "Queue"="AlphaTest" "RenderType"="TransparentCutout" }
        Cull [_Cull]
        Blend [_SrcBlend] [_DstBlend]
        ZWrite [_ZWrite]
        LOD 200
        CGPROGRAM
        #pragma surface surf Standard fullforwardshadows addshadow keepalpha vertex:vert finalcolor:ashfoxAerialFinal
        #pragma target 3.0
        #pragma multi_compile_instancing
        // @ashfox:tuning

// @ashfox:actor-input-start
        sampler2D _MainTex;
        // @ashfox:foliage
        sampler2D _BumpMap;
        sampler2D _MetallicGlossMap;
        sampler2D _OcclusionMap;
        sampler2D _EmissionMap;

        CBUFFER_START(UnityPerMaterial)
            float4 _MainTex_ST;
            float4 _BumpMap_ST;
            float4 _MetallicGlossMap_ST;
            float4 _EmissionMap_ST;
            float4 _OcclusionMap_ST;
            half _BumpScale;
            half _Glossiness;
            half _Metallic;
            fixed4 _Color;
            float _Cutoff;
            float _AlphaClip;
            float _ActorMaterial, _BakedStructure;
            float _ActorVertexColor;
            float _ActorPremultiply;
            float _ActorGltfPbr;
            float _ActorRoughness;
            float4 _MainTex_ActorUv;
            float4 _MetallicGlossMap_ActorUv;
            float4 _BumpMap_ActorUv;
            float4 _OcclusionMap_ActorUv;
            float4 _EmissionMap_ActorUv;
            float _ActorHasMetallicMap;
            float _ActorHasNormalMap;
            float _ActorSmoothnessAlbedo;
            float _OcclusionStrength;
            float4 _EmissionColor;
            float _FloraAmp;
            float _FloraFreq;
            float _IsOpaque;
            float _AshfoxEntitySkyExposure;
            float _AshfoxEntitySurfaceWetness;
        CBUFFER_END

        UNITY_INSTANCING_BUFFER_START(AshfoxScatter)
            UNITY_DEFINE_INSTANCED_PROP(float, _AshfoxScatterSkyExposure)
        UNITY_INSTANCING_BUFFER_END(AshfoxScatter)

        float _AshfoxFloraTime;
        float4 _AshfoxSunDir;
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
        float4 _AshfoxPuddleHorizonColor;
        float4 _AshfoxPuddleZenithColor;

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
// @ashfox:actor-input-end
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

        float ashfoxLeafSkyAccess(float3 wp)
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

        struct Input
        {
            float2 uv_MainTex;
            float2 uv_BumpMap;
            fixed4 color : COLOR;
            float3 worldPos;
            float3 worldNormal;
            float3 vViewDir;
            float4 vActorUv;
            float4 vAshfoxAerial;
            float vSkyExposure;
            fixed facing : VFACE;
            INTERNAL_DATA
        };

        void vert(inout appdata_full v, out Input o)
        {
            UNITY_SETUP_INSTANCE_ID(v);
            UNITY_INITIALIZE_OUTPUT(Input, o);
            o.vActorUv = float4(v.texcoord.xy, v.texcoord1.xy);
// @ashfox:sway-start
            float tSway = _AshfoxEntitySkyExposure >= 0.0 ? 0.0 : v.texcoord1.y;
            if (tSway > 0.0 && _IsOpaque < 0.5)
            {
                float4x4 floraM = unity_ObjectToWorld;
                float3 leafWp = mul(floraM, float4(v.vertex.xyz, 1.0)).xyz;
                float tW = _AshfoxFloraTime * _FloraFreq;
                float p1 = dot(leafWp.xz, float2(0.29, 0.21)) + leafWp.y * 0.14;
                float p2 = dot(leafWp.xz, float2(-0.17, 0.26)) + leafWp.y * 0.09;
                float gust = sin(tW + p1) * (0.68 + 0.32 * sin(tW * 0.43 + p2));
                float flutter = 0.22 * sin(tW * 1.85 + dot(leafWp, float3(0.71, 0.53, -0.61)));
                float wSway = clamp(tSway, 0.0, 0.75) * _FloraAmp;
                float3 worldDisp = float3((0.82 * gust - 0.57 * flutter) * wSway, 0.12 * flutter * wSway, (0.57 * gust + 0.82 * flutter) * wSway);
                v.vertex.xyz += ashfoxFloraLocalDisp(worldDisp, float3(floraM._m00, floraM._m10, floraM._m20), float3(floraM._m01, floraM._m11, floraM._m21), float3(floraM._m02, floraM._m12, floraM._m22));
            }
// @ashfox:sway-end
            float3 wp = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
            float3 camVec = _WorldSpaceCameraPos - wp;
            o.vViewDir = camVec / max(length(camVec), 0.0001);
            float skyAccess = ashfoxLeafSkyAccess(wp);
            o.vAshfoxAerial = ashfoxEvalNativeAerial(_WorldSpaceCameraPos, wp,
                _AshfoxFogRefY, _AshfoxFogDensity, _AshfoxFogHeightFalloff, _AshfoxValleyMist.xy,
                _AshfoxHorizonBase.rgb, _AshfoxHorizonRayleigh.rgb, _AshfoxHorizonMie.rgb,
                _AshfoxUpperRayleigh.rgb, _AshfoxSunDir.xyz, skyAccess, _AshfoxCameraSubterranean);
            float instanceExposure = UNITY_ACCESS_INSTANCED_PROP(AshfoxScatter, _AshfoxScatterSkyExposure);
            o.vSkyExposure = _AshfoxEntitySkyExposure >= 0.0 ? _AshfoxEntitySkyExposure : (instanceExposure >= 0.0 ? instanceExposure : ((_IsOpaque >= 0.5 && tSway <= 0.0) ? saturate(v.texcoord1.x) : 1.0));
        }

// @ashfox:actor-uv-start
        float2 ActorTextureUv(float4 texCoords, float4 st, float4 binding)
        {
            float2 uv = binding.z > 0.5 ? texCoords.zw : texCoords.xy;
            return uv * st.xy + uv.yx * binding.yx + st.zw;
        }
// @ashfox:actor-uv-end

        void surf(Input IN, inout SurfaceOutputStandard o)
        {
            bool actor = _ActorMaterial > 0.5;
            bool gltf = _ActorGltfPbr > 0.5;
            float2 baseUv = gltf ? ActorTextureUv(IN.vActorUv, _MainTex_ST, _MainTex_ActorUv) : IN.uv_MainTex;
            fixed4 c = (!actor && _IsOpaque < 0.5 ? ashfoxFoliageSample(baseUv) : tex2D(_MainTex, baseUv)) * _Color;
            if (!actor || _ActorVertexColor > 0.5) c *= IN.color;
            if (_ActorMaterial > 0.5 ? _AlphaClip > 0.5 : _IsOpaque < 0.5) clip(c.a - _Cutoff);
            float2 mrUv = actor ? ActorTextureUv(IN.vActorUv, _MetallicGlossMap_ST, _MetallicGlossMap_ActorUv) : IN.uv_MainTex;
            fixed4 mg = (!actor || _ActorHasMetallicMap > 0.5) ? tex2D(_MetallicGlossMap, mrUv) : fixed4(1,1,1,1);
            if (actor && _ActorSmoothnessAlbedo > 0.5) mg.a = c.a;
            float3 albedo = c.rgb;
            float rough = gltf ? mg.g * _ActorRoughness : 1.0 - mg.a * _Glossiness;
            float metallic = (gltf ? mg.b : mg.r) * _Metallic;
            o.Normal = float3(0,0,1);
            if (!actor || _ActorHasNormalMap > 0.5)
            {
                float2 normalUv = gltf ? ActorTextureUv(IN.vActorUv, _BumpMap_ST, _BumpMap_ActorUv) : IN.uv_BumpMap;
                fixed4 packed = tex2D(_BumpMap, normalUv);
                if (gltf)
                {
                    o.Normal = packed.xyz * 2.0 - 1.0;
                    o.Normal.xy *= _BumpScale;
                }
                else o.Normal = UnpackScaleNormal(packed, _BumpScale);
            }
            float3 worldN = normalize(WorldNormalVector(IN, o.Normal));
            float wetMask = ashfoxWetSkyMask(IN.vSkyExposure, _AshfoxEntitySkyExposure >= 0.0 ? _AshfoxEntitySurfaceWetness : uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
            if (wetMask > 0.0)
            {
                float cavity = ashfoxValueNoise(IN.worldPos.xz * 0.35);
                float puddleMask = _IsOpaque >= 0.5 && _AshfoxEntitySkyExposure < 0.0 ? ashfoxWetPuddleMask(wetMask, uAshfoxPuddleCoverage, cavity, worldN.y) : 0.0;
                float porosity = (1.0 - metallic) * (_IsOpaque >= 0.5 ? 0.75 : 0.45);
                ashfoxApplyWetnessPbr(
                    albedo,
                    rough,
                    worldN,
                    wetMask,
                    puddleMask,
                    porosity,
                    float4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
                );
                if (puddleMask > 0.001)
                {
                    float3 flatTanN = float3(0.0, 0.0, 1.0);
                    if (uAshfoxRainIntensity > 0.001)
                    {
                        float3 ripN = ashfoxWetRippleNormal(IN.worldPos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, float2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
                        worldN = normalize(lerp(worldN, ripN, saturate(puddleMask * 0.45)));
                        flatTanN = normalize(float3(ripN.x, ripN.z, max(ripN.y, 0.1)));
                    }
                    o.Normal = normalize(lerp(o.Normal, flatTanN, saturate(puddleMask * ASHFOX_WET_NORMAL_FLATTEN)));
                    {
                        float3 wetView = normalize(IN.vViewDir);
                        float fresnel = 1.0 - saturate(dot(worldN, wetView));
                        float3 reflectDir = reflect(-wetView, worldN);
                        float3 envTint = lerp(_AshfoxPuddleHorizonColor.rgb, _AshfoxPuddleZenithColor.rgb, sqrt(saturate(reflectDir.y)));
                        float reflection = saturate(puddleMask * (0.18 + 0.48 * fresnel * fresnel) * (0.35 + 0.65 * (1.0 - rough)));
                        albedo = lerp(albedo, envTint, reflection);
                    }
                }
            }
            o.Albedo = albedo;
            if (_IsOpaque < 0.5 && _AshfoxEntitySkyExposure < 0.0)
            {
                float3 orientedN = worldN;
                float leafOcc = saturate(dot(IN.color.rgb, float3(0.3333333, 0.3333333, 0.3333333)));
                float leafThick = (1.0 - leafOcc) * 1.4;
                float leafAtten = exp(-leafThick * 1.15);
                float3 viewDirW = normalize(IN.vViewDir);
                float leafNdotV = saturate(abs(dot(orientedN, viewDirW)));
                float leafParallax = lerp(0.88, 1.06, leafNdotV) * (0.94 + 0.06 * leafOcc);
                o.Albedo = albedo * (IN.facing >= 0.0 ? 1.0 : 0.86) * leafParallax;
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 sssHalf = normalize(sunDir + orientedN * 0.42);
                float sssRaw = saturate(dot(viewDirW, -sssHalf));
                float backDot = pow(sssRaw, 2.2);
                float wrapSun = saturate(0.45 - 0.55 * dot(orientedN, sunDir));
                float dayFade = saturate(sunDir.y * 1.5 + 0.2);
                float3 warmTint = float3(1.18, 0.96, 0.68);
                o.Emission = albedo * _AshfoxSunColor.rgb * warmTint * (backDot * 0.78 + wrapSun * 0.18) * 0.34 * dayFade * leafAtten;
            }
            if (_ActorMaterial > 0.5)
            {
                o.Emission = tex2D(_EmissionMap, ActorTextureUv(IN.vActorUv, _EmissionMap_ST, _EmissionMap_ActorUv)).rgb * _EmissionColor.rgb;
                fixed4 ao = tex2D(_OcclusionMap, ActorTextureUv(IN.vActorUv, _OcclusionMap_ST, _OcclusionMap_ActorUv));
                o.Occlusion = lerp(1.0, gltf ? ao.r : ao.g, _OcclusionStrength);
            }
            o.Metallic = metallic;
            o.Smoothness = saturate(1.0 - rough);
            o.Alpha = _ActorMaterial > 0.5 ? c.a : (_IsOpaque >= 0.5 ? 1.0 : c.a);
        }

        void ashfoxAerialFinal(Input IN, SurfaceOutputStandard o, inout fixed4 color)
        {
            if (_ActorMaterial < 0.5) color.rgb = lerp(color.rgb, IN.vAshfoxAerial.rgb, IN.vAshfoxAerial.a);
            else if (_ActorPremultiply > 0.5) color.rgb *= color.a;
        }
        ENDCG
    }
    Fallback "Standard"
}
