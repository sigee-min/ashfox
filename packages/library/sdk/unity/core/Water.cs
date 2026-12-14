    [Serializable] internal sealed class WaterMaterial { public WaterExtras extras; }
    [Serializable] internal sealed class WaterExtras { public WaterIndex ashfoxWater; public SurfaceAtlas ashfoxTerrainArray; }
    [Serializable] internal sealed class SurfaceLayer { public string variation; public string surfaceClass; public string weatheringClass; public int borderLayer; }
    [Serializable] internal sealed class SurfaceAtlas { public SurfaceLayer[] layers; public float[] surfaceRects; public float uvScale; public int layerCount; public float[] pomDepthM; }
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

        internal static int FoamStyleIndex(string style) =>
            Array.IndexOf((object[])Array.Find(Water, row => row.Key == "foamStyle").Value, style);
    }
