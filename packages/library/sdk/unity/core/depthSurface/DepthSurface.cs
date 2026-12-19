using UnityEngine;

namespace Ashfox.Sdk.DepthSurface
{
    /// <summary>
    /// Canonical Look P2-C producer for Unity 6 URP/Built-in:
    /// depth-writing POM step tiers (12/20/32), projection depth conventions,
    /// and pre-water snapshot / #3035 SSR handoff uniform binder.
    /// </summary>
    public static class AshfoxDepthSurface
    {
        public const int ContractVersion = 1;
        public const float MaxReliefDepthM = 0.05f;
        public const float MaxDepthRayOffsetM = 0.25f;
        public const float MinGrazingNDotV = 0.15f;
        public const float BevelWidthM = 0.035f;
        public const float BevelMaxTilt = 0.65f;
        public const float WaterUvMargin = 0.002f;
        public const float WaterForegroundBiasM = 0.015f;
        public const float WaterCenterBiasM = 0.025f;

        private static readonly int HasExternalSsrId = Shader.PropertyToID("_HasExternalSsr");
        private static readonly int SsrColorMapId = Shader.PropertyToID("_SsrColorMap");
        private static readonly int SsrWeightId = Shader.PropertyToID("_SsrWeight");

        public static int ResolvePomEffectiveSteps(int baseSteps)
        {
            if (baseSteps <= 0) return 0;
            if (baseSteps <= 6) return 12;
            if (baseSteps <= 8) return 20;
            return 32;
        }

        public static int TierPomSteps(string tierName)
        {
            switch (tierName)
            {
                case "balanced": return 12;
                case "high": return 20;
                case "ultra": return 32;
                default: return 0;
            }
        }

        public static void ApplyWaterSsrHandoff(Material material, Texture ssrTexture, float weight = 1f)
        {
            if (material == null) return;
            bool hasSsr = ssrTexture != null;
            material.SetFloat(HasExternalSsrId, hasSsr ? 1f : 0f);
            material.SetTexture(SsrColorMapId, ssrTexture);
            material.SetFloat(SsrWeightId, Mathf.Clamp01(weight));
        }
    }
}
