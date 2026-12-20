namespace Ashfox.Sdk.DepthSurface
{
    /// <summary>
    /// Canonical Look P2-C producer for Unity 6 URP/Built-in:
    /// depth-writing POM step tiers (12/20/32), dual-variant early-Z selection rule,
    /// projection depth conventions, and pre-water snapshot / #3035 SSR handoff binder.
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
        public const float PomDepthSwitchMinPx = 0.5f;
        public const float PomDepthSwitchFullPx = 1.5f;
        public const float PomDepthSwitchStartM = 5.0f;
        public const float PomDepthSwitchEndM = 10.0f;
        public const string PomDepthWriteKeyword = "ASHFOX_POM_DEPTH_WRITE";
        public const string PomMidKeyword = "ASHFOX_POM_MID";

        private static readonly int HasExternalSsrId = UnityEngine.Shader.PropertyToID("_HasExternalSsr");
        private static readonly int SsrColorMapId = UnityEngine.Shader.PropertyToID("_SsrColorMap");
        private static readonly int SsrWeightId = UnityEngine.Shader.PropertyToID("_SsrWeight");
        private static readonly int PomProjScalePxId = UnityEngine.Shader.PropertyToID("_AshfoxPomProjScalePx");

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

        public static bool ShouldUseDepthWritePom(
            float nearestDistM,
            float maxReliefDepthM,
            float viewportHeightPx,
            float proj11,
            float fadeEndM = PomDepthSwitchEndM,
            bool isOrtho = false
        )
        {
            if (maxReliefDepthM <= 0f || viewportHeightPx <= 0f || proj11 == 0f || fadeEndM <= 0f)
                return false;
            float d = nearestDistM < 0.001f ? 0.001f : nearestDistM;
            if (!isOrtho && d >= fadeEndM) return false;
            float projScalePx = 0.5f * viewportHeightPx * UnityEngine.Mathf.Abs(proj11);
            float dispPx = isOrtho ? maxReliefDepthM * projScalePx : (maxReliefDepthM * projScalePx) / d;
            return dispPx > PomDepthSwitchMinPx;
        }

        public static float EvalEffectivePomReliefM(
            float tileMaxReliefDepthM,
            float nearestDistM,
            float fadeStartM = PomDepthSwitchStartM,
            float fadeEndM = PomDepthSwitchEndM,
            bool isOrtho = false
        )
        {
            if (tileMaxReliefDepthM <= 0f || fadeEndM <= 0f) return 0f;
            if (isOrtho) return tileMaxReliefDepthM;
            float denom = fadeEndM - fadeStartM > 0.001f ? fadeEndM - fadeStartM : 0.001f;
            float t = UnityEngine.Mathf.Clamp01((nearestDistM - fadeStartM) / denom);
            float distFade = 1f - t * t * (3f - 2f * t);
            return tileMaxReliefDepthM * distFade;
        }

        public static float ComputeTileMaxReliefDepth(
            float[] layerDepthsM,
            int[] referencedLayers,
            int[] borderLayers = null
        )
        {
            if (layerDepthsM == null || referencedLayers == null) return 0f;
            float maxD = 0f;
            for (int i = 0; i < referencedLayers.Length; i++)
            {
                int l = referencedLayers[i];
                if (l >= 0 && l < layerDepthsM.Length && layerDepthsM[l] > maxD)
                    maxD = layerDepthsM[l];
                if (borderLayers != null && l >= 0 && l < borderLayers.Length)
                {
                    int b = borderLayers[l];
                    if (b >= 0 && b < layerDepthsM.Length && layerDepthsM[b] > maxD)
                        maxD = layerDepthsM[b];
                }
            }
            return maxD;
        }

        /// <summary>Returns 0 (near: POM + shadow + SV_Depth), 1 (mid: POM + shadow, early-Z), or 2 (far).</summary>
        public static int SelectPomDepthVariant(
            float nearestDistM,
            float tileMaxReliefDepthM,
            float viewportHeightPx,
            float proj11,
            float fadeStartM = PomDepthSwitchStartM,
            float fadeEndM = PomDepthSwitchEndM,
            bool isOrtho = false
        )
        {
            if (fadeEndM <= 0f || (!isOrtho && nearestDistM >= fadeEndM)) return 2;
            float eff = EvalEffectivePomReliefM(tileMaxReliefDepthM, nearestDistM, fadeStartM, fadeEndM, isOrtho);
            return ShouldUseDepthWritePom(nearestDistM, eff, viewportHeightPx, proj11, fadeEndM, isOrtho) ? 0 : 1;
        }

        public static int SelectTerrainVariant(
            UnityEngine.Renderer renderer,
            UnityEngine.Material nearMat,
            UnityEngine.Material midMat,
            UnityEngine.Material farMat,
            UnityEngine.Camera camera,
            float tileMaxReliefDepthM,
            float fadeStartM = PomDepthSwitchStartM,
            float fadeEndM = PomDepthSwitchEndM
        )
        {
            if (renderer == null || camera == null) return 2;
            float heightPx = camera.pixelHeight;
            float proj11 = UnityEngine.Mathf.Abs(camera.projectionMatrix.m11);
            bool isOrtho = camera.orthographic;
            float projScalePx = 0.5f * heightPx * proj11;
            if (nearMat != null)
            {
                nearMat.EnableKeyword(PomDepthWriteKeyword);
                nearMat.DisableKeyword(PomMidKeyword);
                nearMat.SetFloat(PomProjScalePxId, projScalePx);
            }
            if (midMat != null)
            {
                midMat.DisableKeyword(PomDepthWriteKeyword);
                midMat.EnableKeyword(PomMidKeyword);
                midMat.SetFloat(PomProjScalePxId, projScalePx);
            }
            if (farMat != null)
            {
                farMat.DisableKeyword(PomDepthWriteKeyword);
                farMat.DisableKeyword(PomMidKeyword);
            }
            float dist = UnityEngine.Mathf.Sqrt(renderer.bounds.SqrDistance(camera.transform.position));
            int variant = SelectPomDepthVariant(dist, tileMaxReliefDepthM, heightPx, proj11, fadeStartM, fadeEndM, isOrtho);
            UnityEngine.Material next = variant == 0 ? nearMat : (variant == 1 ? midMat : farMat);
            if (next != null && renderer.sharedMaterial != next) renderer.sharedMaterial = next;
            return variant;
        }

        public static bool SelectTerrainMaterial(
            UnityEngine.Renderer renderer,
            UnityEngine.Material nearMat,
            UnityEngine.Material farMat,
            UnityEngine.Camera camera,
            float maxReliefDepthM,
            float fadeEndM = PomDepthSwitchEndM
        )
        {
            if (renderer == null || camera == null) return false;
            float heightPx = camera.pixelHeight;
            float proj11 = UnityEngine.Mathf.Abs(camera.projectionMatrix.m11);
            bool isOrtho = camera.orthographic;
            if (nearMat != null)
            {
                nearMat.EnableKeyword(PomDepthWriteKeyword);
                nearMat.SetFloat(PomProjScalePxId, 0.5f * heightPx * proj11);
            }
            if (farMat != null) farMat.DisableKeyword(PomDepthWriteKeyword);
            float dist = UnityEngine.Mathf.Sqrt(renderer.bounds.SqrDistance(camera.transform.position));
            bool useNear = ShouldUseDepthWritePom(dist, maxReliefDepthM, heightPx, proj11, fadeEndM, isOrtho);
            UnityEngine.Material next = useNear ? nearMat : farMat;
            if (next != null && renderer.sharedMaterial != next) renderer.sharedMaterial = next;
            return useNear;
        }

        public static void ApplyWaterSsrHandoff(UnityEngine.Material material, UnityEngine.Texture ssrTexture, float weight = 1f)
        {
            if (material == null) return;
            bool hasSsr = ssrTexture != null;
            material.SetFloat(HasExternalSsrId, hasSsr ? 1f : 0f);
            material.SetTexture(SsrColorMapId, ssrTexture);
            material.SetFloat(SsrWeightId, UnityEngine.Mathf.Clamp01(weight));
        }
    }
}
