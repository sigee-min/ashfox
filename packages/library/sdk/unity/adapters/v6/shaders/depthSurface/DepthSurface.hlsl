#ifndef ASHFOX_DEPTH_SURFACE_INCLUDED
#define ASHFOX_DEPTH_SURFACE_INCLUDED

// Unity 6 Look P2-C producer include (depth-writing POM + water refraction/SSR handoff).

float ashfoxDsPomEffectiveSteps(float baseSteps)
{
    if (baseSteps <= 0.0) return 0.0;
    if (baseSteps <= 6.0) return 12.0;
    if (baseSteps <= 8.0) return 20.0;
    return 32.0;
}

float ashfoxDsPomDepthOffsetM(float hitNorm, float depthM, float nDotV)
{
    float h = clamp(hitNorm, 0.0, 1.0);
    float d = max(depthM, 0.0);
    if (h <= 0.0 || d <= 0.0) return 0.0;
    return min(h * d / max(nDotV, 0.15), min(d * 4.0, 0.25));
}

float ashfoxDsPomProjectedDepth(float viewZ, float deltaRayM, float p22, float p23, int reversedDepth, int isOrtho)
{
    float zNew = max(viewZ, 0.001) + max(deltaRayM, 0.0);
    float clipZ = p22 * (-zNew) + p23;
    float clipW = isOrtho != 0 ? 1.0 : zNew;
    float ndcZ = clipZ / clipW;
    return clamp(reversedDepth == 0 ? ndcZ * 0.5 + 0.5 : ndcZ, 0.0, 1.0);
}

bool ashfoxDsWaterUvInside(float2 uv, float margin)
{
    return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

float3 ashfoxDsWaterCompositeOnce(float3 body, float3 envMiss, float3 ssrRgb, float ssrConf, float fresnelWeight, float3 sunSpec)
{
    float3 refl = lerp(envMiss, ssrRgb, saturate(ssrConf));
    return lerp(body, refl, saturate(fresnelWeight)) + sunSpec;
}

bool ashfoxDsPomUseDepthWrite(float nearestDistM, float maxReliefDepthM, float viewportHeightPx, float proj11, float fadeEndM, int isOrtho)
{
    if (maxReliefDepthM <= 0.0 || viewportHeightPx <= 0.0 || proj11 == 0.0 || fadeEndM <= 0.0) return false;
    float d = max(nearestDistM, 0.001);
    if (isOrtho == 0 && d >= fadeEndM) return false;
    float projScalePx = 0.5 * viewportHeightPx * abs(proj11);
    float dispPx = isOrtho != 0 ? maxReliefDepthM * projScalePx : (maxReliefDepthM * projScalePx) / d;
    return dispPx > 0.5;
}

float ashfoxDsPomEffectiveReliefM(float tileMaxReliefM, float nearestDistM, float fadeStartM, float fadeEndM, int isOrtho)
{
    if (tileMaxReliefM <= 0.0 || fadeEndM <= 0.0) return 0.0;
    if (isOrtho != 0) return tileMaxReliefM;
    float distFade = 1.0 - smoothstep(fadeStartM, max(fadeEndM, fadeStartM + 0.001), nearestDistM);
    return tileMaxReliefM * distFade;
}

// 0 = near (POM + self-shadow + SV_Depth), 1 = mid (POM + self-shadow, early-Z), 2 = far (early-Z, no POM).
int ashfoxDsPomVariant(float nearestDistM, float tileMaxReliefM, float viewportHeightPx, float proj11, float fadeStartM, float fadeEndM, int isOrtho)
{
    if (fadeEndM <= 0.0 || (isOrtho == 0 && nearestDistM >= fadeEndM)) return 2;
    float eff = ashfoxDsPomEffectiveReliefM(tileMaxReliefM, nearestDistM, fadeStartM, fadeEndM, isOrtho);
    return ashfoxDsPomUseDepthWrite(nearestDistM, eff, viewportHeightPx, proj11, fadeEndM, isOrtho) ? 0 : 1;
}

#endif
