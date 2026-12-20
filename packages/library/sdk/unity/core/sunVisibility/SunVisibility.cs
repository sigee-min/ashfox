using System;
using UnityEngine;

namespace Ashfox.Sdk.SunVisibility
{
    public static class AshfoxSunVisibility
    {
        public readonly struct SunVisibilityTierSpec
        {
            public readonly int BlockerTaps;
            public readonly int FilterTaps;
            public readonly int ShaftSteps;
            public readonly float ShaftScale;
            public readonly float DepthAtlasScale;
            public readonly float MaxPenumbraTexels;
            public readonly int CloudLayers;

            public SunVisibilityTierSpec(
                int blockerTaps,
                int filterTaps,
                int shaftSteps,
                float shaftScale,
                float depthAtlasScale,
                float maxPenumbraTexels,
                int cloudLayers)
            {
                BlockerTaps = blockerTaps;
                FilterTaps = filterTaps;
                ShaftSteps = shaftSteps;
                ShaftScale = shaftScale;
                DepthAtlasScale = depthAtlasScale;
                MaxPenumbraTexels = maxPenumbraTexels;
                CloudLayers = cloudLayers;
            }
        }

        public readonly struct SunVisibilityConfig
        {
            public readonly string Tier;
            public readonly float SolarAngularRadiusRad;
            public readonly float MaxPenumbraM;
            public readonly float ShaftExtinction;
            public readonly float ShaftAnisotropyG;
            public readonly float ShaftMaxDistM;
            public readonly float DepthRejectSigmaM;
            public readonly float CloudAltitudeM;
            public readonly float CloudCoverage;
            public readonly float CloudDensity;
            public readonly float Storm;
            public readonly float WindScaleX;
            public readonly float WindScaleZ;
            public readonly float ClockS;

            public SunVisibilityConfig(
                string tier,
                float solarAngularRadiusRad,
                float maxPenumbraM,
                float shaftExtinction,
                float shaftAnisotropyG,
                float shaftMaxDistM,
                float depthRejectSigmaM,
                float cloudAltitudeM,
                float cloudCoverage,
                float cloudDensity,
                float storm,
                float windScaleX,
                float windScaleZ,
                float clockS)
            {
                Tier = tier;
                SolarAngularRadiusRad = solarAngularRadiusRad;
                MaxPenumbraM = maxPenumbraM;
                ShaftExtinction = shaftExtinction;
                ShaftAnisotropyG = shaftAnisotropyG;
                ShaftMaxDistM = shaftMaxDistM;
                DepthRejectSigmaM = depthRejectSigmaM;
                CloudAltitudeM = cloudAltitudeM;
                CloudCoverage = cloudCoverage;
                CloudDensity = cloudDensity;
                Storm = storm;
                WindScaleX = windScaleX;
                WindScaleZ = windScaleZ;
                ClockS = clockS;
            }
        }

        /// <summary>
        /// Canonical Unity 6 mirror of packages/library/sdk/spec/sunVisibility/index.ts (#3048 Track B).
        /// Units: SI metres, radians, seconds, and linear radiance.
        /// </summary>
        public static class SunVisibilityMath
        {
            public const float DefaultAngularRadiusRad = 0.00465f;
            public const float MinAngularRadiusRad = 0.0005f;
            public const float MaxAngularRadiusRad = 0.05f;
            public const float MinPenumbraM = 0.01f;
            public const float MaxPenumbraM = 2.5f;
            public const float MinPenumbraTexels = 0.65f;
            public const float BiasScale = 0.85f;
            public const float NormalBiasTexels = 1.1f;
            public const float ShaftAnisotropyG = 0.72f;
            public const float ShaftExtinction = 0.008f;
            public const float ShaftMaxDistM = 140f;
            public const float DepthRejectSigmaM = 0.35f;
            public const float CloudAltMinM = 60f;
            public const float CloudAltMaxM = 1200f;
            public const float CloudRefAltM = 220f;

            private static readonly Vector2 Drift0 = new Vector2(0.009f, 0.0035f);
            private static readonly Vector2 Drift1 = new Vector2(0.015f, 0.0055f);
            private static readonly Vector2 Drift2 = new Vector2(0.024f, 0.007f);

            public static SunVisibilityTierSpec GetTier(string tier)
            {
                switch (tier)
                {
                    case "balanced": return new SunVisibilityTierSpec(4, 8, 6, 0.25f, 0.25f, 6f, 2);
                    case "high": return new SunVisibilityTierSpec(8, 12, 8, 0.25f, 0.25f, 8f, 2);
                    case "ultra": return new SunVisibilityTierSpec(12, 16, 12, 0.25f, 0.25f, 12f, 3);
                    case "mobile": return new SunVisibilityTierSpec(0, 0, 0, 0f, 0f, 0f, 1);
                    default: throw new ArgumentOutOfRangeException(nameof(tier), $"sunVisibility: unknown quality tier '{tier}'");
                }
            }

            private static float RequireBounded(string name, float value, float min, float max)
            {
                if (float.IsNaN(value) || float.IsInfinity(value) || value < min || value > max)
                    throw new ArgumentOutOfRangeException(name, $"sunVisibility: '{name}' must be in [{min}, {max}], got {value}");
                return value;
            }

            public static SunVisibilityConfig Validate(SunVisibilityConfig input)
            {
                _ = GetTier(input.Tier);
                return new SunVisibilityConfig(
                    input.Tier,
                    RequireBounded("solarAngularRadiusRad", input.SolarAngularRadiusRad, MinAngularRadiusRad, MaxAngularRadiusRad),
                    RequireBounded("maxPenumbraM", input.MaxPenumbraM, MinPenumbraM, 16f),
                    RequireBounded("shaftExtinction", input.ShaftExtinction, 0f, 1f),
                    RequireBounded("shaftAnisotropyG", input.ShaftAnisotropyG, -0.95f, 0.95f),
                    RequireBounded("shaftMaxDistM", input.ShaftMaxDistM, 1f, 500f),
                    RequireBounded("depthRejectSigmaM", input.DepthRejectSigmaM, 0.001f, 10f),
                    RequireBounded("cloudAltitudeM", input.CloudAltitudeM, CloudAltMinM, CloudAltMaxM),
                    RequireBounded("cloudCoverage", input.CloudCoverage, 0f, 1f),
                    RequireBounded("cloudDensity", input.CloudDensity, 0f, 10f),
                    RequireBounded("storm", input.Storm, 0f, 1f),
                    RequireBounded("windScaleX", input.WindScaleX, -64f, 64f),
                    RequireBounded("windScaleZ", input.WindScaleZ, -64f, 64f),
                    RequireBounded("clockS", input.ClockS, -1e7f, 1e7f));
            }

            public static float CascadeDepthBias(float texelWidthM, float depthSpanM, float biasScale = BiasScale)
            {
                float span = Mathf.Max(depthSpanM, 0.001f);
                return Mathf.Max(0.00005f, (Mathf.Max(texelWidthM, 0f) * biasScale) / span);
            }

            public static float LinearizeOrthoDepth(float depth01, float nearM, float farM)
                => nearM + Mathf.Clamp01(depth01) * Mathf.Max(farM - nearM, 0f);

            public static float LinearPenumbraMeters(float blockerDistM, float receiverDistM, float angularRadiusRad, float maxPenumbraM = MaxPenumbraM)
                => Mathf.Clamp(Mathf.Max(0f, receiverDistM - blockerDistM) * Mathf.Tan(angularRadiusRad), 0f, maxPenumbraM);

            public static float CascadePenumbraUv(float penumbraM, float orthoWidthM, float texelSize, float minTexels, float maxTexels)
                => Mathf.Clamp(Mathf.Max(0f, penumbraM) / Mathf.Max(orthoWidthM, 0.001f), minTexels * texelSize, maxTexels * texelSize);

            private static float Fract(float v) => v - Mathf.Floor(v);

            private static float Smoothstep(float e0, float e1, float x)
            {
                float t = Mathf.Clamp01((x - e0) / (e1 - e0));
                return t * t * (3f - 2f * t);
            }

            public static float CloudHash21(Vector2 p)
            {
                float x = Fract(p.x * 0.1031f);
                float y = Fract(p.y * 0.1031f);
                float z = Fract(p.x * 0.1031f);
                float d = x * (y + 33.33f) + y * (z + 33.33f) + z * (x + 33.33f);
                x += d; y += d; z += d;
                return Fract((x + y) * z);
            }

            public static float CloudValueNoise(Vector2 p)
            {
                float ix = Mathf.Floor(p.x);
                float iy = Mathf.Floor(p.y);
                float fx = p.x - ix;
                float fy = p.y - iy;
                float ux = fx * fx * (3f - 2f * fx);
                float uy = fy * fy * (3f - 2f * fy);
                float a = CloudHash21(new Vector2(ix, iy));
                float b = CloudHash21(new Vector2(ix + 1f, iy));
                float c = CloudHash21(new Vector2(ix, iy + 1f));
                float d = CloudHash21(new Vector2(ix + 1f, iy + 1f));
                return Mathf.Lerp(Mathf.Lerp(a, b, ux), Mathf.Lerp(c, d, ux), uy);
            }

            public static float CloudFbm3(Vector2 p)
            {
                float s = 0.55f * CloudValueNoise(p);
                Vector2 q = new Vector2(0.8f * p.x - 0.6f * p.y, 0.6f * p.x + 0.8f * p.y) * 2.04f + new Vector2(13.7f, 7.3f);
                s += 0.30f * CloudValueNoise(q);
                q = new Vector2(0.8f * q.x - 0.6f * q.y, 0.6f * q.x + 0.8f * q.y) * 2.03f + new Vector2(5.1f, 19.4f);
                s += 0.15f * CloudValueNoise(q);
                return s;
            }

            public static Vector2 CloudShadowUv(Vector3 worldPos, Vector3 sunDir, float cloudAltM, Vector2 layerScale, Vector2 driftRate, Vector2 offset, float clockS, Vector2 windScale)
            {
                float altScale = Mathf.Clamp(cloudAltM, CloudAltMinM, CloudAltMaxM) / CloudRefAltM;
                float sy = Mathf.Max(sunDir.y, 0.08f);
                float dist = Mathf.Max(0f, cloudAltM - worldPos.y) / sy;
                Vector2 hit = new Vector2(worldPos.x + sunDir.x * dist, worldPos.z + sunDir.z * dist);
                Vector2 dirXz = hit / (Mathf.Max(cloudAltM, 1f) * 1.15f);
                return new Vector2(
                    dirXz.x * (layerScale.x / altScale) + clockS * driftRate.x * windScale.x + offset.x,
                    dirXz.y * (layerScale.y / altScale) + clockS * driftRate.y * windScale.y + offset.y);
            }

            public static float CloudShadowTransmittance(Vector3 worldPos, Vector3 sunDir, float cloudAltM, float coverage, float density, float storm, float clockS, Vector2 windScale, int layerCount)
            {
                float s = Mathf.Clamp01(storm);
                float effCover = Mathf.Lerp(coverage, Mathf.Max(coverage, 0.88f), s);
                float effDensity = Mathf.Max(density, 0f) * (1f + s * 0.95f);
                if (sunDir.y <= 0.01f || effCover <= 0.001f || effDensity <= 0.001f || layerCount <= 0) return 1f;
                float oneMinusA = 1f;
                Vector2 uv0 = CloudShadowUv(worldPos, sunDir, cloudAltM, new Vector2(0.42f, 0.42f), Drift0, Vector2.zero, clockS, windScale);
                float thr0 = 0.66f - effCover * 0.42f;
                float d0 = Smoothstep(thr0, thr0 + 0.14f, CloudFbm3(uv0));
                oneMinusA *= 1f - (1f - Mathf.Exp(-d0 * effDensity * 1.65f));
                if (layerCount >= 2)
                {
                    Vector2 uv1 = CloudShadowUv(worldPos, sunDir, cloudAltM * 1.65f, new Vector2(0.72f / 1.65f, 0.72f / 1.65f), Drift1, new Vector2(3.7f, -2.1f), clockS, windScale);
                    float thr1 = 0.69f - effCover * 0.36f;
                    float d1 = Smoothstep(thr1, thr1 + 0.16f, CloudFbm3(uv1));
                    oneMinusA *= 1f - (1f - Mathf.Exp(-d1 * effDensity * 1.02f));
                }
                if (layerCount >= 3)
                {
                    Vector2 uv2 = CloudShadowUv(worldPos, sunDir, cloudAltM * 2.8f, new Vector2(1.45f / 2.8f, 0.55f / 2.8f), Drift2, new Vector2(-5.3f, 4.1f), clockS, windScale);
                    float thr2 = 0.72f - effCover * 0.30f;
                    float d2 = Smoothstep(thr2, thr2 + 0.18f, CloudFbm3(uv2));
                    oneMinusA *= 1f - (1f - Mathf.Exp(-d2 * effDensity * 0.52f));
                }
                float horizonFade = Smoothstep(0.01f, 0.14f, sunDir.y);
                float alpha = Mathf.Clamp(1f - oneMinusA, 0f, 0.92f) * horizonFade;
                return Mathf.Clamp01(1f - alpha * 0.72f);
            }

            public static float HenyeyGreensteinPhase(float cosTheta, float g)
            {
                float c = Mathf.Clamp(cosTheta, -1f, 1f);
                float gg = Mathf.Clamp(g, -0.95f, 0.95f);
                float g2 = gg * gg;
                return (1f - g2) / (12.566370614359172f * Mathf.Pow(Mathf.Max(1f + g2 - 2f * gg * c, 0.0001f), 1.5f));
            }

            public static Vector2 ShaftStep(float sunVis, float cloudTrans, float phase, float extinction, float stepLenM, float viewTrans)
            {
                float stepExt = Mathf.Max(extinction, 0f) * Mathf.Max(stepLenM, 0f);
                float stepTrans = Mathf.Exp(-stepExt);
                float scatter = viewTrans * Mathf.Clamp01(sunVis) * Mathf.Clamp01(cloudTrans) * Mathf.Max(phase, 0f) * (1f - stepTrans);
                return new Vector2(scatter, viewTrans * stepTrans);
            }

            public static float BilateralDepthWeight(float centerDepthM, float sampleDepthM, float sigmaM = DepthRejectSigmaM)
            {
                float r = Mathf.Abs(sampleDepthM - centerDepthM) / Mathf.Max(sigmaM, 0.0001f);
                return Mathf.Exp(-r * r * 0.5f);
            }
        }
    }
}
