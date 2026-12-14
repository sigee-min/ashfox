Shader "Ashfox/WorldWater"
{
    Properties
    {
        _RippleMap ("Ripple Normal Map", 2D) = "bump" {}
        _ReflectionTex ("Planar Reflection", 2D) = "black" {}
        _HasPlanarRefl ("Has Planar Reflection", Float) = 0
        _WaterPlaneY ("Water Plane Y", Float) = 0
        _UnderwaterFactor ("Underwater Factor", Range(0, 1)) = 0
        _FlowSpeed ("Flow Speed", Range(0, 10)) = 1.0
        _Clarity ("Clarity", Range(0, 1)) = 0.7
        _WaveHeight ("Wave Height", Range(0, 3)) = 1.0
        _Refraction ("Refraction", Range(0, 2)) = 0.5
        _FoamStrength ("Foam Strength", Range(0, 2)) = 0.65
        _CausticsStrength ("Caustics Strength", Range(0, 2)) = 0.45
        _GodRayStrength ("God Ray Strength", Range(0, 2)) = 0.35
        _UnderwaterClarity ("Underwater Clarity", Range(0, 1)) = 0.75
        _ShallowColor ("Shallow Scatter Tint", Color) = (1, 1, 1, 1)
        _DeepColor ("Deep Scatter Tint", Color) = (1, 1, 1, 1)
        _SunDir ("Sun Direction", Vector) = (0.45, 0.78, -0.42, 0)
        _SunColor ("Sun Color", Color) = (1, 0.96, 0.88, 1)
        _SkyColor ("Sky Color", Color) = (0.36, 0.58, 0.83, 1)
        _HorizonColor ("Horizon Color", Color) = (0.78, 0.87, 0.96, 1)
        _FogColor ("Fog Color", Color) = (0.81, 0.89, 0.97, 1)
        _FogDensity ("Fog Density", Float) = 0.0012
        _HasDepthTex ("Use Camera Depth", Float) = 0
        _HasOpaqueTex ("Use Camera Opaque Color", Float) = 0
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
            sampler2D _ReflectionTex;
            sampler2D _CameraDepthTexture;
            sampler2D _CameraOpaqueTexture;
            sampler2D _AshfoxWaterGrab;

            CBUFFER_START(UnityPerMaterial)
                float4 _RippleMap_ST;
                float _HasPlanarRefl;
                float _WaterPlaneY;
                float _UnderwaterFactor;
                float _FlowSpeed;
                float _Clarity;
                float _WaveHeight;
                float _Refraction;
                float _FoamStrength;
                float _CausticsStrength;
                float _GodRayStrength;
                float _UnderwaterClarity;
                float4 _ShallowColor;
                float4 _DeepColor;
                float4 _SunDir;
                float4 _SunColor;
                float4 _SkyColor;
                float4 _HorizonColor;
                float4 _FogColor;
                float _FogDensity;
                float _HasDepthTex;
                float _HasOpaqueTex;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            float _AshfoxWaterTime;
            float4x4 _AshfoxWaterReflVP;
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

            float ashfoxWaterSkyAccess(float3 wp)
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
                float2 uv0 : TEXCOORD0;
                float4 wave : TEXCOORD3;
                float4 motion : TEXCOORD4;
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
                float4 reflPos : TEXCOORD5;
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

            float3 ashfoxWaterNormal(float3 n, float2 p, float2 flow, float packedDepth, float2 cascadeMask, float3 motion, float seconds) {
              float3 dx = float3(1.0, 0.0, 0.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, float3(0.0, 1.0, 0.0));
              float3 dz = float3(0.0, 0.0, 1.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, float3(0.0, 0.0, 1.0));
              return normalize(n + (cross(dz, dx) - float3(0.0, 1.0, 0.0)) * n.y);
            }
            // @ashfox:generated-end waterMotion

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
            // @ashfox:generated-start waterOptics
            // Generated from packages/library/sdk/shader-core/waterOptics.core.glsl (hlsl); do not edit.
            // Physically based water optics: Beer-Lambert extinction, sun/sky irradiance, Schlick Fresnel, GGX + Toksvig.
            float3 ashfoxBeerLambert(float3 extinctionPerMeter, float depthMeters) {
              return exp(-extinctionPerMeter * max(depthMeters, 0.0));
            }

            // Per-channel Beer-Lambert transmittance over the view and refracted sun paths.
            float3 ashfoxWaterTransmittance(float3 rgbExtinction, float viewPathM, float sunPathM) {
              float3 ext = max(rgbExtinction, ((float3)(0.0)));
              return exp(-ext * (max(viewPathM, 0.0) + max(sunPathM, 0.0)));
            }

            // Single-scatter equilibrium radiance from scatter albedo and sun/sky irradiance.
            float3 ashfoxWaterSingleScatter(float3 scatterAlbedo, float3 sunIrradiance, float3 skyIrradiance) {
              return max(scatterAlbedo, ((float3)(0.0))) * (max(skyIrradiance, ((float3)(0.0))) + max(sunIrradiance, ((float3)(0.0))));
            }

            float ashfoxSchlickFresnel(float cosTheta, float f0, float fresnelMax) {
              float m = 1.0 - saturate(cosTheta);
              float m2 = m * m;
              return min(f0 + (1.0 - f0) * m2 * m2 * m, fresnelMax);
            }

            float ashfoxGgxToksvigSpec(float3 n, float3 v, float3 l, float roughness, float viewDistMeters, float2 toksvigDistGain) {
              float fade = saturate(viewDistMeters / max(toksvigDistGain.x, 0.001));
              float rough = saturate(roughness + toksvigDistGain.y * fade);
              float a = max(rough * rough, 0.002);
              float nl = dot(n, l);
              float nv = dot(n, v);
              float3 hv = v + l;
              float hh = dot(hv, hv);
              if (nl <= 0.0 || nv <= 0.0 || hh <= 0.000001) {
                return 0.0;
              }
              float nh = saturate(dot(n, hv) / sqrt(hh));
              nl = min(nl, 1.0);
              nv = max(min(nv, 1.0), 0.0001);
              float a2 = a * a;
              float d = nh * nh * (a2 - 1.0) + 1.0;
              float k = a * 0.5;
              float vis = 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
              return a2 / (3.14159265 * d * d) * vis * nl;
            }

            float3 softShoulderCap(float3 col, float cap) {
              float lum = max(dot(col, float3(0.2126, 0.7152, 0.0722)), 0.0001);
              float knee = 0.78;
              if (lum <= knee) {
                return col;
              }
              float excess = lum - knee;
              float span = cap - knee;
              float compressed = knee + span * (excess / (excess + span));
              return col * (compressed / lum);
            }

            float2 waterOpticalDepths(float3 surfaceWorld, float3 bedWorld) {
              float3 waterPath = bedWorld - surfaceWorld;
              return float2(sqrt(dot(waterPath, waterPath)), max(-waterPath.y, 0.0));
            }

            float3 waterBedCausticLight(float3 caustics, float3 sunIrrad, float3 extinction, float viewPathM) {
              return caustics * sunIrrad * ashfoxBeerLambert(extinction, viewPathM);
            }

            float3 ashfoxWaterSkyFallback(float3 dir, float3 sunDir, float3 horizonColor, float3 skyColor, float3 sunColor) {
              float h = clamp(dir.y, 0.0, 1.0);
              float3 skyCol = lerp(horizonColor, skyColor, pow(h, 0.55));
              float sunDot = max(dot(normalize(dir), sunDir), 0.0);
              return skyCol + sunColor * (pow(sunDot, 220.0) * 1.45 + pow(sunDot, 16.0) * 0.16);
            }

            float ashfoxWaterReflectionAccess(float skyAccess) {
              return smoothstep(0.25, 0.35, skyAccess);
            }

            // Solar irradiance reaching the water: fades through civil twilight and is exactly zero at night.
            float3 ashfoxSunIrradiance(float3 sunColor, float sunHeight) {
              return sunColor * smoothstep(-0.04, 0.25, sunHeight);
            }

            float3 ashfoxWaterIrradiance(float3 skyIrradiance, float3 sunIrradiance, float sunNdotL) {
              return skyIrradiance + sunIrradiance * saturate(sunNdotL);
            }

            float3 ashfoxWaterExtinction(float3 riverExtinction, float3 marineExtinction, float marine, float clarity01) {
              return lerp(riverExtinction, marineExtinction, saturate(marine)) * (1.35 - 0.85 * saturate(clarity01));
            }

            float3 ashfoxWaterInScatter(float3 shallowScatter, float3 deepScatter, float3 irradiance, float3 transmit) {
              return lerp(deepScatter, shallowScatter, saturate(transmit.y)) * irradiance;
            }

            float3 ashfoxBeerLambertBody(float3 background, float3 inScatter, float3 transmit) {
              return background * transmit + inScatter * (1.0 - transmit);
            }

            float3 ashfoxWaterSss(float3 v, float3 l, float3 sunIrradiance, float3 tint, float weight) {
              float3 lift = l + float3(0.0, 0.35, 0.0);
              float liftLen = max(sqrt(dot(lift, lift)), 0.0001);
              float core = saturate(dot(-v, l));
              float halo = saturate(dot(-v, lift) / liftLen);
              float phase = core * core * core * core * 0.68 + pow(halo, 2.5) * 0.32;
              return tint * sunIrradiance * (phase * max(weight, 0.0));
            }

            float ashfoxWaterSurfaceAlpha(float3 transmit, float reflectance, float minAlpha) {
              float opacity = 1.0 - dot(transmit, float3(0.2126, 0.7152, 0.0722));
              return clamp(opacity + saturate(reflectance) * (1.0 - opacity), minAlpha, 0.98);
            }

            // Final straight-alpha water colour. With a refracted scene colour (hasSceneColor = 1) the body
            // already carries the RGB Beer-Lambert transmission of the displaced background, so the surface
            // is written opaque and the transmission is applied exactly once. Without one, the undisplaced
            // framebuffer is attenuated by the blend and the body adds only its own in-scatter coverage.
            float3 ashfoxWaterComposite(float3 body, float3 reflection, float3 transmit, float reflectance, float surfaceAlpha, float hasSceneColor) {
              float f = saturate(reflectance);
              if (hasSceneColor > 0.5) {
                return lerp(body, reflection, f);
              }
              float bodyOpacity = 1.0 - dot(transmit, float3(0.2126, 0.7152, 0.0722));
              return (reflection * f + body * bodyOpacity * (1.0 - f)) / max(surfaceAlpha, 0.001);
            }

            float ashfoxWaterCompositeAlpha(float surfaceAlpha, float hasSceneColor) {
              if (hasSceneColor > 0.5) {
                return 1.0;
              }
              return surfaceAlpha;
            }

            // Opaque scene composite for a surface written with blending disabled. The shaded surface (its body
            // already carries the RGB Beer-Lambert transmission of the refracted bed) covers the coverage share
            // of the pixel; the undisplaced scene colour captured after opaques shows through the remainder.
            float3 ashfoxWaterSceneComposite(float3 surface, float3 scene, float coverage) {
              return lerp(scene, surface, saturate(coverage));
            }
            // @ashfox:generated-end waterOptics
            // @ashfox:generated-start waterSurface
            // Generated from packages/library/sdk/shader-core/waterSurface.core.glsl (hlsl); do not edit.
            // Water surface kernels: thickness-scaled refraction, sun-driven cellular caustics, and procedural foam.
            // Requires noise and waterOptics.

            // Screen-space refraction offset in pixels: grows with water thickness, clamped to maxPx, zero at contact.
            float2 ashfoxWaterRefractOffset(float3 normalTS, float thicknessM, float strength, float maxPx) {
              float t = max(thicknessM, 0.0);
              float s = max(strength, 0.0);
              float cap = max(maxPx, 0.0);
              if (t <= 0.0 || s <= 0.0 || cap <= 0.0) {
                return float2(0.0, 0.0);
              }
              float depthScale = 1.0 - exp(-t * 0.85);
              float2 raw = normalTS.xz * (depthScale * s * cap);
              float len = sqrt(dot(raw, raw));
              if (len > cap) {
                return raw * (cap / len);
              }
              return raw;
            }

            // Single-octave cellular Voronoi ridge pattern for sun-driven caustics.
            float ashfoxWaterCausticCell(float2 p, float time) {
              float2 cellBase = floor(p);
              float2 fracP = frac(p);
              float minDistSq = 4.0;
              for (int iy = 0; iy < 3; iy++) {
                for (int ix = 0; ix < 3; ix++) {
                  float2 offset = float2(float(ix) - 1.0, float(iy) - 1.0);
                  float2 cell = cellBase + offset;
                  float h1 = ashfoxHash21(cell);
                  float h2 = ashfoxHash21(cell + float2(37.2, 17.9));
                  float2 jitter = float2(sin(time * 0.9 + h1 * 6.2831853), cos(time * 0.8 + h2 * 6.2831853)) * 0.38;
                  float2 delta = offset + float2(0.5, 0.5) + jitter - fracP;
                  minDistSq = min(minDistSq, dot(delta, delta));
                }
              }
              return pow(saturate(sqrt(minDistSq) * 1.15), 3.2);
            }

            // Animated pattern in water-surface coordinates, also visible from below.
            float ashfoxWaterCausticPattern(float2 surfXZ, float time, float octaves) {
              float c0 = ashfoxWaterCausticCell(surfXZ * 0.85 + float2(time * 0.08, -time * 0.06), time);
              float pattern = c0;
              if (octaves >= 1.5) {
                float c1 = ashfoxWaterCausticCell(surfXZ * 1.65 + float2(-time * 0.11, time * 0.09) + float2(11.3, 7.1), time * 1.25);
                pattern = c0 * 0.62 + c1 * 0.38;
              }
              return pattern;
            }

            // Sun-driven bed caustics: Snell-projects bedWorld to surfaceY along refracted sunDir (n = 1.333),
            // evaluates 1 or 2 cellular octaves, and scales by sun N.L, daylight, and sun-path Beer-Lambert.
            float3 ashfoxWaterSunCausticsOctaves(float3 bedWorld, float surfaceY, float3 sunDir, float time, float strength, float3 rgbExtinction, float octaves) {
              float depthM = surfaceY - bedWorld.y;
              if (depthM <= 0.0 || strength <= 0.0 || sunDir.y <= 0.0) {
                return ((float3)(0.0));
              }
              float sunNdotL = saturate(sunDir.y);
              float daylight = smoothstep(0.0, 0.22, sunDir.y);
              float2 refrHoriz = sunDir.xz * 0.7501875;
              float refrY = sqrt(max(1.0 - dot(refrHoriz, refrHoriz), 0.06));
              float sunPathM = depthM / refrY;
              float2 surfXZ = bedWorld.xz + refrHoriz * sunPathM;
              float pattern = ashfoxWaterCausticPattern(surfXZ, time, octaves);
              float shoreFade = smoothstep(0.0, 0.06, depthM);
              float3 sunTransmit = ashfoxBeerLambert(max(rgbExtinction, ((float3)(0.0))), sunPathM);
              return sunTransmit * (pattern * strength * sunNdotL * daylight * shoreFade);
            }

            float3 ashfoxWaterSunCaustics(float3 bedWorld, float surfaceY, float3 sunDir, float time, float strength, float3 rgbExtinction) {
              return ashfoxWaterSunCausticsOctaves(bedWorld, surfaceY, sunDir, time, strength, rgbExtinction, 2.0);
            }

            // Procedural contact, flow-advected trail, and wave-crest foam; zero in open deep water away from crests.
            float ashfoxWaterFoam(float depthDiffM, float2 flowUv, float time, float crest, float style, float strength, float bandM, float persistenceS) {
              if (style < 0.5 || strength <= 0.0) {
                return 0.0;
              }
              float depth = max(depthDiffM, 0.0);
              float band = max(bandM, 0.02);
              float persist = clamp(persistenceS / 1.8, 0.25, 2.5);
              float drift = 1.0 / persist;
              float isSurf = smoothstep(1.0, 2.0, style) * (1.0 - smoothstep(2.0, 3.0, style));
              float isRapids = smoothstep(2.0, 3.0, style);
              float contactMask = 1.0 - smoothstep(0.0, band, depth);
              float trailMaxM = band * (1.0 + 0.65 * persist);
              float trailEnv = (1.0 - smoothstep(band * 0.2, trailMaxM, depth)) * smoothstep(0.0, band * 0.15, depth);
              float crestThresh = 0.48 - isSurf * 0.12 - isRapids * 0.16;
              float crestEnv = smoothstep(crestThresh, 0.92, saturate(crest));
              if (contactMask <= 0.0 && trailEnv <= 0.0 && crestEnv <= 0.0) {
                return 0.0;
              }
              float contactFoam = 0.0;
              float crestFoam = 0.0;
              if (contactMask > 0.0 || crestEnv > 0.0) {
                float n1 = ashfoxValueNoise(flowUv * 4.5 + float2(time * 0.26, -time * 0.19) * drift);
                if (contactMask > 0.0) {
                  float n2 = ashfoxValueNoise(flowUv * 11.0 - float2(time * 0.17, time * 0.14) * drift);
                  float innerEdge = 1.0 - smoothstep(0.0, band * 0.32, depth);
                  contactFoam = contactMask * smoothstep(0.38, 0.80, n1 * 0.55 + n2 * 0.45 + innerEdge * 0.42);
                }
                crestFoam = crestEnv * smoothstep(0.42, 0.78, n1) * (0.45 + isSurf * 0.45 + isRapids * 0.55);
              }
              float trailFoam = 0.0;
              if (trailEnv > 0.0) {
                float trailN = ashfoxValueNoise(flowUv * 7.5 - float2(time * 0.45, time * 0.28));
                float trailThresh = 0.56 - 0.08 * clamp(persist - 1.0, 0.0, 1.5);
                trailFoam = trailEnv * smoothstep(trailThresh, 0.88, trailN) * (0.45 + 0.35 * isRapids + 0.20 * isSurf);
              }
              float combined = max(max(contactFoam * (1.0 + isSurf * 0.30), trailFoam), crestFoam);
              return saturate(combined * strength);
            }

            float waterUnderwaterRays(float2 surfaceXZ, float time, float sunY, float clearSkyGate, float strength) {
              float daylight = smoothstep(0.0, 0.22, sunY);
              if (strength <= 0.0 || daylight <= 0.0 || clearSkyGate <= 0.001) {
                return 0.0;
              }
              return ashfoxWaterCausticPattern(surfaceXZ, time, 1.0) * daylight * clearSkyGate * strength;
            }
            // @ashfox:generated-end waterSurface

            // @ashfox:generated-start waterCausticsV1
            // Generated from packages/library/sdk/shader-core/waterCausticsV1.core.glsl (hlsl); do not edit.
            // Live caustics for Godot and Unity until the Water Optics v2 runtime bindings land.
            float ashfoxWaterCaustics(float2 worldXZ, float time, float strength, float depthMeters) {
              float2 p = worldXZ * 0.35;
              float w1 = sin(p.x * 3.1 + time * 1.3) * cos(p.y * 2.7 - time * 0.9);
              float w2 = sin((p.x + p.y) * 4.3 - time * 1.7);
              float c = pow(saturate(0.5 + 0.25 * (w1 + w2)), 6.0);
              return c * strength * exp(-0.35 * max(depthMeters, 0.0));
            }
            // @ashfox:generated-end waterCausticsV1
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

            float fbm2(float2 p)
            {
                float v = 0.55 * ashfoxValueNoise(p);
                v += 0.30 * ashfoxValueNoise(p * 2.13 + float2(3.7, 1.9));
                v += 0.15 * ashfoxValueNoise(p * 4.31 - float2(2.3, 5.1));
                return v;
            }

            float waveHeight(float2 p)
            {
                float2 pMacro = p * 0.55;
                float2 warp = float2(ashfoxValueNoise(pMacro * 0.72), ashfoxValueNoise(pMacro * 0.72 + float2(7.3, 13.1))) * 0.85;
                float2 rm = float2((pMacro.x + warp.x) * 0.8 + (pMacro.y + warp.y) * 0.6, -(pMacro.x + warp.x) * 0.6 + (pMacro.y + warp.y) * 0.8);
                float macro = ashfoxValueNoise(rm * 1.45) * 0.62 + ashfoxValueNoise(pMacro * 1.15 - warp * 0.5) * 0.38;
                float2 pCap = p * 2.25 + warp * 0.65;
                float2 rc = float2(pCap.x * 0.68 - pCap.y * 0.73, pCap.x * 0.73 + pCap.y * 0.68);
                float cap = ashfoxValueNoise(rc * 2.3) * 0.34 + ashfoxValueNoise(pCap * 3.9 + float2(3.1, -5.7)) * 0.18;
                return macro + cap;
            }

            float2 procWaveGrad(float2 p)
            {
                float eps = 0.07;
                float h0 = waveHeight(p);
                float hx = waveHeight(p + float2(eps, 0.0));
                float hz = waveHeight(p + float2(0.0, eps));
                return float2(h0 - hx, h0 - hz) / eps;
            }

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                float3 worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = normalize(UnityObjectToWorldNormal(v.normal));
                float3 basis = float3(-1.0, 1.0, 1.0);
                float2 p = worldPos.xz * basis.xz;
                float3 disp = ashfoxWaterMotion(p, v.wave.xy, v.wave.z, v.motion.zw, float3(v.motion.xy, v.wave.w), _AshfoxWaterTime, float3(1.0, 0.0, 0.0));
                wn = basis * ashfoxWaterNormal(wn * basis, p, v.wave.xy, v.wave.z, v.motion.zw, float3(v.motion.xy, v.wave.w), _AshfoxWaterTime);
                worldPos += basis * disp;
                o.waveCrest = saturate(disp.y / max(0.032 * v.motion.x, 0.001));
                o.marine = frac(v.wave.z);
                o.worldPos = worldPos;
                o.pos = mul(UNITY_MATRIX_VP, float4(worldPos, 1.0));
                o.worldNormal = wn;
                o.uv = v.uv0;
                o.flow = v.wave.xy * basis.xz;
                o.screenPos = ComputeScreenPos(o.pos);
                o.reflPos = ComputeScreenPos(mul(_AshfoxWaterReflVP, float4(worldPos, 1.0)));
                float skyAccess = ashfoxWaterSkyAccess(worldPos);
                o.vSkyAccess = skyAccess;
                o.vSkyExposure = _AshfoxHasSkyExposure > 0.5 && v.uv2.x >= 0.0 ? saturate(v.uv2.x) : skyAccess;
                float3 camVec = _WorldSpaceCameraPos - worldPos;
                float aerialDist = length(camVec);
                float3 aerialDir = -(camVec / max(aerialDist, 0.0001));
                float fgClear = smoothstep(ASHFOX_AERIAL_NEAR_M, ASHFOX_AERIAL_MID_M, aerialDist);
                float farMix = smoothstep(ASHFOX_AERIAL_MID_M, ASHFOX_AERIAL_FAR_M, aerialDist);
                float fogDen = max(_FogDensity, 0.0);
                float rayleighT = clamp(1.0 - exp(-max(aerialDist - ASHFOX_AERIAL_NEAR_M, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * ASHFOX_AERIAL_RAYLEIGH_GAIN;
                float3 midSteel = lerp(_SkyColor.rgb * 1.12, lerp(float3(0.46, 0.62, 0.82), _HorizonColor.rgb, 0.28), 0.54);
                float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), _HorizonColor.rgb, 0.65), _FogColor.rgb, 0.42);
                float3 scatterCol = lerp(midSteel, farHaze, farMix);
                float m = max(dot(aerialDir, normalize(_SunDir.xyz)), 0.0);
                float m2 = m * m;
                float m4 = m2 * m2;
                float m8 = m4 * m4;
                float m24 = m8 * m8 * m8;
                scatterCol += _SunColor.rgb * (m4 * 0.42 + m24 * 0.38) * ASHFOX_AERIAL_MIE_GAIN * farMix;
                float3 subShadow = float3(0.0024, 0.0034, 0.0056);
                float subMix = saturate(max(1.0 - skyAccess, _AshfoxCameraSubterranean * 0.85));
                scatterCol = lerp(scatterCol, subShadow, subMix);
                float fogD = aerialDist * fogDen;
                float expFog = 1.0 - exp(-(fogD * fogD));
                float totalAerial = saturate(max(rayleighT, expFog) * 1.04);
                o.vAshfoxAerial = float4(scatterCol, min(totalAerial, 0.96));
                return o;
            }

            void sampleFlowNormals(float2 uvCoord, float2 worldXZ, float2 flowVec, float t, out float3 outSurfN, out float3 outSparkleN)
            {
                float speed = length(flowVec);
                if (speed < 0.04) {
                    float3 tn = UnpackNormal(tex2D(_RippleMap, uvCoord + float2(t * 0.015, -t * 0.011)));
                    float2 procGrad = procWaveGrad(worldXZ + float2(t * 0.12, -t * 0.09));
                    outSurfN = normalize(float3(tn.x * 0.48 + procGrad.x * 0.16, 1.0, tn.y * 0.48 + procGrad.y * 0.16));
                    outSparkleN = normalize(float3(tn.x * 0.85 + procGrad.x * 0.30, 1.0, tn.y * 0.85 + procGrad.y * 0.30));
                    return;
                }
                float flowMix = smoothstep(0.02, 0.25, speed);
                float2 flowDir = speed > 0.02 ? flowVec / speed : normalize(float2(0.83, -0.56));
                float2 flowPerp = float2(-flowDir.y, flowDir.x);
                float2 advVec = lerp(flowDir * 0.24, flowVec, flowMix);
                float p0 = frac(t * ASHFOX_FLOW_PHASE_RATE);
                float p1 = frac(p0 + 0.5);
                float blend = abs(2.0 * p0 - 1.0);
                float2 uvA = uvCoord - advVec * (p0 * 0.85);
                float2 uvB = uvCoord - advVec * (p1 * 0.85) + float2(0.37, 0.61);
                float3 nA = UnpackNormal(tex2D(_RippleMap, uvA));
                float3 nB = UnpackNormal(tex2D(_RippleMap, uvB));
                float3 tn = normalize(lerp(nA, nB, blend));

                float along = dot(worldXZ, flowDir);
                float across = dot(worldXZ, flowPerp);
                float kx = lerp(1.0, ASHFOX_FLOW_ALONG_FREQ, flowMix);
                float ky = lerp(1.0, ASHFOX_FLOW_ACROSS_FREQ, flowMix);
                float stride = lerp(2.4, ASHFOX_FLOW_STRIDE_M, flowMix);
                float2 fA = float2((along - p0 * stride) * kx, across * ky);
                float2 fB = float2((along - p1 * stride) * kx + 5.3, across * ky - 3.7);
                float2 gFlow = lerp(procWaveGrad(fA), procWaveGrad(fB), blend);
                float2 procGrad = flowDir * (gFlow.x * kx) + flowPerp * (gFlow.y * ky);
                float capBoost = 1.0 + min(speed, 2.5) * 0.18;
                outSurfN = normalize(float3(tn.x * 0.48 + procGrad.x * 0.16 * capBoost, 1.0, tn.y * 0.48 + procGrad.y * 0.16 * capBoost));
                outSparkleN = normalize(float3(tn.x * 0.85 + procGrad.x * 0.30 * capBoost, 1.0, tn.y * 0.85 + procGrad.y * 0.30 * capBoost));
            }

            float3 sampleSkyFallback(float3 reflDir, float3 L)
            {
                float up = saturate(reflDir.y);
                float3 skyBand = lerp(_HorizonColor.rgb, _SkyColor.rgb, pow(up, 0.52));
                float3 zenithBand = lerp(skyBand, _SkyColor.rgb * 0.72, smoothstep(0.42, 0.95, up));
                float3 horizonBand = lerp(zenithBand, _HorizonColor.rgb * 1.05, exp(-up * 16.0) * 0.44);
                float3 reflCol = lerp(horizonBand, _HorizonColor.rgb * 0.44, smoothstep(0.0, -0.28, reflDir.y));
                float rDotL = max(dot(reflDir, L), 0.0);
                reflCol += _SunColor.rgb * (pow(rDotL, 12.0) * 0.25 + pow(rDotL, 72.0) * 0.55);
                return reflCol;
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

            // sceneSource: 0 = no captured scene colour (opaque bed-colour composite), 1 = URP camera
            // opaque texture, 2 = Built-in named GrabPass. Returns the final opaque pixel colour.
            float3 ashfoxWaterShade(v2f i, float sceneSource)
            {
                float t = _AshfoxWaterTime * max(_FlowSpeed, 0.0);
                float3 surfN = normalize(i.worldNormal);
                float isVert = 1.0 - abs(surfN.y);
                float across = abs(surfN.x) > abs(surfN.z) ? i.worldPos.z : i.worldPos.x;
                float2 fallUv = float2(across * 1.5, i.worldPos.y * 0.6 - t * 2.8);
                float2 uvC = lerp(i.uv, fallUv, isVert);
                float2 worldXZ = i.worldPos.xz;
                float3 viewVec = _WorldSpaceCameraPos - i.worldPos;
                float dist = length(viewVec);
                float3 V = viewVec / max(dist, 0.0001);
                float3 L = normalize(_SunDir.xyz);

                float distNormFade = 1.0 / (1.0 + pow(dist / ASHFOX_TOKSVIG_DIST_M, 1.35));
                float3 rippleN;
                float3 sparkleRippleN;
                sampleFlowNormals(uvC, worldXZ, lerp(i.flow, float2(0.0, -2.2), isVert), t, rippleN, sparkleRippleN);
                rippleN = normalize(lerp(float3(0.0, 1.0, 0.0), rippleN, distNormFade));
                sparkleRippleN = normalize(lerp(float3(0.0, 1.0, 0.0), sparkleRippleN, distNormFade * distNormFade));

                float refrGain = lerp(0.5, 1.45, saturate(_Refraction * 0.5));
                float3 refrRippleN = float3(rippleN.x * refrGain, rippleN.y, rippleN.z * refrGain);
                float3 slopeN = normalize(float3(refrRippleN.x + surfN.x * 0.72, max(surfN.y, 0.25), refrRippleN.z + surfN.z * 0.72));
                float3 slopeSparkleN = normalize(float3(sparkleRippleN.x + surfN.x * 0.72, max(surfN.y, 0.25), sparkleRippleN.z + surfN.z * 0.72));
                float vertBlend = saturate(isVert * 0.22);
                float3 N = normalize(lerp(slopeN, surfN, vertBlend));
                float3 NSparkle = normalize(lerp(slopeSparkleN, surfN, vertBlend));

                float fallMask = smoothstep(ASHFOX_FALL_VERT_MIN, ASHFOX_FALL_VERT_MAX, isVert);
                float rainMask = ashfoxWetSkyMask(i.vSkyExposure, uAshfoxRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fallMask) * (1.0 - isVert);
                if (rainMask > 0.001) {
                    float ripT = uAshfoxRippleTime > 0.0 ? uAshfoxRippleTime : _AshfoxWaterTime;
                    float3 rainRipN = ashfoxWetRippleNormal(worldXZ * 0.85, ripT, uAshfoxRainIntensity, float2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
                    N = normalize(lerp(N, rainRipN, saturate(rainMask * 0.48)));
                    NSparkle = normalize(lerp(NSparkle, rainRipN, saturate(rainMask * 0.48)));
                }
                float2 screenUv = i.screenPos.xy / max(i.screenPos.w, 0.0001);
                float2 refrUv = clamp(screenUv + N.xz * (0.028 * max(_Refraction, 0.0) * lerp(1.0, 0.75, fallMask)), float2(0.002, 0.002), float2(0.998, 0.998));
                float2 safeRefrUv = screenUv;
                float depth = 2.0;
                if (_HasDepthTex > 0.5) {
                    float sceneZ = LinearEyeDepth(SAMPLE_DEPTH_TEXTURE(_CameraDepthTexture, screenUv));
                    float refrSceneZ = LinearEyeDepth(SAMPLE_DEPTH_TEXTURE(_CameraDepthTexture, refrUv));
                    bool validRefr = refrSceneZ >= i.screenPos.w - 0.015;
                    safeRefrUv = validRefr ? refrUv : screenUv;
                    depth = max(0.0, (validRefr ? refrSceneZ : sceneZ) - i.screenPos.w);
                }
                // Refract the captured scene into the body. Without a capture (URP camera opaque texture
                // unavailable; the runtime logs it once) the bed is an opaque lit scatter-albedo colour.
                float hasSceneColor = step(0.5, sceneSource);

                float uwClarity = saturate(_UnderwaterClarity);
                float marine = saturate(i.marine);
                float skyAccess = clamp(i.vSkyAccess, 0.03, 1.0);
                float rainOvercast = clamp(uAshfoxRainIntensity * 0.55 + uAshfoxSurfaceWetness * 0.15, 0.0, 0.65);
                float3 sunIrrad = ashfoxSunIrradiance(_SunColor.rgb, L.y) * skyAccess * (1.0 - rainOvercast * 0.65);
                float3 ambientIrrad = lerp(_HorizonColor.rgb, _SkyColor.rgb, 0.5) * skyAccess * (1.0 - rainOvercast * 0.35);
                float3 waterIrrad = ashfoxWaterIrradiance(ambientIrrad, sunIrrad, L.y);
                float3 extinction = ashfoxWaterExtinction(float3(ASHFOX_WATER_EXTINCTION_RGB), float3(ASHFOX_WATER_MARINE_EXTINCTION_RGB), marine, _Clarity);
                float3 transmit = ashfoxBeerLambert(extinction, depth);
                float3 shallowScatter = float3(ASHFOX_WATER_SHALLOW_SCATTER_RGB) * _ShallowColor.rgb;
                float3 deepScatter = float3(ASHFOX_WATER_DEEP_SCATTER_RGB) * _DeepColor.rgb;
                float3 inScatter = ashfoxWaterInScatter(shallowScatter, deepScatter, waterIrrad, transmit);
                float3 sceneBed = hasSceneColor > 0.5 ? ashfoxWaterSceneSample(safeRefrUv, sceneSource) : shallowScatter * waterIrrad;
                float3 sceneBehind = hasSceneColor > 0.5 ? ashfoxWaterSceneSample(screenUv, sceneSource) : sceneBed;
                float3 body = ashfoxBeerLambertBody(sceneBed, inScatter, transmit);

                float flowSpd = length(i.flow);
                float p0 = frac(t * ASHFOX_FLOW_PHASE_RATE);
                float p1 = frac(p0 + 0.5);
                float pBlend = abs(2.0 * p0 - 1.0);
                float caustics = 0.0;
                float rayWave = 0.0;
                if (depth <= 6.5 && distNormFade >= 0.05) {
                    float causticDistFade = smoothstep(110.0, 18.0, dist);
                    float causticGain = max(_CausticsStrength, 0.0) / ASHFOX_DEFAULT_CAUSTICS_STRENGTH;
                    float cA = ashfoxWaterCaustics(worldXZ - i.flow * (p0 * 1.4), t, causticGain, depth);
                    float cB = ashfoxWaterCaustics(worldXZ - i.flow * (p1 * 1.4) + float2(3.1, 4.7), t, causticGain, depth);
                    caustics = lerp(cA, cB, pBlend) * (1.0 - fallMask) * causticDistFade;
                    body += sunIrrad * transmit * caustics;
                    float godRayMask = smoothstep(3.6, 0.18, depth) * (1.0 - fallMask) * causticDistFade;
                    rayWave = pow(max(0.0, 0.5 + 0.5 * sin(dot(worldXZ, float2(0.75, 0.55)) * 1.4 - t * 0.7 + caustics * 2.2)), 2.5);
                    body += sunIrrad * transmit * rayWave * godRayMask * 0.12 * (max(_GodRayStrength, 0.0) / ASHFOX_DEFAULT_GOD_RAY_STRENGTH);
                }
                float sssWeight = saturate(i.waveCrest * 0.75 + fallMask * 0.45) * (0.35 + 0.65 * saturate(_Clarity));
                body += ashfoxWaterSss(V, L, sunIrrad, float3(ASHFOX_WATER_SSS_TINT_RGB), sssWeight);

                float effNdotV = lerp(dot(N, V), max(dot(N, V), 0.42), isVert);
                float fresnel = ashfoxSchlickFresnel(effNdotV, ASHFOX_FRESNEL_F0, ASHFOX_FRESNEL_MAX);
                float3 reflDir = normalize(reflect(-V, N));
                float3 skyReflCol = sampleSkyFallback(reflDir, L);
                float vSkyAccess = i.vSkyAccess;
                float reflAccess = ashfoxWaterReflectionAccess(vSkyAccess);
                float3 reflCol = skyReflCol * reflAccess;
                float planarValid = (1.0 - smoothstep(ASHFOX_PLANAR_VALID_MIN_M, ASHFOX_PLANAR_VALID_MAX_M, abs(i.worldPos.y - _WaterPlaneY))) * (1.0 - fallMask) * reflAccess;
                if (_HasPlanarRefl > 0.5 && i.reflPos.w > 0.001 && _UnderwaterFactor < 0.5 && planarValid > 0.005) {
                    float2 reflUv = clamp(i.reflPos.xy / i.reflPos.w + float2(N.x, N.z) * ASHFOX_PLANAR_REFL_DISTORT * refrGain * distNormFade, float2(0.002, 0.002), float2(0.998, 0.998));
                    float3 planarCol = tex2D(_ReflectionTex, reflUv).rgb;
                    reflCol = lerp(skyReflCol, planarCol, saturate(planarValid)) * reflAccess;
                }

                float reflWeight = fresnel * reflAccess;
                // The body carries the bed's RGB Beer-Lambert transmission, so the surface is opaque and
                // transmission is applied exactly once; there is no framebuffer term to blend.
                float3 col = ashfoxWaterComposite(body, reflCol, transmit, reflWeight, 1.0, 1.0);

                float spec = ashfoxGgxToksvigSpec(NSparkle, V, L, ASHFOX_WATER_ROUGHNESS, dist, float2(ASHFOX_TOKSVIG_DIST_M, ASHFOX_TOKSVIG_ROUGHNESS_GAIN));
                col += sunIrrad * spec * fresnel;

                float2 flowDir = flowSpd > 0.02 ? i.flow / flowSpd : normalize(float2(0.83, -0.56));
                float2 flowPerp = float2(-flowDir.y, flowDir.x);
                float2 bA = float2((dot(worldXZ, flowDir) - p0 * ASHFOX_FLOW_STRIDE_M) * ASHFOX_STREAK_ALONG_FREQ, dot(worldXZ, flowPerp) * ASHFOX_STREAK_ACROSS_FREQ);
                float2 bB = float2((dot(worldXZ + float2(4.1, -2.9), flowDir) - p1 * ASHFOX_FLOW_STRIDE_M) * ASHFOX_STREAK_ALONG_FREQ, dot(worldXZ + float2(4.1, -2.9), flowPerp) * ASHFOX_STREAK_ACROSS_FREQ);
                float sA = (ashfoxValueNoise(bA) + ashfoxValueNoise(bA + float2(0.65, 0.12)) + ashfoxValueNoise(bA + float2(1.3, -0.1))) / 3.0;
                float sB = (ashfoxValueNoise(bB) + ashfoxValueNoise(bB + float2(0.65, 0.12)) + ashfoxValueNoise(bB + float2(1.3, -0.1))) / 3.0;
                float streakRaw = lerp(sA, sB, pBlend);
                float streaks = smoothstep(0.54, 0.84, streakRaw) * smoothstep(0.05, 0.35, flowSpd) * (1.0 - isVert) * distNormFade;
                col += waterIrrad * streaks * ASHFOX_STREAK_HIGHLIGHT_GAIN;

                float surfSlope = length(surfN.xz) / max(abs(surfN.y), 0.001);
                float rapidGate = max(smoothstep(ASHFOX_RAPIDS_SLOPE_MIN, ASHFOX_RAPIDS_SLOPE_MAX, surfSlope), smoothstep(ASHFOX_RAPIDS_FLOW_MIN, ASHFOX_RAPIDS_FLOW_MAX, flowSpd));
                float rapidIntensity = rapidGate * (1.0 - fallMask);
                float rapidCell = lerp(ashfoxValueNoise(worldXZ * ASHFOX_RAPIDS_MACRO_FREQ - i.flow * (p0 * 2.4)), ashfoxValueNoise((worldXZ + float2(3.7, 5.1)) * ASHFOX_RAPIDS_MACRO_FREQ - i.flow * (p1 * 2.4)), pBlend);
                float rapidFine = ashfoxValueNoise(worldXZ * ASHFOX_RAPIDS_DETAIL_FREQ - i.flow * (p0 * 3.1));
                float rapidsFoam = rapidIntensity * smoothstep(ASHFOX_RAPIDS_THRESHOLD_MIN, ASHFOX_RAPIDS_THRESHOLD_MAX, rapidCell * 0.65 + rapidFine * 0.35);

                float contactBand = _HasDepthTex > 0.5 ? (1.0 - smoothstep(0.0, ASHFOX_CONTACT_FOAM_DEPTH_M, depth)) : (1.0 - smoothstep(0.0, 0.22, depth));
                float shoreN1 = ashfoxValueNoise(worldXZ * 4.5 + float2(t * 0.28, -t * 0.21));
                float shoreN2 = ashfoxValueNoise(worldXZ * 11.5 - float2(t * 0.38, t * 0.31));
                float contactFoam = contactBand * smoothstep(0.42, 0.84, shoreN1 * 0.52 + shoreN2 * 0.48 + (1.0 - smoothstep(0.0, 0.12, depth)) * 0.38);

                float gravStretch = sqrt(max(1.0 + 19.6 * max(-i.worldPos.y, 0.0), 1.0));
                float2 flowUv = float2(across * 1.35, i.worldPos.y / (0.85 + 0.25 * gravStretch) + t * 2.15);
                float wispMacro = fbm2(flowUv * float2(1.4, 0.42));
                float wispFine = fbm2(flowUv * float2(3.8, 0.85) + float2(wispMacro * 0.9, -t * 0.65));
                float fallFoam = fallMask * smoothstep(0.56, 0.86, wispMacro * 0.52 + wispFine * 0.48);
                float waveCapFoam = smoothstep(0.45, 0.92, i.waveCrest * marine) * smoothstep(0.45, 0.80, shoreN1) * 0.42;
                float foamScale = max(_FoamStrength, 0.0) / ASHFOX_DEFAULT_FOAM_STRENGTH;
                float surfaceFoam = saturate(max(max(contactFoam, rapidsFoam), waveCapFoam) * foamScale) * (0.35 + 0.65 * distNormFade);
                float fallWisp = saturate(fallFoam * foamScale) * 0.14;
                float foamCover = saturate(max(surfaceFoam * 0.68, fallWisp));
                col = lerp(col, float3(ASHFOX_FOAM_RGB), foamCover);
                float alpha = 1.0;

                col = lerp(col, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                if (_UnderwaterFactor > 0.0) {
                    float cosThetaI = max(0.0, dot(-V, N));
                    float winMask = smoothstep(ASHFOX_SNELL_CRIT_MIN, ASHFOX_SNELL_CRIT_MAX, cosThetaI);
                    float3 refrAirDir = dot(-V, -N) < -ASHFOX_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(float3(-V.x, 0.05, -V.z));
                    float3 winSky = sampleSkyFallback(refrAirDir, L);
                    float3 tirCol = float3(ASHFOX_UW_TINT_RGB) * 0.62 + body * 0.45;
                    float uwRays = (caustics * 0.72 + rayWave * 0.58) * (max(_GodRayStrength, 0.0) / ASHFOX_DEFAULT_GOD_RAY_STRENGTH);
                    float3 uwSurfCol = lerp(tirCol, winSky, winMask) + float3(ASHFOX_UW_TINT_RGB) * sunIrrad * uwRays * (0.35 + 0.65 * winMask);
                    float3 uwAtten = exp(-dist * float3(ASHFOX_UW_EXT_RGB) * lerp(1.4, 0.6, uwClarity));
                    float3 uwFinal = lerp(float3(ASHFOX_UW_TINT_RGB), uwSurfCol, uwAtten);
                    col = lerp(col, uwFinal, _UnderwaterFactor);
                    alpha = lerp(alpha, lerp(0.94, 0.52, winMask), _UnderwaterFactor);
                } else {
                    col = lerp(col, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                }

                col = softShoulderCap(col, ASHFOX_BLOOM_SAFE_MAX_LUM);
                return ashfoxWaterSceneComposite(col, sceneBehind, alpha);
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
