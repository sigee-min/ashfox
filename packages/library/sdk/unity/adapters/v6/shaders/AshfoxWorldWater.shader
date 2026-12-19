Shader "Ashfox/WorldWater"
{
    Properties
    {
        _RippleMap ("Ripple Normal Map", 2D) = "bump" {}
        _UnderwaterFactor ("Underwater Factor", Range(0, 1)) = 0
        [HideInInspector] _Extinction ("Extinction", Vector) = (0,0,0,0)
        [HideInInspector] _ShoreExtinction ("ShoreExtinction", Vector) = (0,0,0,0)
        [HideInInspector] _ScatterAlbedo ("ScatterAlbedo", Vector) = (0,0,0,0)
        [HideInInspector] _FresnelF0 ("FresnelF0", Float) = 0
        [HideInInspector] _FresnelMax ("FresnelMax", Float) = 0
        [HideInInspector] _MinAlpha ("MinAlpha", Float) = 0
        [HideInInspector] _Roughness ("Roughness", Float) = 0
        [HideInInspector] _ToksvigDistance ("ToksvigDistance", Float) = 0
        [HideInInspector] _ToksvigGain ("ToksvigGain", Float) = 0
        [HideInInspector] _Choppiness ("Choppiness", Float) = 0
        [HideInInspector] _FoamStyle ("FoamStyle", Float) = 0
        [HideInInspector] _FoamBand ("FoamBand", Float) = 0
        [HideInInspector] _FoamPersistence ("FoamPersistence", Float) = 0
        [HideInInspector] _HasRippleMap ("HasRippleMap", Float) = 0
        _FlowSpeed ("Flow Speed", Range(0, 10)) = 1.0
        _Clarity ("Clarity", Range(0, 1)) = 0.7
        _WaveHeight ("Wave Height", Range(0, 3)) = 1.0
        _Refraction ("Refraction", Range(0, 2)) = 0.5
        _FoamStrength ("Foam Strength", Range(0, 2)) = 0.65
        [HideInInspector] _WaterCausticOctaves ("Caustic Octaves", Float) = 0
        [HideInInspector] _CloudCoverage ("Cloud Coverage", Float) = 0
        _CausticsStrength ("Caustics Strength", Range(0, 2)) = 0.45
        _GodRayStrength ("God Ray Strength", Range(0, 2)) = 0.35
        _UnderwaterClarity ("Underwater Clarity", Range(0, 1)) = 0.75
        _SunDir ("Sun Direction", Vector) = (0.45, 0.78, -0.42, 0)
        _SunColor ("Sun Color", Color) = (1, 0.96, 0.88, 1)
        _SkyColor ("Sky Color", Color) = (0.36, 0.58, 0.83, 1)
        _HorizonColor ("Horizon Color", Color) = (0.78, 0.87, 0.96, 1)
        _FogDensity ("Fog Density", Float) = 0.0012
        _HasDepthTex ("Use Camera Depth", Float) = 0
        _HasOpaqueTex ("Use Camera Opaque Color", Float) = 0
        _HasExternalSsr ("Use External SSR", Float) = 0
        _SsrColorMap ("External SSR Texture", 2D) = "black" {}
        _SsrWeight ("External SSR Weight", Range(0, 1)) = 1.0
        _AshfoxHasSkyExposure ("Has Sky Exposure", Float) = 0
    }
            // Shared by both SubShaders. The surface is one opaque forward pass drawn after opaques: it
            // samples the scene colour captured behind it (URP camera opaque texture or the Built-in named
            // GrabPass), refracts it through RGB Beer-Lambert once and writes the final colour with blending
            // disabled and depth written, so the closest water surface wins wherever surfaces overlap.
            HLSLINCLUDE
            #include "UnityCG.cginc"
            // @ashfox:tuning

            sampler2D _RippleMap;
            sampler2D _CameraDepthTexture;
            sampler2D _CameraOpaqueTexture;
            sampler2D _AshfoxWaterGrab;
            sampler2D _SsrColorMap;

            CBUFFER_START(UnityPerMaterial)
                float4 _RippleMap_ST;
                float _UnderwaterFactor;
                float4 _Extinction;
                float4 _ShoreExtinction;
                float4 _ScatterAlbedo;
                float _FresnelF0;
                float _FresnelMax;
                float _MinAlpha;
                float _Roughness;
                float _ToksvigDistance;
                float _ToksvigGain;
                float _Choppiness;
                float _FoamStyle;
                float _FoamBand;
                float _FoamPersistence;
                float _HasRippleMap;
                float _FlowSpeed;
                float _Clarity;
                float _WaveHeight;
                float _Refraction;
                float _FoamStrength;
                float _WaterCausticOctaves;
                float _CloudCoverage;
                float _CausticsStrength;
                float _GodRayStrength;
                float _UnderwaterClarity;
                float4 _SunDir;
                float4 _SunColor;
                float4 _SkyColor;
                float4 _HorizonColor;
                float _FogDensity;
                float _HasDepthTex;
                float _HasOpaqueTex;
                float _HasExternalSsr;
                float _SsrWeight;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            float _AshfoxWaterTime;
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

            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv0 : TEXCOORD0;
                float4 wave : TEXCOORD3;
                float4 motion : TEXCOORD4;
                float impact : TEXCOORD6;
                float2 uv2 : TEXCOORD2;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float3 worldPos : TEXCOORD0;
                float3 worldNormal : TEXCOORD1;
                float2 uv : TEXCOORD2;
                float2 flow : TEXCOORD3;
                float4 screenPos : TEXCOORD4;
                float4 cascade : TEXCOORD5;
                float waveCrest : TEXCOORD6;
                float marine : TEXCOORD7;
                float vSkyAccess : TEXCOORD8;
                float4 vAshfoxAerial : TEXCOORD9;
                float vSkyExposure : TEXCOORD10;
            };

            // @ashfox:generated-start waterMotion
            // Generated from packages/library/sdk/shader-core/waterMotion.core.glsl (hlsl); do not edit.
            // XZ in glTF world metres. Projection (1,0,0) selects displacement,
            // (0,1,0) and (0,0,1) its analytic partials at fixed local parameters.
            float3 ashfoxSwell(float2 p, float2 dir, float k, float travel, float steep, float weight, float2 gain, float3 projection) {
              float phase = k * (dot(dir, p) - travel);
              float s = sin(phase);
              float c = cos(phase);
              float gradient = k * dot(dir, projection.yz);
              float lateral = steep * gain.y * (projection.x * c - gradient * s) / k;
              float height = 0.032 * weight * gain.x * (projection.x * s + gradient * c);
              return float3(dir.x * lateral, height, dir.y * lateral);
            }

            float ashfoxChop(float2 p, float2 axis, float travel, float3 projection) {
              float phase = dot(axis, p) - travel;
              return projection.x * sin(phase) + dot(axis, projection.yz) * cos(phase);
            }

            // _WATER_DEPTH = round(metres * 64) + marine. _WATER_MOTION = height,
            // choppiness and clock multiplier. Cascade XY carries crest and fall.
            float3 ashfoxWaterMotion(float2 p, float2 flow, float packedDepth, float2 cascadeMask, float3 motion, float seconds, float3 projection) {
              float marine = frac(packedDepth);
              float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
              float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
              float scale = shoreDamp * (1.0 - crest) * max(motion.x, 0.0);
              float chop = clamp(motion.y / 0.35, 0.15, 3.0);
              float t = seconds * motion.z;
              float2 gain = float2(scale * marine, shoreDamp * (1.0 - crest) * min(1.0, motion.x * chop) * marine);
              float3 disp = ashfoxSwell(p, float2(0.860129, 0.510077), 0.46542113, 4.591044 * t, 0.22, 0.48, gain, projection);
              disp += ashfoxSwell(p, float2(0.419058, -0.907959), 0.87266463, 3.3528245 * t * 1.15, 0.18, 0.32, gain, projection);
              disp += ashfoxSwell(p, float2(-0.769039, 0.639201), 1.61107316, 2.467612 * t * 1.32, 0.14, 0.20, gain, projection);
              float speed = sqrt(dot(flow, flow));
              float2 dir = flow / max(speed, 0.0001);
              float2 side = float2(-dir.y, dir.x);
              float a = ashfoxChop(p, dir * 2.4 + side * 1.1, t * 3.8, projection);
              float b = ashfoxChop(p, dir * 4.3 - side * 1.7, t * 5.2, projection);
              float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * scale;
              return disp + float3(0.0, (a * 0.62 + b * 0.38) * 0.011 * river * chop, 0.0);
            }

            void ashfoxSwellFrame(float2 p, float2 dir, float k, float travel, float steep, float weight, float2 gain, inout float3 disp, inout float3 dx, inout float3 dz) {
              float phase = k * (dot(dir, p) - travel);
              float s = sin(phase);
              float c = cos(phase);
              float latAmp = steep * gain.y / k;
              float hAmp = 0.032 * weight * gain.x;
              float dLat = -latAmp * k * s;
              float dH = hAmp * k * c;
              disp += float3(dir.x * latAmp * c, hAmp * s, dir.y * latAmp * c);
              dx += float3(dir.x * dLat * dir.x, dH * dir.x, dir.y * dLat * dir.x);
              dz += float3(dir.x * dLat * dir.y, dH * dir.y, dir.y * dLat * dir.y);
            }

            void ashfoxChopFrame(float2 p, float2 axis, float travel, float amp, inout float dispY, inout float dyDx, inout float dyDz) {
              float phase = dot(axis, p) - travel;
              float c = cos(phase) * amp;
              dispY += sin(phase) * amp;
              dyDx += axis.x * c;
              dyDz += axis.y * c;
            }

            // Evaluates wave displacement and analytic normal together in one pass (single sin/cos per term).
            void ashfoxWaterSurface(float2 p, float2 flow, float packedDepth, float2 cascadeMask, float3 motion, float seconds, float3 baseNormal, out float3 outDisp, out float3 outNormal) {
              float marine = frac(packedDepth);
              float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
              float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
              float scale = shoreDamp * (1.0 - crest) * max(motion.x, 0.0);
              float chop = clamp(motion.y / 0.35, 0.15, 3.0);
              float t = seconds * motion.z;
              float2 gain = float2(scale * marine, shoreDamp * (1.0 - crest) * min(1.0, motion.x * chop) * marine);
              float3 disp = ((float3)(0.0));
              float3 dx = float3(1.0, 0.0, 0.0);
              float3 dz = float3(0.0, 0.0, 1.0);
              ashfoxSwellFrame(p, float2(0.860129, 0.510077), 0.46542113, 4.591044 * t, 0.22, 0.48, gain, disp, dx, dz);
              ashfoxSwellFrame(p, float2(0.419058, -0.907959), 0.87266463, 3.3528245 * t * 1.15, 0.18, 0.32, gain, disp, dx, dz);
              ashfoxSwellFrame(p, float2(-0.769039, 0.639201), 1.61107316, 2.467612 * t * 1.32, 0.14, 0.20, gain, disp, dx, dz);
              float speed = sqrt(dot(flow, flow));
              float2 dir = flow / max(speed, 0.0001);
              float2 side = float2(-dir.y, dir.x);
              float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * scale * 0.011 * chop;
              float chopY = 0.0;
              float chopDx = 0.0;
              float chopDz = 0.0;
              ashfoxChopFrame(p, dir * 2.4 + side * 1.1, t * 3.8, 0.62 * river, chopY, chopDx, chopDz);
              ashfoxChopFrame(p, dir * 4.3 - side * 1.7, t * 5.2, 0.38 * river, chopY, chopDx, chopDz);
              disp.y += chopY;
              dx.y += chopDx;
              dz.y += chopDz;
              outDisp = disp;
              outNormal = normalize(baseNormal + (cross(dz, dx) - float3(0.0, 1.0, 0.0)) * baseNormal.y);
            }

            float3 ashfoxWaterNormal(float3 n, float2 p, float2 flow, float packedDepth, float2 cascadeMask, float3 motion, float seconds) {
              float3 disp;
              float3 normal;
              ashfoxWaterSurface(p, flow, packedDepth, cascadeMask, motion, seconds, n, disp, normal);
              return normal;
            }
            // @ashfox:generated-end waterMotion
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

            // @ashfox:water-kernels

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                float3 worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = normalize(UnityObjectToWorldNormal(v.normal));
                float3 basis = float3(-1.0, 1.0, 1.0);
                float2 p = worldPos.xz * basis.xz;
                float3 disp;
                float3 waveN;
                ashfoxWaterSurface(p, v.wave.xy, v.wave.z, v.motion.zw, float3(v.motion.xy, v.wave.w), _AshfoxWaterTime, wn * basis, disp, waveN);
                wn = basis * waveN;
                worldPos += basis * disp;
                o.waveCrest = saturate(disp.y / max(0.032 * v.motion.x, 0.001));
                o.cascade = float4(v.motion.zw, v.impact, floor(v.wave.z) / 64.0);
                o.marine = frac(v.wave.z);
                o.worldPos = worldPos;
                o.pos = mul(UNITY_MATRIX_VP, float4(worldPos, 1.0));
                o.worldNormal = wn;
                o.uv = v.uv0;
                o.flow = v.wave.xy * basis.xz;
                o.screenPos = ComputeScreenPos(o.pos);
                float skyAccess = ashfoxWaterSkyAccess(worldPos);
                o.vSkyAccess = skyAccess;
                o.vSkyExposure = _AshfoxHasSkyExposure > 0.5 && v.uv2.x >= 0.0 ? saturate(v.uv2.x) : skyAccess;
                o.vAshfoxAerial = ashfoxEvalNativeAerial(_WorldSpaceCameraPos, worldPos,
                    _AshfoxFogRefY, _FogDensity, _AshfoxFogHeightFalloff, _AshfoxValleyMist.xy,
                    _AshfoxHorizonBase.rgb, _AshfoxHorizonRayleigh.rgb, _AshfoxHorizonMie.rgb,
                    _AshfoxUpperRayleigh.rgb, _SunDir.xyz, skyAccess, _AshfoxCameraSubterranean);
                return o;
            }

            float3 waterScenePosition(float2 uv, float rawDepth)
            {
                float2 ndc = uv * 2.0 - 1.0;
                #if defined(UNITY_REVERSED_Z)
                    rawDepth = 1.0 - rawDepth;
                #endif
                rawDepth = rawDepth * 2.0 - 1.0;
                float4 view = mul(unity_CameraInvProjection, float4(ndc, rawDepth, 1.0));
                return mul(unity_CameraToWorld, float4(view.xyz / view.w, 1.0)).xyz;
            }

            bool waterUvInside(float2 uv, float margin)
            {
                return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
            }

            bool waterRawDepthValid(float rawDepth)
            {
                #if defined(UNITY_REVERSED_Z)
                    return rawDepth > 0.000001 && rawDepth <= 1.0;
                #else
                    return rawDepth >= 0.0 && rawDepth < 0.999999;
                #endif
            }

            // Scene colour captured after opaques: source 2 = Built-in named GrabPass, otherwise the URP
            // camera opaque texture. Neither has mips, so an explicit LOD keeps the branch gradient-free.
            float3 ashfoxWaterSceneSample(float2 screenUv, float sceneSource)
            {
                if (sceneSource > 1.5) {
                    float2 grabUv = screenUv;
            #if UNITY_UV_STARTS_AT_TOP
                    if (_ProjectionParams.x > 0.0) grabUv.y = 1.0 - grabUv.y;
            #endif
                    return tex2Dlod(_AshfoxWaterGrab, float4(grabUv, 0.0, 0.0)).rgb;
                }
                return tex2Dlod(_CameraOpaqueTexture, float4(screenUv, 0.0, 0.0)).rgb;
            }

            float3 waterNormal(v2f i, float3 surfN, float isVert, float fallMask, float2 worldXZ,
                float fallUvY, float gravStretch, float t, out float3 tangN, out float distNormFade)
            {
                float dist = distance(_WorldSpaceCameraPos, i.worldPos);
                float flowSpd = length(i.flow);
                float phaseRate = ASHFOX_FLOW_PHASE_RATE;
                float p0 = frac(t * phaseRate);
                float p1 = frac(p0 + 0.5);
                float pBlend = abs(p0 * 2.0 - 1.0);

                distNormFade = 1.0 - smoothstep(_ToksvigDistance, (_ToksvigDistance*5.0), dist);

                float2 fallFlowUv = float2(i.uv.x, (fallUvY / (0.85 + 0.22 * gravStretch)) / ASHFOX_WATER_UV_METRES);
                float2 baseUv = lerp(worldXZ / ASHFOX_WATER_UV_METRES, fallFlowUv, step(0.35, isVert));
                float2 flowOffset0 = i.flow * (p0 * 0.55);
                float2 flowOffset1 = i.flow * (p1 * 0.55);
                float waveAmp = max(_WaveHeight, 0.0) * (1.0 - fallMask * 0.35);
                float chopGain = clamp(_Choppiness / 0.35, 0.25, 2.5);
                float gain = (0.36 + 0.64 * distNormFade) * waveAmp * chopGain;

                if (gain <= 0.002) {
                  tangN = float3(0.0, 1.0, 0.0);
                } else if (flowSpd < 0.04) {
                  tangN = sampleRipple(baseUv * 1.45 + float2(t * 0.015, -t * 0.011), gain);
                } else {
                  float3 nA = sampleRipple(baseUv * 1.45 - flowOffset0 + float2(t * 0.015, -t * 0.011), gain);
                  float3 nB = sampleRipple(baseUv * 1.85 - flowOffset1 + float2(-t * 0.013, t * 0.018) + float2(0.37, 0.61), gain);
                  tangN = normalize(lerp(nA, nB, pBlend));
                }

                float3 N = surfN;
                if (isVert < 0.35) {
                  float3 upRef = abs(surfN.z) < 0.95 ? float3(0.0, 0.0, 1.0) : float3(1.0, 0.0, 0.0);
                  float3 Tvec = normalize(cross(upRef, surfN));
                  float3 Bvec = cross(surfN, Tvec);
                  N = normalize(Tvec * tangN.x + surfN * tangN.y + Bvec * tangN.z);
                } else {
                  float3 rightVec = normalize(cross(float3(0.0, 1.0, 0.0), surfN));
                  float3 downVec = cross(surfN, rightVec);
                  N = normalize(surfN * tangN.y + rightVec * tangN.x * 0.55 + downVec * tangN.z * 0.55);
                }

                float rainMask = ashfoxWetSkyMask(i.vSkyExposure, uAshfoxRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fallMask) * (1.0 - isVert);
                if (rainMask > 0.001) {
                  float ripT = uAshfoxRippleTime > 0.0 ? uAshfoxRippleTime : _AshfoxWaterTime;
                  float3 rainRipN = ashfoxWetRippleNormal(worldXZ * 0.85, ripT, uAshfoxRainIntensity, float2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
                  N = normalize(lerp(N, rainRipN, clamp(rainMask * 0.48, 0.0, 0.48)));
                }
                return N;
            }

            // sceneSource: 0 = no captured scene colour (opaque bed-colour composite), 1 = URP camera
            // opaque texture, 2 = Built-in named GrabPass. Returns the final opaque pixel colour.
            float3 ashfoxWaterShade(v2f i, float sceneSource)
            {
                float t = _AshfoxWaterTime * max(_FlowSpeed, 0.0);
                float3 surfN = normalize(i.worldNormal);
                float isVert = 1.0 - abs(surfN.y);
                float3 viewVec = _WorldSpaceCameraPos - i.worldPos;
                float dist = length(viewVec);
                float3 V = viewVec / max(dist, 0.0001);
                float3 L = normalize(_SunDir.xyz);

                float crestMask = saturate(i.cascade.x);
                float fallMask = saturate(max(i.cascade.y, smoothstep(ASHFOX_FALL_VERT_MIN, ASHFOX_FALL_VERT_MAX, isVert)));
                float impactMask = saturate(i.cascade.z);
                float2 worldXZ = i.worldPos.xz;
                float fallUvY = i.uv.y * ASHFOX_WATER_UV_METRES;
                float gravStretch = sqrt(max(1.0 + 19.6 * max(fallUvY, 0.0), 1.0));
                float3 tangN;
                float distNormFade;
                float3 N = waterNormal(i, surfN, isVert, fallMask, worldXZ, fallUvY, gravStretch, t, tangN, distNormFade);
                float2 screenUv = i.screenPos.xy / max(i.screenPos.w, 0.0001);
                float2 safeRefrUv = screenUv;
                float depth = i.cascade.w;
                float3 bedWorldPos = i.worldPos - float3(0.0, depth, 0.0);
                if (_HasDepthTex > 0.5) {
                    float centerDepth = SAMPLE_DEPTH_TEXTURE(_CameraDepthTexture, screenUv);
                    float viewZ = -mul(UNITY_MATRIX_V, float4(i.worldPos, 1.0)).z;
                    bool centerValid = waterRawDepthValid(centerDepth);
                    float3 centerBed = centerValid ? waterScenePosition(screenUv, centerDepth) : i.worldPos;
                    float centerBedZ = -mul(UNITY_MATRIX_V, float4(centerBed, 1.0)).z;
                    depth = (centerValid && centerBedZ >= viewZ - 0.025) ? max(0.0, centerBedZ - viewZ) : 0.0;
                    float thickness = unity_OrthoParams.w > 0.5 ? depth : depth * dist / max(viewZ, 0.0001);
                    float3 waveDelta = N - surfN;
                    float3 refrNormal = isVert < 0.35
                        ? normalize(float3(waveDelta.x, max(abs(N.y), 0.15), waveDelta.z))
                        : tangN;
                    float2 offsetPx = ashfoxWaterRefractOffset(refrNormal, thickness, _Refraction * lerp(1.0, 0.75, fallMask), 24.0);
                    float2 refrUvRaw = screenUv + offsetPx / _ScreenParams.xy;
                    bool validRefr = false;
                    float3 refrBed = centerBed;
                    if (dot(offsetPx, offsetPx) > 0.0 && waterUvInside(refrUvRaw, 0.002)) {
                        float refrRawDepth = SAMPLE_DEPTH_TEXTURE(_CameraDepthTexture, refrUvRaw);
                        if (waterRawDepthValid(refrRawDepth)) {
                            refrBed = waterScenePosition(refrUvRaw, refrRawDepth);
                            float refrViewZ = -mul(UNITY_MATRIX_V, float4(refrBed, 1.0)).z;
                            validRefr = refrViewZ > 0.0 && refrViewZ < 1000000.0 && refrViewZ >= viewZ - 0.015;
                        }
                    }
                    safeRefrUv = validRefr ? refrUvRaw : screenUv;
                    bedWorldPos = validRefr ? refrBed : centerBed;
                }
                float2 opticalDepths = waterOpticalDepths(i.worldPos, bedWorldPos);
                float viewPathM = opticalDepths.x;
                float vertDepthM = opticalDepths.y;
                // Refract the captured scene into the body. Without a capture (URP camera opaque texture
                // unavailable; the runtime logs it once) the bed is an opaque lit scatter-albedo colour.
                float hasSceneColor = step(0.5, sceneSource);

                float uwClarity = saturate(_UnderwaterClarity);
                float marine = saturate(i.marine);
                float skyAccess = clamp(i.vSkyAccess, 0.03, 1.0);
                float rainOvercast = clamp(uAshfoxRainIntensity * 0.55 + uAshfoxSurfaceWetness * 0.15, 0.0, 0.65);
                float3 sunIrrad = ashfoxSunIrradiance(_SunColor.rgb, L.y) * skyAccess * (1.0 - rainOvercast * 0.65);
                float3 ambientIrrad = lerp(_HorizonColor.rgb, _SkyColor.rgb, 0.5) * skyAccess * (1.0 - rainOvercast * 0.35);
                float3 extinction = lerp(_ShoreExtinction.rgb, _Extinction.rgb, marine);
                float sinSunSq = max(1.0 - max(L.y, 0.0) * max(L.y, 0.0), 0.0);
                float sunPathM = vertDepthM / sqrt(max(1.0 - sinSunSq * 0.5627813, 0.06));
                float3 transmit = ashfoxWaterTransmittance(extinction, viewPathM, sunPathM);
                float3 inScatter = ashfoxWaterSingleScatter(_ScatterAlbedo.rgb, sunIrrad * saturate(L.y), ambientIrrad);
                float3 sceneBed = hasSceneColor > 0.5 ? ashfoxWaterSceneSample(safeRefrUv, sceneSource) : inScatter;
                float3 body = ashfoxBeerLambertBody(sceneBed, inScatter, transmit);

                float fresnel = ashfoxSchlickFresnel(dot(N, V), _FresnelF0, _FresnelMax);
                float vSkyAccess = i.vSkyAccess;
                float reflAccess = ashfoxWaterReflectionAccess(vSkyAccess);
                float reflWeight = fresnel * reflAccess;

                float clearSkyGate = (1.0 - smoothstep(0.55, 0.80, saturate(_CloudCoverage))) * (1.0 - rainOvercast * 0.85);
                float causticDistFade = ashfoxWaterCausticDistanceFade(dist);
                float causticGain = max(_CausticsStrength, 0.0) / ASHFOX_DEFAULT_CAUSTICS_STRENGTH;
                if (vertDepthM > 0.0 && L.y > 0.0 && causticDistFade > 0.0 && clearSkyGate > 0.002 && fallMask < 0.999 && reflWeight < 0.92) {
                    float3 causticRgb = transmit * sunIrrad;
                    float causticVis = max(causticRgb.r, max(causticRgb.g, causticRgb.b)) * (1.0 - reflWeight) * clearSkyGate * (1.0 - fallMask) * causticGain * saturate(L.y) * causticDistFade;
                    if (causticVis > 0.002) {
                        float causticOct = dist > 8.0 ? min(_WaterCausticOctaves, 1.0) : _WaterCausticOctaves;
                        float3 rawCaustics = ashfoxWaterSunCaustics(bedWorldPos, i.worldPos.y, L, t, causticGain, extinction, causticOct);
                        body += waterBedCausticLight(rawCaustics, sunIrrad, extinction, viewPathM) * (clearSkyGate * (1.0 - fallMask) * causticDistFade * smoothstep(0.002, 0.012, causticVis));
                    }
                }
                float sssWeight = clamp(i.waveCrest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2) * (0.35 + 0.65 * saturate(_Clarity));
                body += ashfoxWaterSss(V, L, sunIrrad, float3(ASHFOX_WATER_SSS_TINT_RGB), sssWeight);

                float3 reflDir = reflect(-V, N);
                reflDir.y = max(reflDir.y, 0.03);
                // Pure sky horizon-to-zenith env miss (zero duplicate sun lobe; GGX sun specular added once below).
                float3 skyReflCol = lerp(_HorizonColor.rgb, _SkyColor.rgb, pow(clamp(reflDir.y, 0.0, 1.0), 0.55));
                if (_HasExternalSsr > 0.5) {
                    float4 ssrSample = tex2Dlod(_SsrColorMap, float4(screenUv, 0.0, 0.0));
                    skyReflCol = lerp(skyReflCol, ssrSample.rgb, saturate(ssrSample.a * _SsrWeight));
                }
                float3 reflCol = skyReflCol * reflAccess;
                float surfaceAlpha = ashfoxWaterSurfaceAlpha(transmit, reflWeight, _MinAlpha);
                float3 col = ashfoxWaterComposite(body, reflCol, transmit, reflWeight, surfaceAlpha, hasSceneColor);
                float spec = ashfoxGgxToksvigSpec(N, V, L, _Roughness, dist, float2(_ToksvigDistance, _ToksvigGain));
                col += sunIrrad * spec * fresnel;
                float foamBandM = max(_FoamBand > 0.001 ? _FoamBand : ASHFOX_CONTACT_FOAM_DEPTH_M, 0.02);
                float2 flowUv = lerp(
                  worldXZ - i.flow * (t * 0.55),
                  float2(i.uv.x * ASHFOX_WATER_UV_METRES * 1.35, fallUvY / (0.85 + 0.25 * gravStretch) - t * 2.15),
                  fallMask
                );
                float foamCrest = saturate(max(crestMask, max(fallMask * 0.75, impactMask)));
                float foam = ashfoxWaterFoam(vertDepthM, flowUv, t, foamCrest, _FoamStyle, _FoamStrength, foamBandM, _FoamPersistence) * (0.35 + 0.65 * distNormFade);
                float foamMix = clamp(foam * 0.68, 0.0, 0.68);
                float3 foamCol = float3(ASHFOX_FOAM_RGB) * ashfoxWaterIrradiance(ambientIrrad, sunIrrad, max(dot(surfN, L), L.y * fallMask));
                col = lerp(col, foamCol, foamMix);
                float cascadeSheetAlpha = clamp(lerp(ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX, foam), ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX);
                float alpha = ashfoxWaterCompositeAlpha(lerp(max(surfaceAlpha, foam * 0.52), cascadeSheetAlpha, fallMask), hasSceneColor);
                col = lerp(col, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                if (_UnderwaterFactor > 0.0) {
                    float cosThetaI = max(0.0, dot(-V, N));
                    float winMask = smoothstep(ASHFOX_SNELL_CRIT_MIN, ASHFOX_SNELL_CRIT_MAX, cosThetaI);
                    float3 refrAirDir = dot(-V, -N) < -ASHFOX_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(float3(-V.x, 0.05, -V.z));
                    float3 winSky = ashfoxWaterSkyFallback(refrAirDir, L, _HorizonColor.rgb, _SkyColor.rgb, _SunColor.rgb);
                    float3 tirCol = float3(ASHFOX_UW_TINT_RGB) * 0.62 + body * 0.45;
                    float godRayGain = _GodRayStrength / ASHFOX_DEFAULT_GOD_RAY_STRENGTH;
                    float uwRays = waterUnderwaterRays(worldXZ, t, L.y, clearSkyGate * (1.0 - fallMask), godRayGain);
                    float3 uwSurfCol = lerp(tirCol, winSky, winMask) + float3(ASHFOX_UW_TINT_RGB) * sunIrrad * uwRays * (0.35 + 0.65 * winMask);
                    float3 uwAtten = exp(-dist * float3(ASHFOX_UW_EXT_RGB) * lerp(1.4, 0.6, uwClarity));
                    float3 uwFinal = lerp(float3(ASHFOX_UW_TINT_RGB), uwSurfCol, uwAtten);
                    col = lerp(col, uwFinal, _UnderwaterFactor);
                    alpha = lerp(alpha, lerp(0.94, 0.52, winMask), _UnderwaterFactor);
                }

                col = softShoulderCap(col, ASHFOX_BLOOM_SAFE_MAX_LUM);
                if (alpha < 0.999) {
                    float3 sceneBehind = hasSceneColor > 0.5 ? ashfoxWaterSceneSample(screenUv, sceneSource) : sceneBed;
                    col = ashfoxWaterSceneComposite(col, sceneBehind, alpha);
                }
                return col;
            }

            float4 fragUrp(v2f i) : SV_Target { return float4(ashfoxWaterShade(i, step(0.5, _HasOpaqueTex)), 1.0); }
            float4 fragBuiltin(v2f i) : SV_Target { return float4(ashfoxWaterShade(i, 2.0), 1.0); }
            ENDHLSL

    // One opaque forward pass per SubShader, queued after opaques so the scene colour excludes water.
    // URP samples the camera opaque texture (the runtime requests it per camera); Built-in captures the
    // scene once per frame through the named GrabPass before the first water surface draws.
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "Queue"="Transparent" "RenderType"="Transparent" }

        Pass
        {
            Name "AshfoxWater"
            Tags { "LightMode"="UniversalForward" }
            Blend Off
            ZWrite On
            Cull Off
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment fragUrp
            #pragma multi_compile_instancing
            ENDHLSL
        }
        Pass
        {
            Name "DepthNormals"
            Tags { "LightMode"="DepthNormals" }
            ZWrite On
            AlphaToMask Off
            Cull Off
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex vert
            #pragma fragment Receiver
            #pragma multi_compile_instancing
            float4 Receiver(v2f i) : SV_Target
            {
                float3 surfN = normalize(i.worldNormal);
                float vertical = 1.0 - abs(surfN.y);
                float fall = saturate(max(i.cascade.y, smoothstep(ASHFOX_FALL_VERT_MIN, ASHFOX_FALL_VERT_MAX, vertical)));
                float y = i.uv.y * ASHFOX_WATER_UV_METRES;
                float stretch = sqrt(max(1.0 + 19.6 * max(y, 0.0), 1.0));
                float3 ripple;
                float fade;
                float3 n = waterNormal(i, surfN, vertical, fall, i.worldPos.xz, y, stretch,
                    _AshfoxWaterTime * max(_FlowSpeed, 0.0), ripple, fade);
                return float4(n, saturate(clamp(_Roughness, 0.04, 0.08)));
            }
            ENDHLSL
        }
    }

    SubShader
    {
        Tags { "Queue"="Transparent" "RenderType"="Transparent" }

        GrabPass { "_AshfoxWaterGrab" }

        Pass
        {
            Name "AshfoxWater"
            Blend Off
            ZWrite On
            Cull Off
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment fragBuiltin
            #pragma multi_compile_instancing
            ENDHLSL
        }
    }
}
