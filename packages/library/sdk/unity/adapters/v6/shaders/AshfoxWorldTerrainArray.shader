Shader "Ashfox/WorldTerrainArray"
{
    Properties
    {
        _BaseArr ("Base Texture2DArray", 2DArray) = "" {}
        _OrmhArr ("ORMH Texture2DArray", 2DArray) = "" {}
        _NormArr ("Normal Texture2DArray", 2DArray) = "" {}
        _AoLut ("AO LUT", 2D) = "white" {}
        _PomScale ("POM Height Scale", Range(0, 0.1)) = 0.035
        _PomFadeStart ("POM Fade Start", Float) = 5.0
        _PomFadeEnd ("POM Fade End", Float) = 10.0
        _UvScale ("UV Scale", Float) = 0.00390625
        _MacroScales ("Macro Scales (24m, 96m)", Vector) = (24.0, 96.0, 0.0, 0.0)
        _AshfoxHasSkyExposure ("Has Sky Exposure", Float) = 0
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" }
        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #pragma target 4.5
            #pragma multi_compile_instancing
            #include "UnityCG.cginc"
            // @ashfox:tuning

            UNITY_DECLARE_TEX2DARRAY(_BaseArr);
            UNITY_DECLARE_TEX2DARRAY(_OrmhArr);
            UNITY_DECLARE_TEX2DARRAY(_NormArr);
            sampler2D _AoLut;

            CBUFFER_START(UnityPerMaterial)
                float _PomScale;
                float _PomFadeStart;
                float _PomFadeEnd;
                float _UvScale;
                float4 _MacroScales;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            float _AshfoxPomEnable;
            float _AshfoxCameraSubterranean;
            float _AshfoxSubOpeningCount;
            float4 _AshfoxSubOpenings[32];
            float _AshfoxSubZoneCount;
            float4 _AshfoxSubZonesXZ[16];
            float4 _AshfoxSubZonesY[16];
            float4 _AshfoxSunDir;
            float4 _AshfoxZenithColor;
            float4 _AshfoxHorizonColor;
            float _AshfoxAerialNear;
            float _AshfoxAerialMid;
            float _AshfoxAerialFar;
            sampler2D _AshfoxShoreMap;
            float4 _AshfoxShoreBounds;
            float4 _AshfoxShoreRange;
            float uAshfoxRainIntensity;
            float uAshfoxSurfaceWetness;
            float uAshfoxPuddleCoverage;
            float uAshfoxRippleTime;
            float uAshfoxReflectionTier;

            float ashfoxComputeSubSkyAccess(float3 wp)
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

            // @ashfox:generated-start surface
            // Generated from packages/library/sdk/shader-core/surface.core.glsl (hlsl); do not edit.
            // Pure world surface kernels. Tuning arguments are projected from the spec by the emitter.
            uint ashfoxBlockHash(int3 cell) {
              uint h = uint(ashfoxHash21(float2(float(cell.x), float(cell.z))) * 65536.0);
              h = h ^ (uint(cell.x) * 73856093u);
              h = h ^ (uint(cell.y) * 19349663u);
              h = h ^ (uint(cell.z) * 83492791u);
              h = (h ^ (h >> 16u)) * 2146121005u;
              h = (h ^ (h >> 15u)) * 2221713035u;
              return h ^ (h >> 16u);
            }

            // Mask bits: 1 = quarter turns, 2 = mirror, 4 = offset. Pivot is zero for derivatives.
            float2 ashfoxUvLinear(float2 uv, uint hash, uint mask, float pivot) {
              uint turn = hash & 3u;
              float2 result = uv;
              if ((mask & 1u) != 0u) {
                if (turn == 1u) { result = float2(pivot - uv.y, uv.x); }
                if (turn == 2u) { result = float2(pivot - uv.x, pivot - uv.y); }
                if (turn == 3u) { result = float2(uv.y, pivot - uv.x); }
              }
              if ((mask & 2u) != 0u && (hash & 4u) != 0u) {
                result.x = pivot - result.x;
              }
              return result;
            }

            float2 ashfoxStochasticUv(float2 uv, uint hash, uint mask) {
              float2 result = ashfoxUvLinear(uv, hash, mask, 1.0);
              if ((mask & 4u) != 0u) {
                result += float2(float((hash >> 8u) & 255u), float((hash >> 16u) & 255u)) / 256.0;
              }
              return result;
            }

            // Return the transformed UV and the two transformed, unwrapped texture gradients.
            float2 ashfoxStochasticUvGrad(float2 uv, float2 dx, float2 dy, uint hash, uint mask, out float2 gradX, out float2 gradY) {
              gradX = ashfoxUvLinear(dx, hash, mask, 0.0);
              gradY = ashfoxUvLinear(dy, hash, mask, 0.0);
              return ashfoxStochasticUv(uv, hash, mask);
            }

            float ashfoxSurfaceMacroSignal(float3 worldPos, float2 macroScales) {
              float nearNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
              float farNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.y, 1.0) + float2(17.3, 9.1)) * 2.0 - 1.0;
              return clamp(0.65 * nearNoise + 0.35 * farNoise, -1.0, 1.0);
            }

            // Components: relative albedo value, hue shift, relative roughness.
            float3 ashfoxMacroVariation(float3 worldPos) {
              float signal = ashfoxSurfaceMacroSignal(worldPos, float2(24.0, 96.0));
              return signal * float3(0.07, 0.03, -0.06);
            }

            float ashfoxEdgeBand(float distanceM, float widthM) {
              return 1.0 - smoothstep(0.0, widthM, max(0.0, distanceM));
            }

            // Edges ordered -U, +U, -V, +V; kinds 0=none, 1=exposed, 2=contact, 3=ground.
            // Only exposed edges bevel. Return tangent-plane tilt XY and highlight weight Z.
            float3 ashfoxEdgeBevel(float4 edgeDist, uint4 edgeKind) {
              float widthM = 0.035;
              float4 band = float4(
                edgeKind.x == 1u ? ashfoxEdgeBand(edgeDist.x, widthM) : 0.0,
                edgeKind.y == 1u ? ashfoxEdgeBand(edgeDist.y, widthM) : 0.0,
                edgeKind.z == 1u ? ashfoxEdgeBand(edgeDist.z, widthM) : 0.0,
                edgeKind.w == 1u ? ashfoxEdgeBand(edgeDist.w, widthM) : 0.0);
              float2 tilt = float2(band.y - band.x, band.w - band.z);
              return float3(tilt, max(max(band.x, band.y), max(band.z, band.w)) * 0.2);
            }

            float ashfoxContactBand(float distanceM, uint kind) {
              return kind >= 2u ? ashfoxEdgeBand(distanceM, 0.08) : 0.0;
            }

            float ashfoxWeatherGradient(float heightM, float extentM, float falloff) {
              return exp(-max(0.0, heightM) * falloff / extentM);
            }

            // Weights in moss, grime, damp, dust order. Contact and ground height are independent.
            float4 ashfoxWeatherMask(float4 edgeDist, uint4 edgeKind, float heightAboveGround, float skyExposure) {
              float contact = max(max(ashfoxContactBand(edgeDist.x, edgeKind.x), ashfoxContactBand(edgeDist.y, edgeKind.y)),
                max(ashfoxContactBand(edgeDist.z, edgeKind.z), ashfoxContactBand(edgeDist.w, edgeKind.w)));
              float sky = clamp(skyExposure, 0.0, 1.0);
              float moss = ashfoxWeatherGradient(heightAboveGround, 0.8, 2.0);
              float grime = ashfoxWeatherGradient(heightAboveGround, 1.2, 1.5);
              float damp = ashfoxWeatherGradient(heightAboveGround, 0.6, 2.0);
              float dust = ashfoxWeatherGradient(heightAboveGround, 2.0, 1.0);
              return float4(max(contact, moss) * (1.0 - sky), max(contact, grime), max(contact, damp) * (1.0 - sky), dust * sky);
            }

            // Tangent-plane detail in xy, micro-roughness in z. Both come from the same value-noise cell.
            float3 ashfoxDetailSurface(float3 worldPos, float classAmp, float detailScale) {
              float2 p = (worldPos.xz + worldPos.y * float2(0.37, 0.61)) / detailScale;
              float2 cell = floor(p);
              float2 f = frac(p);
              float2 u = f * f * (3.0 - 2.0 * f);
              // Convert the cubic derivative to a slope over one fifth of a noise cell.
              float2 slope = 1.2 * f * (1.0 - f);
              float a = ashfoxHash21(cell);
              float b = ashfoxHash21(cell + float2(1.0, 0.0));
              float c = ashfoxHash21(cell + float2(0.0, 1.0));
              float d = ashfoxHash21(cell + float2(1.0, 1.0));
              float2 gradient = slope * float2(lerp(b - a, d - c, u.y), lerp(c - a, d - b, u.x));
              float value = lerp(lerp(a, b, u.x), lerp(c, d, u.x), u.y);
              return float3(gradient * clamp(classAmp, 0.0, 0.12), (value * 2.0 - 1.0) * classAmp);
            }
            // @ashfox:generated-end surface

            // @ashfox:generated-start terrainPom
            // Generated from packages/library/sdk/shader-core/terrainPom.core.glsl (hlsl); do not edit.
            // Vertex-hoisted terrain macro signal; the surface kernel owns the noise and mixing.
            float ashfoxMacroValue(float3 worldPos, float2 macroScales) {
              return ashfoxSurfaceMacroSignal(worldPos, macroScales);
            }

            float ashfoxPomShadowStep(float sampleHeight, float rayHeight, float t) {
              return (sampleHeight - rayHeight) * 2.0 / t;
            }

            float ashfoxPomTransmissionFloor() {
              return 0.4;
            }

            float ashfoxPomTransmission(float obstruction, float fade, float nDotL) {
              if (nDotL <= 0.0) return 1.0;
              return lerp(1.0, clamp(1.0 - obstruction, ashfoxPomTransmissionFloor(), 1.0), fade);
            }

            float ashfoxPomDepth(float depthM, float nDotV) {
              return depthM * smoothstep(0.10, 0.35, nDotV);
            }

            // Preserve the complete outer texel, then ease into relief across the next.
            float ashfoxPomEdgeFade(float3 cell, float3 faceNormal, float tileSize) {
              float3 localPos = frac(cell);
              float3 edge = min(localPos, 1.0 - localPos);
              edge = lerp(edge, float3(0.5, 0.5, 0.5), step(float3(0.9999, 0.9999, 0.9999), abs(faceNormal)));
              return smoothstep(1.0, 2.0, min(edge.x, min(edge.y, edge.z)) * tileSize);
            }

            float2 ashfoxPomClamp(float2 origin, float2 offsetUv, float depth, float4 bounds) {
              float2 limitUv = float2(depth, depth);
              return clamp(origin + offsetUv, max(origin - limitUv, bounds.xy), min(origin + limitUv, bounds.zw));
            }

            float ashfoxPomAo(float ao) {
              return lerp(1.0, ao, 0.55);
            }
            // @ashfox:generated-end terrainPom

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

            // Terrain-array mid/far scatter palette (Godot 4, Unity 6) with the sun Mie lobe.
            float3 ashfoxAerialTerrainScatter(float3 zenith, float3 horizon, float3 fogColor, float3 sunColor, float sunDot, float farMix) {
              float3 midSteel = lerp(zenith * 1.12, lerp(float3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
              float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
              return lerp(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
            }
            // @ashfox:generated-end aerial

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

            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float2 uv2 : TEXCOORD2;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float3 tView : TEXCOORD2;
                float vAshfoxMacroVal : TEXCOORD3;
                float vSkyAccess : TEXCOORD4;
                float camDist : TEXCOORD5;
                float4 vAshfoxAerial : TEXCOORD6;
                float3 worldPos : TEXCOORD7;
                float3 worldNorm : TEXCOORD8;
                float vSkyExposure : TEXCOORD9;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.uv * _UvScale;
                o.uv1 = v.uv1;
                float3 worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = normalize(UnityObjectToWorldNormal(v.normal));
                float3 absN = abs(wn);
                float3 wt;
                float3 wb;
                if (absN.y >= absN.x && absN.y >= absN.z)
                {
                    wt = float3(1.0, 0.0, 0.0);
                    wb = float3(0.0, 0.0, 1.0);
                }
                else if (absN.x >= absN.z)
                {
                    wt = float3(0.0, 0.0, wn.x >= 0.0 ? -1.0 : 1.0);
                    wb = float3(0.0, -1.0, 0.0);
                }
                else
                {
                    wt = float3(wn.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
                    wb = float3(0.0, -1.0, 0.0);
                }
                float3 camVec = _WorldSpaceCameraPos - worldPos;
                float dist = length(camVec);
                o.camDist = dist;
                float3 wv = camVec / max(dist, 0.0001);
                o.tView = float3(dot(wv, wt), dot(wv, wb), max(abs(dot(wv, wn)), 0.25));
                o.vAshfoxMacroVal = ashfoxMacroValue(worldPos, _MacroScales.xy);
                float skyAccess = ashfoxComputeSubSkyAccess(worldPos);
                o.vSkyAccess = skyAccess;
                o.worldPos = worldPos;
                o.worldNorm = wn;
                o.vSkyExposure = _AshfoxHasSkyExposure > 0.5 && v.uv2.x >= 0.0 ? saturate(v.uv2.x) : 1.0;

                float nearM = _AshfoxAerialNear > 0.5 ? _AshfoxAerialNear : 36.0;
                float midM = _AshfoxAerialMid > 0.5 ? _AshfoxAerialMid : 210.0;
                float farM = _AshfoxAerialFar > 0.5 ? _AshfoxAerialFar : 860.0;
                float fgClear = smoothstep(nearM, midM, dist);
                float farMix = smoothstep(midM, farM, dist);
                float fogDen = abs(unity_FogParams.x) * 0.8325546;
                float rayleighT = clamp(1.0 - exp(-max(dist - nearM, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 scatterCol = ashfoxAerialTerrainScatter(_AshfoxZenithColor.rgb, _AshfoxHorizonColor.rgb, unity_FogColor.rgb, float3(1.0, 0.96, 0.88), max(dot(-wv, sunDir), 0.0), farMix);
                float subMix = ashfoxAerialSubMix(skyAccess, _AshfoxCameraSubterranean);
                scatterCol = ashfoxAerialSubShadow(scatterCol, subMix);
                float fogFactor = unity_FogParams.x * dist;
                float expFog = 1.0 - exp2(-(fogFactor * fogFactor));
                float subFog = subMix * smoothstep(8.0, 52.0, dist);
                o.vAshfoxAerial = float4(scatterCol, clamp(max(max(rayleighT, expFog), subFog), 0.0, 0.96));
                return o;
            }

            float2 ashfoxPomArrUv(float2 baseUv, float3 tView, float dist, float layer)
            {
                float fade = 1.0 - smoothstep(_PomFadeStart, _PomFadeEnd, dist);
                if (_AshfoxPomEnable < 0.5 || fade <= 0.002) return baseUv;
                float layers = lerp(2.0, 3.0, 1.0 - saturate(abs(tView.z)));
                float layerDepth = 1.0 / layers;
                float curLayer = 0.0;
                float2 deltaUv = ((tView.xy / tView.z) * (_PomScale * fade)) / layers;
                float2 curUv = baseUv;
                float curH = 1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(curUv, layer), 0.0).a;
                for (int k = 0; k < 3; k++)
                {
                    if ((float)k >= layers || curLayer >= curH) break;
                    curUv -= deltaUv;
                    curLayer += layerDepth;
                    curH = 1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(curUv, layer), 0.0).a;
                }
                float2 prevUv = curUv + deltaUv;
                float afterH = curH - curLayer;
                float beforeH = (1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(prevUv, layer), 0.0).a) - (curLayer - layerDepth);
                float denom = beforeH - afterH;
                float w = saturate(-afterH / max(denom, 0.0001));
                return baseUv + clamp(lerp(curUv, prevUv, w) - baseUv, float2(-0.02, -0.02), float2(0.02, 0.02));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 255.0);
                float dist = i.camDist;
                bool farTier = dist > ASHFOX_POM_MID_TIER_MAX_M;
                float2 sampleUv = (_AshfoxPomEnable > 0.5 && dist <= _PomFadeEnd) ? ashfoxPomArrUv(i.uv, i.tView, dist, layer) : i.uv;
                fixed4 col = _BaseArr.Sample(sampler_BaseArr, float3(sampleUv, layer));
                float4 ormh = _OrmhArr.Sample(sampler_OrmhArr, float3(sampleUv, layer));
                if (!farTier)
                {
                    float3 mapN = _NormArr.Sample(sampler_NormArr, float3(sampleUv, layer)).xyz * 2.0 - 1.0;
                    col.rgb *= saturate(0.85 + 0.15 * mapN.z);
                }
                float macro = i.vAshfoxMacroVal;
                float3 macroTint = lerp(float3(0.97, 0.99, 1.02), float3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
                float skyAo = tex2D(_AoLut, float2(i.uv1.x, 0.5)).r * lerp(1.0, ormh.r, 0.55);
                col.rgb *= (1.0 + 0.07 * macro) * macroTint * lerp(0.55, 1.0, skyAo) * i.vSkyAccess;
                if (uAshfoxSurfaceWetness > 0.0 || _AshfoxShoreRange.z > 0.5)
                {
                    float3 wetN = normalize(i.worldNorm);
                    float upFacing = clamp(wetN.y, -1.0, 1.0);
                    float rainWet = ashfoxWetSkyMask(i.vSkyExposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
                    float shoreWet = 0.0;
                    if (_AshfoxShoreRange.z > 0.5)
                    {
                        float2 shoreUv = (i.worldPos.xz - _AshfoxShoreBounds.xy) * _AshfoxShoreBounds.zw;
                        if (shoreUv.x >= 0.0 && shoreUv.x <= 1.0 && shoreUv.y >= 0.0 && shoreUv.y <= 1.0)
                        {
                            float4 shoreTex = tex2Dlod(_AshfoxShoreMap, float4(shoreUv, 0.0, 0.0));
                            float localWaterY = _AshfoxShoreRange.x + ((shoreTex.r * 65280.0 + shoreTex.g * 255.0) / 65535.0) * _AshfoxShoreRange.y;
                            shoreWet = ashfoxWetShoreMask(i.worldPos.y, localWaterY, shoreTex.b, upFacing, i.vSkyExposure, ASHFOX_WET_DRY_CUTOFF);
                        }
                    }
                    float wetMask = max(rainWet, shoreWet);
                    float cavity = 0.65 * ashfoxValueNoise(i.worldPos.xz * 0.22) + 0.35 * ashfoxValueNoise(i.worldPos.xz * 0.78);
                    float puddleMask = ashfoxWetPuddleMask(rainWet, uAshfoxPuddleCoverage, cavity, upFacing);
                    if (wetMask > 0.0 || puddleMask > 0.0)
                    {
                        float wetRough = clamp(ormh.g * (1.0 - 0.06 * macro), 0.08, 0.98);
                        float porosity = (1.0 - ormh.b) * clamp(wetRough, 0.15, 1.0);
                        ashfoxApplyWetnessPbr(
                            col.rgb,
                            wetRough,
                            wetN,
                            wetMask,
                            puddleMask,
                            porosity,
                            float4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
                        );
                        if (puddleMask > 0.001 && uAshfoxRainIntensity > 0.001)
                        {
                            float3 ripN = ashfoxWetRippleNormal(i.worldPos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, float2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
                            wetN = normalize(lerp(wetN, ripN, saturate(puddleMask * 0.55)));
                        }
                        float3 wetV = normalize(_WorldSpaceCameraPos - i.worldPos);
                        float f1 = 1.0 - saturate(dot(wetN, wetV));
                        float f2 = f1 * f1;
                        float sheen = ashfoxWetVerticalSheen(rainWet, upFacing, f2 * f2, ASHFOX_WET_VERTICAL_SHEEN);
                        wetRough = clamp(wetRough - sheen * 0.25, ASHFOX_WET_MIN_ROUGHNESS, 1.0);
                        float wetSmooth = 1.0 - wetRough;
                        float a2 = max(wetRough * wetRough, 0.0064);
                        float3 sunDirW = dot(_AshfoxSunDir.xyz, _AshfoxSunDir.xyz) > 1e-6 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                        float ndh = saturate(dot(wetN, normalize(sunDirW + wetV)));
                        float dDenom = ndh * ndh * (a2 - 1.0) + 1.0;
                        float wetSpec = min(2.0, (a2 / max(3.14159265 * dDenom * dDenom, 0.0005)) * 0.14) * max(wetMask, puddleMask);
                        col.rgb += float3(1.0, 0.96, 0.88) * wetSpec;
                        if (uAshfoxReflectionTier > 0.5)
                        {
                            float3 reflDir = reflect(-wetV, wetN);
                            float3 envTint = lerp(_AshfoxHorizonColor.rgb, _AshfoxZenithColor.rgb, sqrt(saturate(reflDir.y)));
                            float reflW = saturate((puddleMask * (0.18 + 0.48 * f2) + sheen * 0.28) * (0.35 + 0.65 * wetSmooth));
                            col.rgb = lerp(col.rgb, envTint, reflW);
                        }
                    }
                }
                col.rgb = lerp(col.rgb, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return col;
            }
            ENDHLSL
        }
        Pass
        {
            Name "ShadowCaster"
            Tags { "LightMode"="ShadowCaster" }
            HLSLPROGRAM
            #pragma vertex vertShadow
            #pragma fragment fragShadow
            #pragma target 4.5
            #pragma multi_compile_shadowcaster
            #pragma multi_compile_instancing
            #include "UnityCG.cginc"

            CBUFFER_START(UnityPerMaterial)
                float _PomScale;
                float _PomFadeStart;
                float _PomFadeEnd;
                float _UvScale;
                float4 _MacroScales;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            struct v2fShadow
            {
                V2F_SHADOW_CASTER;
            };

            v2fShadow vertShadow(appdata_base v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2fShadow o;
                TRANSFER_SHADOW_CASTER_NORMALOFFSET(o)
                return o;
            }

            float4 fragShadow(v2fShadow i) : SV_Target
            {
                SHADOW_CASTER_FRAGMENT(i)
            }
            ENDHLSL
        }
    }
}
