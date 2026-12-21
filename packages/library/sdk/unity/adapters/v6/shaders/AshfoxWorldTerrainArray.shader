Shader "Ashfox/WorldTerrainArray"
{
    Properties
    {
        _BaseArr ("Base Texture2DArray", 2DArray) = "" {}
        _OrmhArr ("ORMH Texture2DArray", 2DArray) = "" {}
        _NormArr ("Normal Texture2DArray", 2DArray) = "" {}
        _AoLut ("AO LUT", 2D) = "white" {}
        _TileSize ("Tile pixels", Float) = 1
        _PomScale ("POM Height Scale", Range(0, 0.05)) = 0
        _PomFadeStart ("POM Fade Start", Float) = 5.0
        _PomFadeEnd ("POM Fade End", Float) = 10.0
        _UvScale ("UV Scale", Float) = 0.00390625
        _MacroScales ("Macro Scales (24m, 96m)", Vector) = (24.0, 96.0, 0.0, 0.0)
        _AshfoxHasSkyExposure ("Has Sky Exposure", Float) = 0
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" "RenderPipeline"="UniversalPipeline" }
        HLSLINCLUDE
            // @ashfox:tuning
            TEXTURE2D_ARRAY(_BaseArr); SAMPLER(sampler_BaseArr);
            TEXTURE2D_ARRAY(_OrmhArr); SAMPLER(sampler_OrmhArr);
            TEXTURE2D_ARRAY(_NormArr); SAMPLER(sampler_NormArr);
            float _AshfoxPomSteps, _AshfoxPomShadowSteps;
            float4 _AshfoxDepths[256], _AshfoxSunColor;
            TEXTURE2D(_AoLut); SAMPLER(sampler_AoLut);

            CBUFFER_START(UnityPerMaterial)
                float _PomScale, _TileSize;
                float _PomFadeStart;
                float _PomFadeEnd;
                float _UvScale;
                float4 _MacroScales;
                float _AshfoxHasSkyExposure;
            CBUFFER_END

            float _AshfoxPomEnable;
            float _AshfoxPomProjScalePx;
            float _AshfoxCameraSubterranean;
            float _AshfoxSubOpeningCount;
            float4 _AshfoxSubOpenings[32];
            float _AshfoxSubZoneCount;
            float4 _AshfoxSubZonesXZ[16];
            float4 _AshfoxSubZonesY[16];
            float4 _AshfoxSunDir;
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
            TEXTURE2D(_AshfoxShoreMap); SAMPLER(sampler_AshfoxShoreMap);
            float4 _AshfoxShoreBounds;
            float4 _AshfoxShoreRange;
            float uAshfoxRainIntensity;
            float uAshfoxSurfaceWetness;
            float uAshfoxPuddleCoverage;
            float uAshfoxRippleTime;
            TEXTURE2D(_AshfoxGiPacked); SAMPLER(sampler_AshfoxGiPacked);
            float4 _AshfoxGiAtlasSize;
            float _AshfoxGiReady;
            float4 _AshfoxGiGrid;
            float4 _AshfoxGiOrigin;
            float4x4 _AshfoxGiInvWorld;
            float4 _AshfoxGiBrickKeys[64];

            float4 ashfoxSampleVoxelGi(float3 worldPos)
            {
                int count = (int)(_AshfoxGiOrigin.w + 0.5);
                if (_AshfoxGiReady <= 0.5 || count <= 0) return float4(0.0, 0.0, 0.0, 0.0);
                float core = max(_AshfoxGiGrid.x, 1.0);
                float halo = max(_AshfoxGiGrid.y, 0.0);
                float stride = core + halo * 2.0;
                float scale = max(_AshfoxGiGrid.z, 0.0001);
                float cols = max(_AshfoxGiGrid.w, 1.0);
                float3 localPos = mul(_AshfoxGiInvWorld, float4(worldPos, 1.0)).xyz;
                localPos.x = -localPos.x;
                float3 cellF = (localPos - _AshfoxGiOrigin.xyz) / scale;
                float3 brickF = floor(cellF / core);
                float slot = -1.0;
                for (int bi = 0; bi < 64; bi++)
                {
                    if (bi >= count) break;
                    float4 entry = _AshfoxGiBrickKeys[bi];
                    float3 d = entry.xyz - brickF;
                    if (dot(d, d) < 0.25) { slot = entry.w; break; }
                }
                if (slot < -0.5) return float4(0.0, 0.0, 0.0, 0.0);
                float3 lc = floor(cellF - brickF * core) + halo;
                if (lc.x < 0.0 || lc.x >= stride || lc.y < 0.0 || lc.y >= stride || lc.z < 0.0 || lc.z >= stride) return float4(0.0, 0.0, 0.0, 0.0);
                float sliceW = stride * stride;
                float2 tc = float2(fmod(slot, cols) * sliceW + lc.y * stride + lc.x, floor(slot / cols) * stride + lc.z);
                float2 atlasSz = max(_AshfoxGiAtlasSize.xy, float2(1.0, 1.0));
                if (tc.x < 0.0 || tc.x >= atlasSz.x || tc.y < 0.0 || tc.y >= atlasSz.y) return float4(0.0, 0.0, 0.0, 0.0);
                return SAMPLE_TEXTURE2D_LOD(_AshfoxGiPacked, sampler_AshfoxGiPacked, (tc + float2(0.5, 0.5)) / atlasSz, 0.0);
            }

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

            float2 ashfoxLinMul(float4 lin, float2 v) {
              return float2(lin.x * v.x + lin.z * v.y, lin.y * v.x + lin.w * v.y);
            }

            float2 ashfoxLinMulT(float4 lin, float2 v) {
              return float2(lin.x * v.x + lin.y * v.y, lin.z * v.x + lin.w * v.y);
            }

            int ashfoxHexPlaneId(float3 worldNormal) {
              float3 a = abs(worldNormal);
              if (a.y >= a.x && a.y >= a.z) return worldNormal.y >= 0.0 ? 2 : 3;
              if (a.x >= a.z) return worldNormal.x >= 0.0 ? 0 : 1;
              return worldNormal.z >= 0.0 ? 4 : 5;
            }

            float2 ashfoxHexPlaneUv(float3 worldPos, float3 worldNormal) {
              float3 a = abs(worldNormal);
              if (a.y >= a.x && a.y >= a.z) return worldPos.xz;
              if (a.x >= a.z) return float2(worldNormal.x >= 0.0 ? -worldPos.z : worldPos.z, -worldPos.y);
              return float2(worldNormal.z >= 0.0 ? worldPos.x : -worldPos.x, -worldPos.y);
            }

            // Skewed equilateral triangular lattice over hexagonal neighborhoods.
            // Weights are C5-continuous across every edge, normalized, and invariant across chunk origins and negative coordinates.
            void ashfoxHexLattice(float2 worldUv, out int2 v1, out int2 v2, out int2 v3, out float3 weights) {
              float freq = 0.85;
              float2 p = float2(worldUv.x - worldUv.y * 0.57735027, worldUv.y * 1.15470054) * freq;
              float2 base = floor(p);
              float2 f = p - base;
              int2 ibase = int2(int(base.x), int(base.y));
              float3 w;
              if (f.x + f.y <= 1.0) {
                v1 = ibase;
                v2 = ibase + int2(1, 0);
                v3 = ibase + int2(0, 1);
                w = float3(1.0 - f.x - f.y, f.x, f.y);
              } else {
                v1 = ibase + int2(1, 1);
                v2 = ibase + int2(1, 0);
                v3 = ibase + int2(0, 1);
                w = float3(f.x + f.y - 1.0, 1.0 - f.y, 1.0 - f.x);
              }
              w = max(w, float3(0.0, 0.0, 0.0));
              float3 w2 = w * w;
              w = w2 * w2 * w2;
              weights = w / max(w.x + w.y + w.z, 0.000001);
            }

            // Deterministic per-vertex stochastic tap: continuous rotation+offset for offset-only natural ground (mask==4u),
            // orthogonal quarter-turn/mirror basis for discrete architectural/tile materials.
            float2 ashfoxHexTap(float2 worldUv, float2 dx, float2 dy, int2 cell, int plane, uint mask, out float2 tapDx, out float2 tapDy, out float4 lin) {
              uint h = ashfoxBlockHash(int3(cell.x, plane, cell.y));
              float2 offset = float2(0.0, 0.0);
              if (mask == 4u) {
                float angle = float(h & 1023u) * 0.00613592315;
                float ca = cos(angle);
                float sa = sin(angle);
                lin = float4(ca, sa, -sa, ca);
                offset = float2(float((h >> 10u) & 1023u), float((h >> 20u) & 1023u)) / 1024.0;
              } else {
                float2 c0 = ashfoxUvLinear(float2(1.0, 0.0), h, mask, 0.0);
                float2 c1 = ashfoxUvLinear(float2(0.0, 1.0), h, mask, 0.0);
                lin = float4(c0.x, c0.y, c1.x, c1.y);
                if ((mask & 4u) != 0u) {
                  offset = float2(float((h >> 8u) & 255u), float((h >> 16u) & 255u)) / 256.0;
                }
              }
              tapDx = ashfoxLinMul(lin, dx);
              tapDy = ashfoxLinMul(lin, dy);
              return ashfoxLinMul(lin, worldUv) + offset;
            }

            float ashfoxSurfaceMacroSignal(float3 worldPos, float2 macroScales) {
              float microNoise = ashfoxValueNoise(worldPos.xz / 6.0 + worldPos.y * 0.03 + float2(5.7, 13.4)) * 2.0 - 1.0;
              float nearNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
              float farNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.y, 1.0) + float2(17.3, 9.1)) * 2.0 - 1.0;
              float microW = 0.35;
              return clamp((1.0 - microW) * (0.65 * nearNoise + 0.35 * farNoise) + microW * microNoise, -1.0, 1.0);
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
              return (sampleHeight - rayHeight) * 3.0 / max(t, 0.05);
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
              return lerp(1.0, clamp(ao, 0.0, 1.0), 0.85);
            }

            // Gentle angle-aware direct crevice attenuation: exposed faces (ao=1) stay 1.0,
            // grazing light deepens cavities slightly more than overhead light.
            float ashfoxPomDirectCrevice(float ao, float nDotL) {
              if (nDotL <= 0.0) return 1.0;
              float cavity = 1.0 - clamp(ao, 0.0, 1.0);
              float strength = lerp(0.45, 0.18, clamp(nDotL, 0.0, 1.0));
              return clamp(1.0 - cavity * strength, 0.55, 1.0);
            }

            // Smooth grazing transition for bounded deep POM self-shadowing across oblique view/sun angles.
            float ashfoxPomGrazingShadowFade(float nDotV, float nDotL) {
              return smoothstep(0.05, 0.14, nDotV) * smoothstep(0.01, 0.08, nDotL);
            }

            // Canonical distant POM fade shared across terrain adapters.
            float ashfoxPomDistanceFade(float dist, float fadeStart, float fadeEnd) {
              return 1.0 - smoothstep(fadeStart, max(fadeEnd, fadeStart + 0.001), dist);
            }

            // Bounded deep POM self-shadowing factor for recessed masonry/wood relief under low-angle light.
            float ashfoxPomDeepShadow(float baseTransmission, float hitDepth, float nDotL, float fade) {
              if (nDotL <= 0.0 || fade <= 0.0) return 1.0;
              float reliefMask = smoothstep(0.03, 0.34, hitDepth);
              float angleWeight = lerp(1.0, 0.45, clamp(nDotL, 0.0, 1.0));
              float occluded = smoothstep(0.0, 0.55, clamp(1.0 - baseTransmission, 0.0, 1.0));
              float deepened = lerp(baseTransmission, 0.18, reliefMask * angleWeight * occluded);
              return lerp(1.0, max(deepened, 0.18), fade);
            }

            // Darkens ambient bounce inside recessed mortar/bevel cavities while preserving raised faces.
            float ashfoxPomCavityAmbient(float ao, float heightNorm, float sunTransmission) {
              float crevice = 1.0 - clamp(ao, 0.0, 1.0);
              float low = 1.0 - smoothstep(0.14, 0.56, clamp(heightNorm, 0.0, 1.0));
              float occ = clamp(1.0 - sunTransmission, 0.0, 1.0);
              return clamp(1.0 - max(crevice * (0.45 + 0.55 * low), occ * low * 0.55), 0.22, 1.0);
            }

            // Physical backlit edge rim highlight derived strictly from surface normal, height, and cavity AO.
            // Recessed mortar/cracks stay deeply shadowed while raised beveled edges catch low backlight.
            float ashfoxPomBacklitRim(float3 n, float3 viewDir, float3 sunDir, float heightNorm, float ao) {
              float backAlign = pow(clamp(dot(-viewDir, sunDir), 0.0, 1.0), 3.0);
              if (backAlign <= 0.001) return 0.0;
              float fresnel = pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 4.0);
              float raisedEdge = smoothstep(0.46, 0.72, clamp(heightNorm, 0.0, 1.0));
              float exposed = smoothstep(0.55, 0.92, clamp(ao, 0.0, 1.0));
              return clamp(backAlign * fresnel * raisedEdge * exposed * 0.28, 0.0, 0.42);
            }

            // Legacy normal.a = 255 has bit 6 clear and MUST evaluate to basin potential 0.
            float ashfoxPomBasinPotential(float normalAlpha, uint surfaceFlags) {
              return (surfaceFlags & 64u) != 0u ? clamp(normalAlpha, 0.0, 1.0) : 0.0;
            }

            float ashfoxSurfacePorosity(uint surfaceFlags, float fallbackPorosity) {
              return (surfaceFlags & 64u) != 0u
                ? float((surfaceFlags >> 7u) & 255u) / 255.0
                : clamp(fallbackPorosity, 0.0, 1.0);
            }

            float ashfoxSurfacePuddleAffinity(uint surfaceFlags, float fallbackAffinity) {
              return (surfaceFlags & 64u) != 0u
                ? float((surfaceFlags >> 15u) & 255u) / 255.0
                : clamp(fallbackAffinity, 0.0, 1.0);
            }

            // Single canonical pooled coverage from static basin potential, surface affinity/porosity,
            // runtime wetness, and puddle level. Flat or dry surfaces strictly stay 0.
            float ashfoxPooledPuddleCoverage(float basinPotential, float affinity, float porosity, float wetness, float puddleLevel, float upFacing) {
              float w = clamp(wetness, 0.0, 1.0);
              float lvl = clamp(puddleLevel, 0.0, 1.0);
              float pot = clamp(basinPotential, 0.0, 1.0);
              float aff = clamp(affinity, 0.0, 1.0);
              if (w <= 0.001 || lvl <= 0.001 || pot <= 0.001 || aff <= 0.001) return 0.0;
              float up = smoothstep(0.82, 0.97, upFacing);
              float drain = 1.0 - 0.35 * clamp(porosity, 0.0, 1.0);
              float drive = w * lvl * aff * drain;
              float threshold = 1.0 - drive;
              return up * w * smoothstep(threshold - 0.12, threshold + 0.12, pot);
            }

            // Phase 2 depth-writing POM step tiers: maps base tier steps (0/6/8/16) to 0/12/20/32.
            float ashfoxPomEffectiveSteps(float baseSteps) {
              if (baseSteps <= 0.0) return 0.0;
              if (baseSteps <= 6.0) return 12.0;
              if (baseSteps <= 8.0) return 20.0;
              return 32.0;
            }

            // Bounded view-ray displacement in metres for depth-writing POM (safe at grazing angles).
            float ashfoxPomDepthOffsetM(float hitNorm, float depthM, float nDotV) {
              float h = clamp(hitNorm, 0.0, 1.0);
              float d = max(depthM, 0.0);
              if (h <= 0.0 || d <= 0.0) return 0.0;
              float raw = h * d / max(nDotV, 0.15);
              return min(raw, min(d * 4.0, 0.25));
            }

            // Exact projected fragment depth: reversedDepth 0 = GL [-1,1]->[0,1], 1 = reversed-Z [1..0], 2 = [0..1].
            float ashfoxPomProjectedDepth(float viewZ, float deltaRayM, float p22, float p32, int reversedDepth, int isOrtho) {
              float zNew = max(viewZ, 0.001) + max(deltaRayM, 0.0);
              float clipZ = p22 * (-zNew) + p32;
              float clipW = isOrtho != 0 ? 1.0 : zNew;
              float ndcZ = clipZ / clipW;
              return clamp(reversedDepth == 0 ? ndcZ * 0.5 + 0.5 : ndcZ, 0.0, 1.0);
            }

            // Tangent-space normal slope derived from refined physical height finite differences.
            float2 ashfoxPomHeightGradient(float hL, float hR, float hD, float hU, float texelSizeM, float depthM, float fade) {
              float scale = max(depthM, 0.0) * clamp(fade, 0.0, 1.0) / max(2.0 * max(texelSizeM, 0.001), 0.002);
              return clamp(float2((hL - hR) * scale, (hD - hU) * scale), float2(-1.5, -1.5), float2(1.5, 1.5));
            }

            // Bounded world-unit micro-bevel tilt strictly on exposed (convex) block edges; shared/concave stay 0.
            float2 ashfoxPomExposedBevel(float4 edgeDist, uint4 edgeKinds, uint convexKind, float widthM, float maxTilt) {
              float w = max(widthM, 0.001);
              float cap = max(maxTilt, 0.0);
              float b0 = edgeKinds.x == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.x, 0.0))) : 0.0;
              float b1 = edgeKinds.y == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.y, 0.0))) : 0.0;
              float b2 = edgeKinds.z == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.z, 0.0))) : 0.0;
              float b3 = edgeKinds.w == convexKind ? (1.0 - smoothstep(0.0, w, max(edgeDist.w, 0.0))) : 0.0;
              return clamp(float2((b1 - b0) * cap, (b3 - b2) * cap), float2(-cap, -cap), float2(cap, cap));
            }

            // Distance-weighted contact self-shadow for recessed ledges near the refined POM hit.
            float ashfoxPomContactShadow(float obstruction, float hitDepth, float nDotL, float minT, float fade) {
              if (nDotL <= 0.0 || fade <= 0.0) return 1.0;
              float occ = clamp(obstruction, 0.0, 1.0);
              float nearW = 1.0 - smoothstep(0.01, 0.12, max(minT, 0.0));
              float relief = smoothstep(0.02, 0.28, clamp(hitDepth, 0.0, 1.0));
              float weight = occ * relief * (0.45 + 0.55 * nearW) * 0.82;
              return lerp(1.0, clamp(1.0 - weight, 0.14, 1.0), clamp(fade, 0.0, 1.0));
            }

            // Continuous displacement fade across on-screen relief [0.5, 1.5] px so near and far variants meet with no seam.
            float ashfoxPomDispFade(float distM, float reliefDepthM, float projScalePx, int isOrtho) {
              if (projScalePx <= 0.0) return 1.0;
              float denom = isOrtho != 0 ? 1.0 : max(distM, 0.001);
              float dispPx = max(reliefDepthM, 0.0) * projScalePx / denom;
              return smoothstep(0.5, 1.5, dispPx);
            }
            // @ashfox:generated-end terrainPom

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

            // @ashfox:terrain-lit
        ENDHLSL
        Pass
        {
            Tags { "LightMode"="UniversalForwardOnly" }
            HLSLPROGRAM
            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE _MAIN_LIGHT_SHADOWS_SCREEN
            #pragma multi_compile_fragment _ _SHADOWS_SOFT
            #pragma multi_compile_fragment _ _SCREEN_SPACE_OCCLUSION
            #pragma multi_compile _ _ADDITIONAL_LIGHTS
            #pragma multi_compile_fragment _ _ADDITIONAL_LIGHT_SHADOWS
            #pragma multi_compile_fragment _ ASHFOX_POM_MID ASHFOX_POM_DEPTH_WRITE
            #pragma vertex vert
            #pragma fragment frag
            #pragma target 4.5
            #pragma multi_compile_instancing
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
            #pragma multi_compile_fragment _ ASHFOX_POM_MID ASHFOX_POM_DEPTH_WRITE
            #if defined(ASHFOX_POM_DEPTH_WRITE)
            float4 Receiver(v2f i, out float outDepth : SV_Depth) : SV_Target
            {
                return shade(i, true, outDepth);
            }
            #else
            float4 Receiver(v2f i) : SV_Target
            {
                float unusedDepth;
                return shade(i, true, unusedDepth);
            }
            #endif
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
            #pragma multi_compile_instancing
            struct ShadowVertex { float3 position : POSITION; UNITY_VERTEX_INPUT_INSTANCE_ID };
            float4 vertShadow(ShadowVertex v) : SV_POSITION
            {
                UNITY_SETUP_INSTANCE_ID(v);
                return TransformObjectToHClip(v.position);
            }
            float4 fragShadow() : SV_Target { return 0; }
            ENDHLSL
        }
    }
}
