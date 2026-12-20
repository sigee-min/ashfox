            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float2 uv2 : TEXCOORD2;
                float4 lightSt : TEXCOORD5;
                float4 skyEdge : TEXCOORD7;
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
                float4 bake : TEXCOORD10;
                float3 tSun : TEXCOORD11;
                float4 face : TEXCOORD12;
                float3 tangentWS : TEXCOORD13;
                float3 bitangentWS : TEXCOORD14;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                o.pos = TransformObjectToHClip(v.vertex.xyz);
                o.bake = DecodeLight(v.lightSt);
                o.uv = v.uv * _UvScale;
                o.uv1 = v.uv1;
                float3 worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = normalize(TransformObjectToWorldNormal(v.normal));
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
                o.tView = float3(dot(camVec, wt), dot(camVec, wb), dot(camVec, wn));
                o.tSun = float3(dot(_AshfoxSunDir.xyz, wt), dot(_AshfoxSunDir.xyz, wb), dot(_AshfoxSunDir.xyz, wn));
                o.vAshfoxMacroVal = surfaceMacro(worldPos);
                o.face = surfaceFace(v.lightSt.zw, v.skyEdge);
                o.tangentWS = wt;
                o.bitangentWS = wb;
                float skyAccess = ashfoxComputeSubSkyAccess(worldPos);
                o.vSkyAccess = _AshfoxHasSkyExposure > 0.5 && v.skyEdge.y >= 0.0 ? v.skyEdge.x : skyAccess;
                o.worldPos = worldPos;
                o.worldNorm = wn;
                o.vSkyExposure = _AshfoxHasSkyExposure > 0.5 && v.uv2.x >= 0.0 ? saturate(v.uv2.x) : 1.0;

                o.vAshfoxAerial = ashfoxEvalNativeAerial(_WorldSpaceCameraPos, worldPos,
                    _AshfoxFogRefY, _AshfoxFogDensity, _AshfoxFogHeightFalloff, _AshfoxValleyMist.xy,
                    _AshfoxHorizonBase.rgb, _AshfoxHorizonRayleigh.rgb, _AshfoxHorizonMie.rgb,
                    _AshfoxUpperRayleigh.rgb, _AshfoxSunDir.xyz, skyAccess, _AshfoxCameraSubterranean);
                return o;
            }

            float Height(float2 uv, float layer)
            {
                return _OrmhArr.SampleLevel(sampler_OrmhArr, float3(uv, layer), 0.0).a;
            }

            float3 March(float2 origin, float layer, float3 view, float depth, float4 bounds)
            {
                int maxSteps = (int)ashfoxPomEffectiveSteps(_AshfoxPomSteps);
                float safeVz = max(view.z, 0.15);
                float2 travel = -view.xy * (depth / safeVz);
                float texSz = max(_TileSize, 1.0);
                float travelPx = length(travel * texSz);
                if (travelPx < 0.25) return float3(origin, 0.0);
                float h0 = Height(origin, layer);
                if (h0 >= 0.998) return float3(origin, 0.0);
                float footPx = max(length(ddx(origin)), length(ddy(origin))) * texSz;
                int minSteps = footPx >= 1.25 ? 2 : 3;
                float desired = footPx >= 1.0 ? travelPx / footPx : travelPx;
                int steps = clamp((int)ceil(desired), minSteps, maxSteps);
                float stride = 1.0 / (float)steps;
                float coarseStride = stride * 2.0;
                float hi = 1.0, lo = 0.0, above = max(1.0 - h0, 0.00001), below = 0.0;
                int coarseMax = (steps + 1) / 2;
                for (int k = 1; k <= 16; ++k)
                {
                    if (k > coarseMax) break;
                    hi = min(1.0, k * coarseStride);
                    float2 uv = ashfoxPomClamp(origin, travel * hi, depth, bounds);
                    below = hi - (1.0 - Height(uv, layer));
                    if (below >= 0.0)
                    {
                        lo = max(0.0, hi - coarseStride);
                        break;
                    }
                    above = -below;
                    lo = hi;
                }
                int maxRefine = maxSteps >= 32 ? 4 : 3;
                int refineSteps = (footPx >= 1.0 || travelPx < 2.5) ? 1 : maxRefine;
                for (int b = 0; b < 4; ++b)
                {
                    if (b >= refineSteps) break;
                    float mid = 0.5 * (lo + hi);
                    float2 midUv = ashfoxPomClamp(origin, travel * mid, depth, bounds);
                    float midDiff = mid - (1.0 - Height(midUv, layer));
                    if (midDiff >= 0.0) { hi = mid; below = midDiff; }
                    else { lo = mid; above = -midDiff; }
                }
                float hit = clamp(lerp(lo, hi, above / max(above + below, 0.00001)), 0.0, 1.0);
                return float3(ashfoxPomClamp(origin, travel * hit, depth, bounds), hit);
            }

            float SunTransmission(float3 hit, float2 origin, float3 light, float layer, float depth, float fade, float4 bounds)
            {
                if (_AshfoxPomShadowSteps <= 0 || light.z <= 0 || _AshfoxSunDir.y <= 0 || hit.z <= 0.001) return 1;
                float stride = hit.z / (light.z * _AshfoxPomShadowSteps);
                float2 advance = light.xy * (stride * depth);
                float rise = hit.z / _AshfoxPomShadowSteps;
                float shadowRange = min(depth * 2.5, 0.25);
                float obstruction = 0;
                for (int k = 1; k <= _AshfoxPomShadowSteps; ++k)
                {
                    float2 uv = ashfoxPomClamp(origin, hit.xy - origin + advance * k, shadowRange, bounds);
                    float ray = 1 - hit.z + k * rise;
                    obstruction = max(obstruction, ashfoxPomShadowStep(Height(uv, layer), ray, k * stride));
                }
                return ashfoxPomTransmission(obstruction, fade, light.z);
            }

            float2 Relief(v2f i, float layer, float dist, out float transmission, out float pomFadeOut, out float pomDepthOut, out float rayOffsetM)
            {
                transmission = 1;
                pomFadeOut = 0;
                pomDepthOut = 0;
                rayOffsetM = 0;
                #if !defined(ASHFOX_POM_DEPTH_WRITE) && !defined(ASHFOX_POM_MID)
                return i.uv;
                #else
                if (_AshfoxPomEnable < 0.5 || _AshfoxPomSteps <= 0 || dist >= _PomFadeEnd) return i.uv;
                float layerDepth = _AshfoxDepths[(int)layer].x;
                float clampedDepth = min(layerDepth > 0 ? layerDepth : _PomScale, 0.05);
                int isOrtho = unity_OrthoParams.w > 0.5 ? 1 : 0;
                float fade = ashfoxPomDistanceFade(dist, _PomFadeStart, _PomFadeEnd) * ashfoxPomDispFade(dist, clampedDepth, _AshfoxPomProjScalePx, isOrtho);
                fade *= ashfoxPomEdgeFade(i.worldPos, normalize(i.worldNorm), _TileSize);
                float3 view = i.tView / max(dist, 0.0001);
                float depth = ashfoxPomDepth(clampedDepth, view.z) * fade;
                if (depth <= 0) return i.uv;
                pomFadeOut = fade;
                pomDepthOut = clampedDepth;
                float2 tile = floor(i.uv);
                float4 bounds = float4(tile, tile + 1.0 - 0.0001);
                float3 hit = March(i.uv, layer, view, depth, bounds);
                rayOffsetM = ashfoxPomDepthOffsetM(hit.z, depth, view.z);
                float shadowFade = fade * ashfoxPomGrazingShadowFade(view.z, i.tSun.z);
                float baseTrans = SunTransmission(hit, i.uv, i.tSun, layer, depth, shadowFade, bounds);
                float deepTrans = ashfoxPomDeepShadow(baseTrans, hit.z, i.tSun.z, shadowFade);
                float contactTrans = ashfoxPomContactShadow(1.0 - baseTrans, hit.z, i.tSun.z, depth * 0.5, shadowFade);
                transmission = min(deepTrans, contactTrans);
                return hit.xy;
                #endif
            }

            float3 Irradiance(v2f i, float ao, float transmission, float ormhAo, float3 albedo, float rough, float4 optics)
            {
                float3 n = normalize(i.worldNorm);
                float4 coord = TransformWorldToShadowCoord(i.worldPos);
                Light sun = GetMainLight(coord);
                float visibility = min(sun.shadowAttenuation, transmission) * ashfoxPomDirectCrevice(ormhAo, dot(n, sun.direction));
                SurfaceData surface = (SurfaceData)0;
                surface.albedo = optics.x < 0 ? 0 : albedo;
                surface.specular = optics.x < 0 ? albedo : optics.xxx;
                surface.smoothness = 1.0 - rough;
                surface.alpha = 1;
                surface.clearCoatMask = optics.z;
                surface.clearCoatSmoothness = 1.0 - optics.w;
                BRDFData brdf;
                InitializeBRDFData(surface, brdf);
                BRDFData coat = CreateClearCoatBRDFData(surface, brdf);
                float3 view = GetWorldSpaceNormalizeViewDir(i.worldPos);
                sun.shadowAttenuation = visibility;
                float3 direct = LightingPhysicallyBased(brdf, coat, sun, n, view, surface.clearCoatMask, false);
                for (uint index = 0; index < GetAdditionalLightsCount(); ++index)
                {
                    Light pointLight = AshfoxAdditional(index, i.worldPos, half4(1,1,1,1));
                    pointLight.color *= ashfoxPomDirectCrevice(ormhAo, dot(n, pointLight.direction));
                    direct += LightingPhysicallyBased(brdf, coat, pointLight, n, view, surface.clearCoatMask, false);
                }
                AmbientOcclusionFactor ssao = GetScreenSpaceAmbientOcclusion(GetNormalizedScreenSpaceUV(i.pos));
                float3 indirect = SampleSH(n) * i.bake.rgb * i.vSkyAccess * min(ao, ssao.indirectAmbientOcclusion);
                return direct + indirect * brdf.diffuse;
            }

            half4 shade(v2f i, bool receiver, out float outDepth)
            {
                outDepth = i.pos.z;
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 255.0);
                float dist = sqrt(dot(i.tView,i.tView));
                bool farTier = dist > ASHFOX_POM_MID_TIER_MAX_M;
                uint4 kinds;
                float4 d = surfaceDistances(i.uv, i.face, kinds);
                layer = surfaceLayer(layer, d, kinds);
                float2 faceUv = i.uv;
                float2 dx = ddx(i.uv), dy = ddy(i.uv);
                float3 wnFace = normalize(i.worldNorm);
                float2 hexUv = ashfoxHexPlaneUv(i.worldPos, wnFace);
                float2 hexDx = ddx(hexUv), hexDy = ddy(hexUv);
                uint surfFlags = uint(surfaceLayers[(int)layer].x);
                uint mode = surfaceGates.w > 0.5 ? surfFlags & 7u : 0u;
                bool varies = mode != 0u;
                float2 tapUv0 = i.uv, tapUv1 = i.uv, tapUv2 = i.uv;
                float2 tapDx0 = dx, tapDy0 = dy, tapDx1 = dx, tapDy1 = dy, tapDx2 = dx, tapDy2 = dy;
                float4 tapLin0 = float4(1.0, 0.0, 0.0, 1.0), tapLin1 = tapLin0, tapLin2 = tapLin0;
                float3 hexW = float3(1.0, 0.0, 0.0);
                float4 domLin = tapLin0;
                float2 domUv = i.uv;
                if (varies)
                {
                    int2 v1, v2, v3;
                    ashfoxHexLattice(hexUv, v1, v2, v3, hexW);
                    int plane = ashfoxHexPlaneId(wnFace);
                    tapUv0 = ashfoxHexTap(hexUv, hexDx, hexDy, v1, plane, mode, tapDx0, tapDy0, tapLin0);
                    tapUv1 = ashfoxHexTap(hexUv, hexDx, hexDy, v2, plane, mode, tapDx1, tapDy1, tapLin1);
                    tapUv2 = ashfoxHexTap(hexUv, hexDx, hexDy, v3, plane, mode, tapDx2, tapDy2, tapLin2);
                    if (hexW.x >= hexW.y && hexW.x >= hexW.z) { domUv = tapUv0; domLin = tapLin0; }
                    else if (hexW.y >= hexW.z) { domUv = tapUv1; domLin = tapLin1; }
                    else { domUv = tapUv2; domLin = tapLin2; }
                    i.uv = domUv;
                    i.tView.xy = ashfoxLinMul(domLin, i.tView.xy);
                    i.tSun.xy = ashfoxLinMul(domLin, i.tSun.xy);
                }
                float transmission;
                float pomFadeOut;
                float pomDepthOut;
                float rayOffsetM;
                float2 sampleUv = Relief(i, layer, dist, transmission, pomFadeOut, pomDepthOut, rayOffsetM);
                if (rayOffsetM > 0.0)
                {
                    #if defined(UNITY_REVERSED_Z)
                        const int ashfoxRevDepth = 1;
                    #else
                        const int ashfoxRevDepth = 2;
                    #endif
                    float viewZ = max(-mul(UNITY_MATRIX_V, float4(i.worldPos, 1.0)).z, 0.001);
                    int isOrtho = unity_OrthoParams.w > 0.5 ? 1 : 0;
                    outDepth = ashfoxPomProjectedDepth(viewZ, rayOffsetM, UNITY_MATRIX_P[2][2], UNITY_MATRIX_P[2][3], ashfoxRevDepth, isOrtho);
                }
                if (varies)
                {
                    float2 faceOffset = ashfoxLinMulT(domLin, sampleUv - domUv);
                    tapUv0 += ashfoxLinMul(tapLin0, faceOffset);
                    tapUv1 += ashfoxLinMul(tapLin1, faceOffset);
                    tapUv2 += ashfoxLinMul(tapLin2, faceOffset);
                }
                float4 col;
                float4 ormh;
                if (!varies)
                {
                    float3 coord = float3(sampleUv, layer);
                    col = _BaseArr.SampleGrad(sampler_BaseArr, coord, dx, dy);
                    ormh = _OrmhArr.SampleGrad(sampler_OrmhArr, coord, dx, dy);
                }
                else
                {
                    col = float4(0.0, 0.0, 0.0, 0.0);
                    ormh = float4(0.0, 0.0, 0.0, 0.0);
                    if (hexW.x > 0.0005)
                    {
                        float3 c0 = float3(tapUv0, layer);
                        col += hexW.x * _BaseArr.SampleGrad(sampler_BaseArr, c0, tapDx0, tapDy0);
                        ormh += hexW.x * _OrmhArr.SampleGrad(sampler_OrmhArr, c0, tapDx0, tapDy0);
                    }
                    if (hexW.y > 0.0005)
                    {
                        float3 c1 = float3(tapUv1, layer);
                        col += hexW.y * _BaseArr.SampleGrad(sampler_BaseArr, c1, tapDx1, tapDy1);
                        ormh += hexW.y * _OrmhArr.SampleGrad(sampler_OrmhArr, c1, tapDx1, tapDy1);
                    }
                    if (hexW.z > 0.0005)
                    {
                        float3 c2 = float3(tapUv2, layer);
                        col += hexW.z * _BaseArr.SampleGrad(sampler_BaseArr, c2, tapDx2, tapDy2);
                        ormh += hexW.z * _OrmhArr.SampleGrad(sampler_OrmhArr, c2, tapDx2, tapDy2);
                    }
                }
                float rough = ormh.g;
                float4 tilt;
                float4 optics = surfaceFinish(i.worldPos, i.worldNorm, dist, layer, d, kinds, i.face, i.vAshfoxMacroVal, col.rgb, rough, tilt);
                float3 mapN = float3(0.0, 0.0, 1.0);
                float normAlpha = 0.0;
                if (!farTier)
                {
                    if (!varies)
                    {
                        float4 ns = _NormArr.SampleGrad(sampler_NormArr, float3(sampleUv, layer), dx, dy);
                        mapN = ns.xyz * 2.0 - 1.0;
                        normAlpha = ns.a;
                    }
                    else
                    {
                        mapN = float3(0.0, 0.0, 0.0);
                        if (hexW.x > 0.0005)
                        {
                            float4 n0s = _NormArr.SampleGrad(sampler_NormArr, float3(tapUv0, layer), tapDx0, tapDy0);
                            float3 n0 = n0s.xyz * 2.0 - 1.0;
                            n0.xy = ashfoxLinMulT(tapLin0, n0.xy);
                            mapN += hexW.x * n0;
                            normAlpha += hexW.x * n0s.a;
                        }
                        if (hexW.y > 0.0005)
                        {
                            float4 n1s = _NormArr.SampleGrad(sampler_NormArr, float3(tapUv1, layer), tapDx1, tapDy1);
                            float3 n1 = n1s.xyz * 2.0 - 1.0;
                            n1.xy = ashfoxLinMulT(tapLin1, n1.xy);
                            mapN += hexW.y * n1;
                            normAlpha += hexW.y * n1s.a;
                        }
                        if (hexW.z > 0.0005)
                        {
                            float4 n2s = _NormArr.SampleGrad(sampler_NormArr, float3(tapUv2, layer), tapDx2, tapDy2);
                            float3 n2 = n2s.xyz * 2.0 - 1.0;
                            n2.xy = ashfoxLinMulT(tapLin2, n2.xy);
                            mapN += hexW.z * n2;
                            normAlpha += hexW.z * n2s.a;
                        }
                    }
                }
                float basinPot = ashfoxPomBasinPotential(normAlpha, surfFlags);
                if (!farTier && rayOffsetM > 0.0005 && pomFadeOut > 0.05 && pomDepthOut > 0.0005 && max(length(ddx(sampleUv)), length(ddy(sampleUv))) * _TileSize < 1.0)
                {
                    float texelUv = 1.0 / max(_TileSize, 1.0);
                    float hC = ormh.a;
                    float hR = Height(sampleUv + float2(texelUv, 0.0), layer);
                    float hU = Height(sampleUv + float2(0.0, texelUv), layer);
                    mapN.xy += ashfoxPomHeightGradient(hC, hR, hC, hU, texelUv * 0.5, pomDepthOut, pomFadeOut) * 0.35;
                }
                float2 exposedBevel = ashfoxPomExposedBevel(d, kinds, 1u, 0.035, 0.65);
                mapN.xy += tilt.zw;
                i.worldNorm = normalize(mapN.x * i.tangentWS + mapN.y * i.bitangentWS + mapN.z * i.worldNorm
                    + surfaceTilt(exposedBevel, faceUv, i.worldPos));
                float skyAo = SAMPLE_TEXTURE2D(_AoLut, sampler_AoLut, float2(i.uv1.x, 0.5)).r * ashfoxPomAo(ormh.r) * ashfoxPomCavityAmbient(ormh.r, ormh.a, transmission);
                if (!receiver)
                {
                    float3 giAlbedo = col.rgb;
                    col.rgb = Irradiance(i, skyAo, transmission, ormh.r, col.rgb, rough, optics);
                    if (_AshfoxGiReady > 0.5)
                    {
                        float4 ashfoxGi = ashfoxSampleVoxelGi(i.worldPos);
                        col.rgb += giAlbedo * ashfoxGi.rgb * ashfoxGi.a;
                    }
                    if (!farTier)
                    {
                        float3 rimView = GetWorldSpaceNormalizeViewDir(i.worldPos);
                        float pomRim = ashfoxPomBacklitRim(normalize(i.worldNorm), rimView, normalize(_AshfoxSunDir.xyz), ormh.a, ormh.r);
                        if (pomRim > 0.001)
                            col.rgb += _AshfoxSunColor.rgb * (pomRim * lerp(0.25, 1.0, transmission)) * lerp(float3(1.0, 1.0, 1.0), col.rgb, 0.35);
                    }
                }
                col.rgb += _AshfoxBlockLight.rgb * i.bake.a;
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
                            float4 shoreTex = SAMPLE_TEXTURE2D_LOD(_AshfoxShoreMap, sampler_AshfoxShoreMap, shoreUv, 0.0);
                            float localWaterY = _AshfoxShoreRange.x + ((shoreTex.r * 65280.0 + shoreTex.g * 255.0) / 65535.0) * _AshfoxShoreRange.y;
                            shoreWet = ashfoxWetShoreMask(i.worldPos.y, localWaterY, shoreTex.b, upFacing, i.vSkyExposure, ASHFOX_WET_DRY_CUTOFF);
                        }
                    }
                    float wetMask = max(rainWet, shoreWet);
                    float porosity = ashfoxSurfacePorosity(surfFlags, (1.0 - ormh.b) * clamp(rough, 0.15, 1.0));
                    float affinity = ashfoxSurfacePuddleAffinity(surfFlags, 0.0);
                    float puddleMask = 0.0;
                    if ((surfFlags & 64u) != 0u)
                    {
                        puddleMask = ashfoxPooledPuddleCoverage(basinPot, affinity, porosity, rainWet, uAshfoxPuddleCoverage, upFacing);
                    }
                    else
                    {
                        float cavity = 0.65 * ashfoxValueNoise(i.worldPos.xz * 0.22) + 0.35 * ashfoxValueNoise(i.worldPos.xz * 0.78);
                        puddleMask = ashfoxWetPuddleMask(rainWet, uAshfoxPuddleCoverage, cavity, upFacing);
                    }
                    if (wetMask > 0.0 || puddleMask > 0.0)
                    {
                        float wetRough = rough;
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
                        if (receiver) return float4(wetN, 0.0);
                        float wetSmooth = 1.0 - wetRough;
                        float a2 = max(wetRough * wetRough, 0.0064);
                        float3 sunDirW = _AshfoxSunDir.xyz;
                        float ndh = saturate(dot(wetN, normalize(sunDirW + wetV)));
                        float dDenom = ndh * ndh * (a2 - 1.0) + 1.0;
                        float wetSpec = min(2.0, (a2 / max(3.14159265 * dDenom * dDenom, 0.0005)) * 0.14) * max(wetMask, puddleMask);
                        col.rgb += _AshfoxSunColor.rgb * wetSpec;
                        {
                            float3 reflDir = reflect(-wetV, wetN);
                            float3 envTint = lerp(_AshfoxHorizonColor.rgb, _AshfoxZenithColor.rgb, sqrt(saturate(reflDir.y)));
                            float reflW = saturate((puddleMask * (0.18 + 0.48 * f2) + sheen * 0.28) * (0.35 + 0.65 * wetSmooth));
                            col.rgb = lerp(col.rgb, envTint, reflW);
                        }
                    }
                }
                if (receiver)
                {
                    float3 n = normalize(i.worldNorm);
                    return float4(n, 0.0);
                }
                col.rgb = lerp(col.rgb, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return col;
            }

            #if defined(ASHFOX_POM_DEPTH_WRITE)
            half4 frag(v2f i, out float outDepth : SV_Depth) : SV_Target { return shade(i, false, outDepth); }
            #else
            half4 frag(v2f i) : SV_Target { float unusedDepth; return shade(i, false, unusedDepth); }
            #endif
