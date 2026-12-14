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

                float nearM = _AshfoxAerialNear;
                float midM = _AshfoxAerialMid;
                float farM = _AshfoxAerialFar;
                float fgClear = smoothstep(nearM, midM, dist);
                float farMix = smoothstep(midM, farM, dist);
                float fogDen = abs(unity_FogParams.x) * 0.8325546;
                float rayleighT = clamp(1.0 - exp(-max(dist - nearM, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
                float3 sunDir = _AshfoxSunDir.xyz;
                float3 scatterCol = ashfoxAerialTerrainScatter(_AshfoxZenithColor.rgb, _AshfoxHorizonColor.rgb, unity_FogColor.rgb, _AshfoxSunColor.rgb, max(dot(-wv, sunDir), 0.0), farMix);
                float subMix = ashfoxAerialSubMix(skyAccess, _AshfoxCameraSubterranean);
                scatterCol = ashfoxAerialSubShadow(scatterCol, subMix);
                float fogFactor = unity_FogParams.x * dist;
                float expFog = 1.0 - exp2(-(fogFactor * fogFactor));
                float subFog = subMix * smoothstep(8.0, 52.0, dist);
                o.vAshfoxAerial = float4(scatterCol, clamp(max(max(rayleighT, expFog), subFog), 0.0, 0.96));
                return o;
            }

            float Height(float2 uv, float layer)
            {
                return _OrmhArr.SampleLevel(sampler_OrmhArr, float3(uv, layer), 0.0).a;
            }

            float3 March(float2 origin, float layer, float3 view, float depth, float4 bounds)
            {
                float2 travel = -view.xy * (depth / view.z);
                float stride = 1.0 / _AshfoxPomSteps;
                float hi = 1, above = 1, below = 0;
                for (int k = 1; k <= _AshfoxPomSteps; ++k)
                {
                    hi = k * stride;
                    float2 uv = ashfoxPomClamp(origin, travel * hi, depth, bounds);
                    below = hi + Height(uv, layer) - 1;
                    if (below >= 0) break;
                    above = -below;
                }
                if (hi == stride) above = max(0.0, stride - below);
                stride *= 0.5;
                float2 midUv = ashfoxPomClamp(origin, travel * (hi - stride), depth, bounds);
                float mid = hi - stride + Height(midUv, layer) - 1;
                if (mid >= 0) { hi -= stride; below = mid; }
                else above = -mid;
                float hit = hi - stride * below / max(above + below, 0.00001);
                return float3(ashfoxPomClamp(origin, travel * hit, depth, bounds), hit);
            }

            float SunTransmission(float3 hit, float2 origin, float3 light, float layer, float depth, float fade, float4 bounds)
            {
                if (_AshfoxPomShadowSteps <= 0 || light.z <= 0 || _AshfoxSunDir.y <= 0 || hit.z <= 0) return 1;
                float stride = hit.z / (light.z * _AshfoxPomShadowSteps);
                float2 advance = light.xy * (stride * depth);
                float rise = hit.z / _AshfoxPomShadowSteps;
                float obstruction = 0;
                for (int k = 1; k <= _AshfoxPomShadowSteps; ++k)
                {
                    float2 uv = ashfoxPomClamp(origin, hit.xy - origin + advance * k, depth, bounds);
                    float ray = 1 - hit.z + k * rise;
                    obstruction = max(obstruction, ashfoxPomShadowStep(Height(uv, layer), ray, k * stride));
                }
                return ashfoxPomTransmission(obstruction, fade, light.z);
            }

            float2 Relief(v2f i, float layer, float dist, out float transmission)
            {
                transmission = 1;
                if (_AshfoxPomEnable < 0.5 || _AshfoxPomSteps <= 0 || dist >= _PomFadeEnd) return i.uv;
                float fade = 1 - smoothstep(_PomFadeStart, _PomFadeEnd, dist);
                fade *= ashfoxPomEdgeFade(i.worldPos, normalize(i.worldNorm), _TileSize);
                float3 view = i.tView / max(dist, 0.0001);
                float layerDepth = _AshfoxDepths[(int)layer].x;
                float depth = ashfoxPomDepth(min(layerDepth > 0 ? layerDepth : _PomScale, 0.05), view.z) * fade;
                if (depth <= 0) return i.uv;
                float2 tile = floor(i.uv);
                float4 bounds = float4(tile, tile + 1.0 - 0.0001);
                float3 hit = March(i.uv, layer, view, depth, bounds);
                transmission = SunTransmission(hit, i.uv, i.tSun, layer, depth, fade, bounds);
                return hit.xy;
            }

            float3 Irradiance(v2f i, float ao, float transmission, float3 albedo, float rough, float4 optics)
            {
                float3 n = normalize(i.worldNorm);
                float4 coord = TransformWorldToShadowCoord(i.worldPos);
                Light sun = GetMainLight(coord);
                float visibility = min(sun.shadowAttenuation, transmission);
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
                    direct += LightingPhysicallyBased(brdf, coat, pointLight, n, view, surface.clearCoatMask, false);
                }
                AmbientOcclusionFactor ssao = GetScreenSpaceAmbientOcclusion(GetNormalizedScreenSpaceUV(i.pos));
                float3 indirect = SampleSH(n) * i.bake.rgb * i.vSkyAccess * min(ao, ssao.indirectAmbientOcclusion);
                return direct + indirect * brdf.diffuse;
            }

            half4 shade(v2f i, bool receiver)
            {
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 255.0);
                float dist = sqrt(dot(i.tView,i.tView));
                bool farTier = dist > ASHFOX_POM_MID_TIER_MAX_M;
                uint4 kinds;
                float4 d = surfaceDistances(i.uv, i.face, kinds);
                layer = surfaceLayer(layer, d, kinds);
                float2 faceUv = i.uv;
                float2 dx = ddx(i.uv), dy = ddy(i.uv);
                uint seed, mode;
                i.uv = surfaceUv(i.uv, i.worldPos, normalize(i.worldNorm), layer, dx, dy, seed, mode);
                i.tView.xy = ashfoxUvLinear(i.tView.xy, seed, mode, 0.0);
                i.tSun.xy = ashfoxUvLinear(i.tSun.xy, seed, mode, 0.0);
                float transmission;
                float2 sampleUv = Relief(i, layer, dist, transmission);
                float3 coord = float3(sampleUv, layer);
                float4 col = _BaseArr.SampleGrad(sampler_BaseArr, coord, dx, dy);
                float4 ormh = _OrmhArr.SampleGrad(sampler_OrmhArr, coord, dx, dy);
                float rough = ormh.g;
                float4 tilt;
                float4 optics = surfaceFinish(i.worldPos, i.worldNorm, dist, layer, d, kinds, i.face, i.vAshfoxMacroVal, col.rgb, rough, tilt);
                float3 mapN = farTier ? float3(0,0,1) : _NormArr.SampleGrad(sampler_NormArr, coord, dx, dy).xyz * 2.0 - 1.0;
                mapN.xy = surfaceNormal(mapN.xy, seed, mode) + tilt.zw;
                i.worldNorm = normalize(mapN.x * i.tangentWS + mapN.y * i.bitangentWS + mapN.z * i.worldNorm
                    + surfaceTilt(tilt.xy, faceUv, i.worldPos));
                float skyAo = SAMPLE_TEXTURE2D(_AoLut, sampler_AoLut, float2(i.uv1.x, 0.5)).r * ashfoxPomAo(ormh.r);
                if (!receiver) col.rgb = Irradiance(i, skyAo, transmission, col.rgb, rough, optics);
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
                    float cavity = 0.65 * ashfoxValueNoise(i.worldPos.xz * 0.22) + 0.35 * ashfoxValueNoise(i.worldPos.xz * 0.78);
                    float puddleMask = ashfoxWetPuddleMask(rainWet, uAshfoxPuddleCoverage, cavity, upFacing);
                    if (wetMask > 0.0 || puddleMask > 0.0)
                    {
                        float wetRough = rough;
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
                        if (receiver) return float4(wetN, ashfoxSsrReceiverWeight(wetRough, wetN.y));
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
                    return float4(n, ashfoxSsrReceiverWeight(rough, n.y));
                }
                col.rgb = lerp(col.rgb, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return col;
            }

            half4 frag(v2f i) : SV_Target { return shade(i, false); }
