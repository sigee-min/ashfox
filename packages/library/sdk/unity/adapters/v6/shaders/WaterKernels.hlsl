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
