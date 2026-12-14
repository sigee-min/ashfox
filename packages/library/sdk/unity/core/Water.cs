    [Serializable] internal sealed class WaterMaterial { public WaterExtras extras; }
    [Serializable] internal sealed class WaterExtras { public WaterIndex ashfoxWater; }
    [Serializable] internal sealed class WaterIndex { public int bodyIndex; }

    [Serializable] public sealed class ResolvedWater
    {
        public string id, kind, preset, foamStyle;
        public float[] extinctionPerMeter, shoreExtinctionPerMeter, scatterAlbedo;
        public float fresnelF0, fresnelMax, minSurfaceAlpha, ggxRoughness, toksvigDistMeters, toksvigRoughnessGain;
        public float refractionStrength, causticStrength, foamStrength, foamBandWidthM, foamPersistenceS;
        public float waveScale, choppiness, flowSpeedScale, clarity, godRayStrength, underwaterClarity;

        // @ashfox:water-rules

        internal static string ManifestError(Dictionary<string, object> manifest)
        {
            if (!manifest.TryGetValue("water", out object value)) return null;
            var bodies = (List<object>)value;
            var ids = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < bodies.Count; i++)
            {
                string path = "water[" + i + "]";
                string error = AshfoxWorldWire.RecordError(bodies[i], Water, path, true);
                if (error != null) return error;
                var record = (Dictionary<string, object>)bodies[i];
                if (!ids.Add((string)record["id"])) return path + " duplicates id";
                if ((double)record["clarity"] > 1 || (double)record["underwaterClarity"] > 1)
                    return path + " clarity outside [0,1]";
            }
            return null;
        }

        private static Vector4 Rgb(float[] v) => new Vector4(v[0], v[1], v[2], 0);

        internal static void Bind(ResolvedWater resolved, Material m)
        {
            m.name = resolved.id + " (" + resolved.kind + ", " + resolved.preset + ")";
            m.SetVector("_Extinction", Rgb(resolved.extinctionPerMeter));
            m.SetVector("_ShoreExtinction", Rgb(resolved.shoreExtinctionPerMeter));
            m.SetVector("_ScatterAlbedo", Rgb(resolved.scatterAlbedo));
            m.SetFloat("_FresnelF0", resolved.fresnelF0);
            m.SetFloat("_FresnelMax", resolved.fresnelMax);
            m.SetFloat("_MinAlpha", resolved.minSurfaceAlpha);
            m.SetFloat("_Roughness", resolved.ggxRoughness);
            m.SetFloat("_ToksvigDistance", resolved.toksvigDistMeters);
            m.SetFloat("_ToksvigGain", resolved.toksvigRoughnessGain);
            m.SetFloat("_Refraction", resolved.refractionStrength);
            m.SetFloat("_CausticsStrength", resolved.causticStrength);
            m.SetFloat("_FoamStyle", Array.IndexOf((object[])Array.Find(Water, row => row.Key == "foamStyle").Value, resolved.foamStyle));
            m.SetFloat("_FoamStrength", resolved.foamStrength);
            m.SetFloat("_FoamBand", resolved.foamBandWidthM);
            m.SetFloat("_FoamPersistence", resolved.foamPersistenceS);
            m.SetFloat("_WaveHeight", resolved.waveScale);
            m.SetFloat("_Choppiness", resolved.choppiness);
            m.SetFloat("_FlowSpeed", resolved.flowSpeedScale);
            m.SetFloat("_Clarity", resolved.clarity);
            m.SetFloat("_GodRayStrength", resolved.godRayStrength);
            m.SetFloat("_UnderwaterClarity", resolved.underwaterClarity);
        }
    }
