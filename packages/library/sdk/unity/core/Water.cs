    [Serializable] internal sealed class WaterMaterial { public WaterExtras extras; }
    [Serializable] internal sealed class WaterExtras { public WaterIndex ashfoxWater; public SurfaceAtlas ashfoxTerrainArray; }
    [Serializable] internal sealed class SurfaceLayer { public string variation; public string surfaceClass; public string weatheringClass; public int borderLayer; }
    [Serializable] internal sealed class SurfaceAtlas { public SurfaceLayer[] layers; public float[] surfaceRects; public float uvScale; public int layerCount; public float[] pomDepthM; }
    [Serializable] internal sealed class WaterIndex { [NonSerialized] public int? bodyIndex; }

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

        private static bool FiniteNonNeg(float v) => float.IsFinite(v) && v >= 0f;
        private static bool FiniteUnit(float v) => float.IsFinite(v) && v >= 0f && v <= 1f;
        private static bool FiniteVec3NonNeg(float[] v) =>
            v != null && v.Length == 3 && FiniteNonNeg(v[0]) && FiniteNonNeg(v[1]) && FiniteNonNeg(v[2]);

        /// <summary>Validates water optical coefficients before mutating materials; preserves valid zeros.</summary>
        internal string OpticsError()
        {
            if (string.IsNullOrEmpty(id)) return "water.id must be non-empty";
            if (!FiniteVec3NonNeg(extinctionPerMeter)) return "water.extinctionPerMeter must be 3 finite non-negative values";
            if (!FiniteVec3NonNeg(shoreExtinctionPerMeter)) return "water.shoreExtinctionPerMeter must be 3 finite non-negative values";
            if (!FiniteVec3NonNeg(scatterAlbedo)) return "water.scatterAlbedo must be 3 finite non-negative values";
            if (!FiniteNonNeg(fresnelF0) || !FiniteNonNeg(fresnelMax) || !FiniteNonNeg(minSurfaceAlpha)) return "water fresnel/alpha must be finite non-negative";
            if (!FiniteNonNeg(ggxRoughness) || !float.IsFinite(toksvigDistMeters) || toksvigDistMeters <= 0f || !FiniteNonNeg(toksvigRoughnessGain))
                return "water roughness/toksvig parameters invalid";
            if (!FiniteNonNeg(refractionStrength) || !FiniteNonNeg(causticStrength) || !FiniteNonNeg(foamStrength) ||
                !FiniteNonNeg(foamBandWidthM) || !FiniteNonNeg(foamPersistenceS) || !FiniteNonNeg(waveScale) ||
                !FiniteNonNeg(choppiness) || !FiniteNonNeg(flowSpeedScale) || !FiniteNonNeg(godRayStrength))
                return "water surface optical coefficients must be finite non-negative";
            if (!FiniteUnit(clarity) || !FiniteUnit(underwaterClarity)) return "water clarity must be in [0, 1]";
            if (FoamStyleIndex(foamStyle) < 0) return "water.foamStyle is unsupported";
            return null;
        }

        internal static ResolvedWater ResolveBody(ResolvedWater[] bodies, int bodyIndex)
        {
            if (bodies == null || bodyIndex < 0 || bodyIndex >= bodies.Length || bodies[bodyIndex] == null)
                throw new FormatException("Invalid water bodyIndex: " + bodyIndex);
            var err = bodies[bodyIndex].OpticsError();
            if (err != null) throw new FormatException(err);
            return bodies[bodyIndex];
        }

        /// <summary>Validates explicit per-slot body indices against manifest water records before binding.</summary>
        internal static ResolvedWater[] ResolveSlotBodies(ResolvedWater[] manifestBodies, int?[] slotBodies, int slotCount, string owner = "water renderer")
        {
            if (slotCount < 0)
                throw new FormatException("Invalid water slot count " + slotCount + " for " + owner + ".");
            if (slotBodies == null)
                throw new FormatException("Missing water body metadata for " + owner + ".");
            if (slotBodies.Length < slotCount)
                throw new FormatException("Incomplete water body mapping for " + owner + ": " + slotBodies.Length + " mapping(s) for " + slotCount + " material slot(s).");
            var resolved = new ResolvedWater[slotCount];
            for (int i = 0; i < slotCount; i++)
            {
                if (!slotBodies[i].HasValue)
                    throw new FormatException("Missing water bodyIndex for " + owner + " slot " + i + ".");
                resolved[i] = ResolveBody(manifestBodies, slotBodies[i].Value);
            }
            return resolved;
        }

        /// <summary>Beer-Lambert RGB transmittance for actual scene water depth in metres; never invents depth.</summary>
        internal static float[] TransmittanceRgb(float[] extinctionPerMeter, float depthMeters)
        {
            if (!FiniteVec3NonNeg(extinctionPerMeter))
                throw new ArgumentException("extinctionPerMeter must be 3 finite non-negative values", nameof(extinctionPerMeter));
            if (!FiniteNonNeg(depthMeters))
                throw new ArgumentException("depthMeters must be finite and non-negative", nameof(depthMeters));
            return new[] {
                (float)Math.Exp(-extinctionPerMeter[0] * depthMeters),
                (float)Math.Exp(-extinctionPerMeter[1] * depthMeters),
                (float)Math.Exp(-extinctionPerMeter[2] * depthMeters),
            };
        }
    }
