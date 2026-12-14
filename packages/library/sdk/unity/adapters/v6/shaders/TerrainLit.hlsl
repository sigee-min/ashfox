            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float2 uv2 : TEXCOORD2;
                float4 lightSt : TEXCOORD5;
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
                o.vAshfoxMacroVal = ashfoxMacroValue(worldPos, _MacroScales.xy);
                float skyAccess = ashfoxComputeSubSkyAccess(worldPos);
                o.vSkyAccess = skyAccess;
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

            float3 Irradiance(v2f i, float ao, float transmission)
            {
                float3 n = normalize(i.worldNorm);
                float4 coord = TransformWorldToShadowCoord(i.worldPos);
                Light sun = GetMainLight(coord);
                float visibility = min(sun.shadowAttenuation, transmission);
                float3 direct = sun.color * visibility * sun.distanceAttenuation * saturate(dot(n, sun.direction));
                for (uint index = 0; index < GetAdditionalLightsCount(); ++index)
                {
                    Light pointLight = AshfoxAdditional(index, i.worldPos, half4(1,1,1,1));
                    direct += LightingLambert(pointLight.color, pointLight.direction, n) *
                        pointLight.distanceAttenuation * pointLight.shadowAttenuation;
                }
                AmbientOcclusionFactor ssao = GetScreenSpaceAmbientOcclusion(GetNormalizedScreenSpaceUV(i.pos));
                float3 indirect = SampleSH(n) * i.bake.rgb * i.vSkyAccess * min(ao, ssao.indirectAmbientOcclusion);
                return direct + indirect;
            }

            half4 shade(v2f i, bool receiver)
            {
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 255.0);
                float dist = sqrt(dot(i.tView,i.tView));
                bool farTier = dist > ASHFOX_POM_MID_TIER_MAX_M;
                float transmission;
                float2 sampleUv = Relief(i, layer, dist, transmission);
                half4 col = _BaseArr.Sample(sampler_BaseArr, float3(sampleUv, layer));
                float4 ormh = _OrmhArr.Sample(sampler_OrmhArr, float3(sampleUv, layer));
                if (!farTier)
                {
                    float3 mapN = _NormArr.Sample(sampler_NormArr, float3(sampleUv, layer)).xyz * 2.0 - 1.0;
                    col.rgb *= saturate(0.85 + 0.15 * mapN.z);
                }
                float macro = i.vAshfoxMacroVal;
                float3 macroTint = lerp(float3(0.97, 0.99, 1.02), float3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
                float skyAo = SAMPLE_TEXTURE2D(_AoLut, sampler_AoLut, float2(i.uv1.x, 0.5)).r * ashfoxPomAo(ormh.r);
                col.rgb *= (1.0 + 0.07 * macro) * macroTint;
                col.rgb *= Irradiance(i, skyAo, transmission);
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
                    return float4(n, ashfoxSsrReceiverWeight(clamp(ormh.g * (1.0 - 0.06 * macro), 0.08, 0.98), n.y));
                }
                col.rgb = lerp(col.rgb, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return col;
            }

            half4 frag(v2f i) : SV_Target { return shade(i, false); }
