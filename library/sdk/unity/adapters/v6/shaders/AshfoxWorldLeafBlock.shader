Shader "Ashfox/WorldLeafBlock"
{
    Properties
    {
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
        uAshfoxReflectionTier ("Puddle reflection tier", Float) = 0
    }
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "Queue"="AlphaTest" "RenderType"="TransparentCutout" }
        Cull [_Cull]
        Blend [_SrcBlend] [_DstBlend]
        ZWrite [_ZWrite]
        LOD 200

        HLSLINCLUDE
        #include "UnityCG.cginc"
        // @ashfox:tuning

        sampler2D _MainTex;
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
            float _ActorMaterial;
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
        float4 _AshfoxZenithColor;
        float4 _AshfoxHorizonColor;
        float _AshfoxAerialNear;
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
        float uAshfoxReflectionTier;
        float4 _AshfoxPuddleHorizonColor;
        float4 _AshfoxPuddleZenithColor;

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
        // @ashfox:generated-start wetness
        // Generated from library/sdk/shader-core/wetness.core.glsl (hlsl); do not edit.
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

        float ashfoxLeafSkyAccessUrp(float3 wp)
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

        float2 ActorTextureUvUrp(float4 texCoords, float4 st, float4 binding)
        {
            float2 uv = binding.z > 0.5 ? texCoords.zw : texCoords.xy;
            return uv * st.xy + uv.yx * binding.yx + st.zw;
        }

        float3 ashfoxLeafApplySwayUrp(float3 localPos, float2 uv1)
        {
            float tSway = _AshfoxEntitySkyExposure >= 0.0 ? 0.0 : uv1.y;
            if (tSway <= 0.0) return localPos;
            float hPacked = floor(uv1.x);
            float phase01 = uv1.x - hPacked;
            float bladeH = max(0.15, hPacked * 0.015625);
            float4x4 floraM = unity_ObjectToWorld;
            float instPhase = frac(floraM._m03 * 0.11 + floraM._m23 * 0.08);
            float rootPhase = frac(phase01 + instPhase) * 6.2831853;
            float tWind = _AshfoxFloraTime * _FloraFreq;
            float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
            float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
            float bendW = tSway * tSway;
            float yArm = bladeH * tSway;
            float2 rawDisp = (float2(0.82, 0.57) * gust + float2(-0.57, 0.82) * flutter) * (_FloraAmp * bladeH * bendW);
            float maxHoriz = 0.34 * yArm;
            float rawLen = length(rawDisp);
            float2 dispXZ = rawDisp * (maxHoriz / (maxHoriz + rawLen));
            float dyWorld = -yArm + sqrt(max(0.0, yArm * yArm - dot(dispXZ, dispXZ)));
            float3 worldDisp = float3(dispXZ.x, dyWorld, dispXZ.y);
            float3 c0 = float3(floraM._m00, floraM._m10, floraM._m20);
            float3 c1 = float3(floraM._m01, floraM._m11, floraM._m21);
            float3 c2 = float3(floraM._m02, floraM._m12, floraM._m22);
            return localPos + float3(
                dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
                dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
                dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
            );
        }
        ENDHLSL

        Pass
        {
            Name "ForwardLit"
            Tags { "LightMode"="UniversalForward" }
            HLSLPROGRAM
            #pragma vertex vertUrp
            #pragma fragment fragUrp
            #pragma target 3.0
            #pragma multi_compile_instancing

            struct appdataUrp
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float4 tangent : TANGENT;
                float2 texcoord : TEXCOORD0;
                float2 texcoord1 : TEXCOORD1;
                fixed4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2fUrp
            {
                float4 pos : SV_POSITION;
                float2 uvMain : TEXCOORD0;
                float2 uvBump : TEXCOORD1;
                fixed4 color : COLOR;
                float3 worldPos : TEXCOORD2;
                float3 worldNormal : TEXCOORD3;
                float4 worldTangent : TEXCOORD4;
                float3 vViewDir : TEXCOORD5;
                float4 vActorUv : TEXCOORD6;
                float4 vAshfoxAerial : TEXCOORD7;
                float vSkyExposure : TEXCOORD8;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            v2fUrp vertUrp(appdataUrp v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2fUrp o;
                UNITY_TRANSFER_INSTANCE_ID(v, o);
                float3 localPos = ashfoxLeafApplySwayUrp(v.vertex.xyz, v.texcoord1);
                o.pos = UnityObjectToClipPos(float4(localPos, 1.0));
                o.uvMain = TRANSFORM_TEX(v.texcoord, _MainTex);
                o.uvBump = TRANSFORM_TEX(v.texcoord, _BumpMap);
                o.color = v.color;
                o.vActorUv = float4(v.texcoord.xy, v.texcoord1.xy);
                float3 wp = mul(unity_ObjectToWorld, float4(localPos, 1.0)).xyz;
                o.worldPos = wp;
                o.worldNormal = UnityObjectToWorldNormal(v.normal);
                o.worldTangent = float4(UnityObjectToWorldDir(v.tangent.xyz), v.tangent.w);
                float3 camVec = _WorldSpaceCameraPos - wp;
                float aerialDist = length(camVec);
                float3 viewDir = camVec / max(aerialDist, 0.0001);
                o.vViewDir = viewDir;
                float nearM = _AshfoxAerialNear > 0.5 ? _AshfoxAerialNear : 36.0;
                float midM = _AshfoxAerialMid > 0.5 ? _AshfoxAerialMid : 210.0;
                float farM = _AshfoxAerialFar > 0.5 ? _AshfoxAerialFar : 860.0;
                float fgClear = smoothstep(nearM, midM, aerialDist);
                float farMix = smoothstep(midM, farM, aerialDist);
                float fogDen = abs(unity_FogParams.x) * 0.8325546;
                float rayleighT = clamp(1.0 - exp(-max(aerialDist - nearM, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
                float3 midSteel = lerp(_AshfoxZenithColor.rgb * 1.12, lerp(float3(0.46, 0.62, 0.82), _AshfoxHorizonColor.rgb, 0.28), 0.54);
                float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), _AshfoxHorizonColor.rgb, 0.65), unity_FogColor.rgb, 0.42);
                float3 scatterCol = lerp(midSteel, farHaze, farMix);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float m = max(dot(-viewDir, sunDir), 0.0);
                float m2 = m * m;
                float m4 = m2 * m2;
                float m8 = m4 * m4;
                float m24 = m8 * m8 * m8;
                scatterCol += float3(1.0, 0.96, 0.88) * (m4 * 0.42 + m24 * 0.38) * 0.28 * farMix;
                float skyAccess = ashfoxLeafSkyAccessUrp(wp);
                float3 subShadow = float3(0.0024, 0.0034, 0.0056);
                float subMix = saturate(max(1.0 - skyAccess, _AshfoxCameraSubterranean * 0.85));
                scatterCol = lerp(scatterCol, subShadow, subMix);
                float fogFactor = unity_FogParams.x * aerialDist;
                float expFog = 1.0 - exp2(-(fogFactor * fogFactor));
                o.vAshfoxAerial = float4(scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
                float tSway = _AshfoxEntitySkyExposure >= 0.0 ? 0.0 : v.texcoord1.y;
                float instanceExposure = UNITY_ACCESS_INSTANCED_PROP(AshfoxScatter, _AshfoxScatterSkyExposure);
                o.vSkyExposure = _AshfoxEntitySkyExposure >= 0.0 ? _AshfoxEntitySkyExposure : (instanceExposure >= 0.0 ? instanceExposure : ((_IsOpaque >= 0.5 && tSway <= 0.0) ? saturate(v.texcoord1.x) : 1.0));
                return o;
            }

            fixed4 fragUrp(v2fUrp i) : SV_Target
            {
                UNITY_SETUP_INSTANCE_ID(i);
                bool actor = _ActorMaterial > 0.5;
                bool gltf = _ActorGltfPbr > 0.5;
                float2 baseUv = gltf ? ActorTextureUvUrp(i.vActorUv, _MainTex_ST, _MainTex_ActorUv) : i.uvMain;
                fixed4 c = tex2D(_MainTex, baseUv) * _Color;
                if (!actor || _ActorVertexColor > 0.5) c *= i.color;
                if (actor ? _AlphaClip > 0.5 : _IsOpaque < 0.5) clip(c.a - _Cutoff);
                float2 mrUv = actor ? ActorTextureUvUrp(i.vActorUv, _MetallicGlossMap_ST, _MetallicGlossMap_ActorUv) : i.uvMain;
                fixed4 mg = (!actor || _ActorHasMetallicMap > 0.5) ? tex2D(_MetallicGlossMap, mrUv) : fixed4(1,1,1,1);
                if (actor && _ActorSmoothnessAlbedo > 0.5) mg.a = c.a;
                float3 albedo = c.rgb;
                float rough = gltf ? mg.g * _ActorRoughness : 1.0 - mg.a * _Glossiness;
                float metallic = (gltf ? mg.b : mg.r) * _Metallic;
                float3 tanN = float3(0, 0, 1);
                if (!actor || _ActorHasNormalMap > 0.5)
                {
                    float2 normalUv = gltf ? ActorTextureUvUrp(i.vActorUv, _BumpMap_ST, _BumpMap_ActorUv) : i.uvBump;
                    fixed4 packed = tex2D(_BumpMap, normalUv);
                    if (gltf)
                    {
                        tanN = packed.xyz * 2.0 - 1.0;
                        tanN.xy *= _BumpScale;
                    }
                    else tanN = UnpackScaleNormal(packed, _BumpScale);
                }
                float3 nGeom = normalize(i.worldNormal);
                float3 tVec = i.worldTangent.xyz;
                float3 worldN = nGeom;
                if (dot(tVec, tVec) > 1e-6)
                {
                    float3 tNorm = normalize(tVec - nGeom * dot(tVec, nGeom));
                    float3 bNorm = cross(nGeom, tNorm) * (i.worldTangent.w < 0.0 ? -1.0 : 1.0);
                    worldN = normalize(tNorm * tanN.x + bNorm * tanN.y + nGeom * tanN.z);
                }
                float wetMask = ashfoxWetSkyMask(i.vSkyExposure, _AshfoxEntitySkyExposure >= 0.0 ? _AshfoxEntitySurfaceWetness : uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
                if (wetMask > 0.0)
                {
                    float cavity = ashfoxValueNoise(i.worldPos.xz * 0.35);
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
                        if (uAshfoxRainIntensity > 0.001)
                        {
                            float3 ripN = ashfoxWetRippleNormal(i.worldPos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, float2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
                            worldN = normalize(lerp(worldN, ripN, saturate(puddleMask * 0.45)));
                        }
                        if (uAshfoxReflectionTier > 0.5)
                        {
                            float3 wetView = normalize(i.vViewDir);
                            float fresnel = 1.0 - saturate(dot(worldN, wetView));
                            float3 reflectDir = reflect(-wetView, worldN);
                            float3 envTint = lerp(_AshfoxPuddleHorizonColor.rgb, _AshfoxPuddleZenithColor.rgb, sqrt(saturate(reflectDir.y)));
                            float reflection = saturate(puddleMask * (0.18 + 0.48 * fresnel * fresnel) * (0.35 + 0.65 * (1.0 - rough)));
                            albedo = lerp(albedo, envTint, reflection);
                        }
                    }
                }
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 viewDirW = normalize(i.vViewDir);
                float3 emission = float3(0, 0, 0);
                float occlusion = 1.0;
                if (!actor && _IsOpaque < 0.5 && _AshfoxEntitySkyExposure < 0.0)
                {
                    float3 sssHalf = normalize(sunDir + worldN * 0.45);
                    float sssRaw = saturate(dot(viewDirW, -sssHalf));
                    float backDot = sssRaw * sssRaw;
                    float wrapSun = saturate(0.35 - 0.65 * dot(worldN, sunDir));
                    float hemiUp = 0.5 + 0.5 * worldN.y;
                    float dayFade = max(0.15, saturate(sunDir.y * 1.5 + 0.35));
                    float3 sssCol = float3(0.58, 0.74, 0.24);
                    emission = albedo * (sssCol * (backDot * 0.42 + wrapSun * 0.08) + lerp(float3(0.03, 0.05, 0.03), float3(0.08, 0.12, 0.05), hemiUp)) * dayFade;
                }
                if (actor)
                {
                    emission = tex2D(_EmissionMap, ActorTextureUvUrp(i.vActorUv, _EmissionMap_ST, _EmissionMap_ActorUv)).rgb * _EmissionColor.rgb;
                    fixed4 ao = tex2D(_OcclusionMap, ActorTextureUvUrp(i.vActorUv, _OcclusionMap_ST, _OcclusionMap_ActorUv));
                    occlusion = lerp(1.0, gltf ? ao.r : ao.g, _OcclusionStrength);
                }
                float3 halfDir = normalize(sunDir + viewDirW);
                float ndl = saturate(dot(worldN, sunDir));
                float ndv = max(dot(worldN, viewDirW), 0.001);
                float ndh = saturate(dot(worldN, halfDir));
                float vdh = saturate(dot(viewDirW, halfDir));
                float3 f0 = lerp(float3(0.04, 0.04, 0.04), albedo, metallic);
                float a = max(rough * rough, 0.004);
                float a2 = a * a;
                float denom = ndh * ndh * (a2 - 1.0) + 1.0;
                float D = a2 / max(3.14159265 * denom * denom, 1e-6);
                float3 F = f0 + (1.0 - f0) * pow(1.0 - vdh, 5.0);
                float k = (rough + 1.0) * (rough + 1.0) * 0.125;
                float G = (ndv / (ndv * (1.0 - k) + k)) * (ndl / (ndl * (1.0 - k) + k));
                float3 spec = (D * F * G) / max(4.0 * ndv * ndl, 0.001);
                float3 kd = (1.0 - F) * (1.0 - metallic);
                float3 sunCol = float3(1.05, 1.01, 0.94);
                float3 ambient = lerp(_AshfoxHorizonColor.rgb * 0.45 + 0.18, _AshfoxZenithColor.rgb * 0.55 + 0.22, 0.5 + 0.5 * worldN.y) * occlusion;
                float3 lit = (kd * albedo / 3.14159265 + spec) * sunCol * ndl + albedo * (1.0 - metallic) * ambient + f0 * ambient * (1.0 - rough * 0.65) + emission;
                float outAlpha = actor ? c.a : (_IsOpaque >= 0.5 ? 1.0 : c.a);
                if (!actor) lit = lerp(lit, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                else if (_ActorPremultiply > 0.5) lit *= outAlpha;
                return fixed4(lit, outAlpha);
            }
            ENDHLSL
        }

        Pass
        {
            Name "ShadowCaster"
            Tags { "LightMode"="ShadowCaster" }
            ZWrite On
            ZTest LEqual
            ColorMask 0
            Cull [_Cull]
            HLSLPROGRAM
            #pragma vertex vertShadow
            #pragma fragment fragShadow
            #pragma target 3.0
            #pragma multi_compile_instancing

            struct appdataShadow
            {
                float4 vertex : POSITION;
                float2 texcoord : TEXCOORD0;
                float2 texcoord1 : TEXCOORD1;
                fixed4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2fShadow
            {
                float4 pos : SV_POSITION;
                float2 uvMain : TEXCOORD0;
                float4 vActorUv : TEXCOORD1;
                fixed4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            v2fShadow vertShadow(appdataShadow v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2fShadow o;
                UNITY_TRANSFER_INSTANCE_ID(v, o);
                float3 localPos = ashfoxLeafApplySwayUrp(v.vertex.xyz, v.texcoord1);
                o.pos = UnityObjectToClipPos(float4(localPos, 1.0));
                o.uvMain = TRANSFORM_TEX(v.texcoord, _MainTex);
                o.vActorUv = float4(v.texcoord.xy, v.texcoord1.xy);
                o.color = v.color;
                return o;
            }

            fixed4 fragShadow(v2fShadow i) : SV_Target
            {
                UNITY_SETUP_INSTANCE_ID(i);
                bool actor = _ActorMaterial > 0.5;
                bool gltf = _ActorGltfPbr > 0.5;
                if (actor ? _AlphaClip > 0.5 : _IsOpaque < 0.5)
                {
                    float2 baseUv = gltf ? ActorTextureUvUrp(i.vActorUv, _MainTex_ST, _MainTex_ActorUv) : i.uvMain;
                    fixed4 c = tex2D(_MainTex, baseUv) * _Color;
                    if (!actor || _ActorVertexColor > 0.5) c *= i.color;
                    clip(c.a - _Cutoff);
                }
                return 0;
            }
            ENDHLSL
        }
    }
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

        sampler2D _MainTex;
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
            float _ActorMaterial;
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
        float4 _AshfoxZenithColor;
        float4 _AshfoxHorizonColor;
        float _AshfoxAerialNear;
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
        float uAshfoxReflectionTier;
        float4 _AshfoxPuddleHorizonColor;
        float4 _AshfoxPuddleZenithColor;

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
        // @ashfox:generated-start wetness
        // Generated from library/sdk/shader-core/wetness.core.glsl (hlsl); do not edit.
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
            INTERNAL_DATA
        };

        void vert(inout appdata_full v, out Input o)
        {
            UNITY_SETUP_INSTANCE_ID(v);
            UNITY_INITIALIZE_OUTPUT(Input, o);
            o.vActorUv = float4(v.texcoord.xy, v.texcoord1.xy);
            float tSway = _AshfoxEntitySkyExposure >= 0.0 ? 0.0 : v.texcoord1.y;
            if (tSway > 0.0)
            {
                float hPacked = floor(v.texcoord1.x);
                float phase01 = v.texcoord1.x - hPacked;
                float bladeH = max(0.15, hPacked * 0.015625);
                float4x4 floraM = unity_ObjectToWorld;
                float instPhase = frac(floraM._m03 * 0.11 + floraM._m23 * 0.08);
                float rootPhase = frac(phase01 + instPhase) * 6.2831853;
                float tWind = _AshfoxFloraTime * _FloraFreq;
                float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
                float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
                float bendW = tSway * tSway;
                float yArm = bladeH * tSway;
                float2 rawDisp = (float2(0.82, 0.57) * gust + float2(-0.57, 0.82) * flutter) * (_FloraAmp * bladeH * bendW);
                float maxHoriz = 0.34 * yArm;
                float rawLen = length(rawDisp);
                float2 dispXZ = rawDisp * (maxHoriz / (maxHoriz + rawLen));
                float dyWorld = -yArm + sqrt(max(0.0, yArm * yArm - dot(dispXZ, dispXZ)));
                float3 worldDisp = float3(dispXZ.x, dyWorld, dispXZ.y);
                float3 c0 = float3(floraM._m00, floraM._m10, floraM._m20);
                float3 c1 = float3(floraM._m01, floraM._m11, floraM._m21);
                float3 c2 = float3(floraM._m02, floraM._m12, floraM._m22);
                v.vertex.xyz += float3(
                    dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
                    dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
                    dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
                );
            }
            float3 wp = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
            float3 camVec = _WorldSpaceCameraPos - wp;
            float aerialDist = length(camVec);
            float3 viewDir = camVec / max(aerialDist, 0.0001);
            o.vViewDir = viewDir;
            float nearM = _AshfoxAerialNear > 0.5 ? _AshfoxAerialNear : 36.0;
            float midM = _AshfoxAerialMid > 0.5 ? _AshfoxAerialMid : 210.0;
            float farM = _AshfoxAerialFar > 0.5 ? _AshfoxAerialFar : 860.0;
            float fgClear = smoothstep(nearM, midM, aerialDist);
            float farMix = smoothstep(midM, farM, aerialDist);
            float fogDen = abs(unity_FogParams.x) * 0.8325546;
            float rayleighT = clamp(1.0 - exp(-max(aerialDist - nearM, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
            float3 midSteel = lerp(_AshfoxZenithColor.rgb * 1.12, lerp(float3(0.46, 0.62, 0.82), _AshfoxHorizonColor.rgb, 0.28), 0.54);
            float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), _AshfoxHorizonColor.rgb, 0.65), unity_FogColor.rgb, 0.42);
            float3 scatterCol = lerp(midSteel, farHaze, farMix);
            float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
            float m = max(dot(-viewDir, sunDir), 0.0);
            float m2 = m * m;
            float m4 = m2 * m2;
            float m8 = m4 * m4;
            float m24 = m8 * m8 * m8;
            scatterCol += float3(1.0, 0.96, 0.88) * (m4 * 0.42 + m24 * 0.38) * 0.28 * farMix;
            float skyAccess = ashfoxLeafSkyAccess(wp);
            float3 subShadow = float3(0.0024, 0.0034, 0.0056);
            float subMix = saturate(max(1.0 - skyAccess, _AshfoxCameraSubterranean * 0.85));
            scatterCol = lerp(scatterCol, subShadow, subMix);
            float fogFactor = unity_FogParams.x * aerialDist;
            float expFog = 1.0 - exp2(-(fogFactor * fogFactor));
            o.vAshfoxAerial = float4(scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
            float instanceExposure = UNITY_ACCESS_INSTANCED_PROP(AshfoxScatter, _AshfoxScatterSkyExposure);
            o.vSkyExposure = _AshfoxEntitySkyExposure >= 0.0 ? _AshfoxEntitySkyExposure : (instanceExposure >= 0.0 ? instanceExposure : ((_IsOpaque >= 0.5 && tSway <= 0.0) ? saturate(v.texcoord1.x) : 1.0));
        }

        float2 ActorTextureUv(float4 texCoords, float4 st, float4 binding)
        {
            float2 uv = binding.z > 0.5 ? texCoords.zw : texCoords.xy;
            return uv * st.xy + uv.yx * binding.yx + st.zw;
        }

        void surf(Input IN, inout SurfaceOutputStandard o)
        {
            bool actor = _ActorMaterial > 0.5;
            bool gltf = _ActorGltfPbr > 0.5;
            float2 baseUv = gltf ? ActorTextureUv(IN.vActorUv, _MainTex_ST, _MainTex_ActorUv) : IN.uv_MainTex;
            fixed4 c = tex2D(_MainTex, baseUv) * _Color;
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
                    if (uAshfoxReflectionTier > 0.5)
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
                float3 viewDirW = normalize(IN.vViewDir);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 sssHalf = normalize(sunDir + worldN * 0.45);
                float sssRaw = saturate(dot(viewDirW, -sssHalf));
                float backDot = sssRaw * sssRaw;
                float wrapSun = saturate(0.35 - 0.65 * dot(worldN, sunDir));
                float hemiUp = 0.5 + 0.5 * worldN.y;
                float dayFade = max(0.15, saturate(sunDir.y * 1.5 + 0.35));
                float3 sssCol = float3(0.58, 0.74, 0.24);
                o.Emission = albedo * (sssCol * (backDot * 0.42 + wrapSun * 0.08) + lerp(float3(0.03, 0.05, 0.03), float3(0.08, 0.12, 0.05), hemiUp)) * dayFade;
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
