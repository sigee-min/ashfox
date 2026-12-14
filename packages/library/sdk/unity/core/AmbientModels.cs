    [Serializable] public sealed class WorldAmbientEmitter
    {
        public string preset, shape, seed, lightRef;
        public float[] position, min, max;
        public float rateScale, radius;
        public int stageMask;
    }

    [Serializable] public sealed class WorldAmbientPreset
    {
        public float spawnRate, lifetime, sizeStart, sizeEnd, alphaStart, alphaEnd;
        public string colorStart, colorEnd, blend, sprite;
        public float buoyancy, drag, windCoupling, curlStrength, emissiveGain, softFade;
        public bool lit;
    }

    [Serializable] public sealed class WorldAmbientPresets
    {
        // @ashfox:presets
        private Dictionary<string, AmbientRule> bindings;

        internal void Bind(Dictionary<string, object> document)
        {
            var state = (Dictionary<string, object>)document["worldState"];
            if (!state.TryGetValue("life", out var life) ||
                !((Dictionary<string, object>)life).TryGetValue("ambientPresets", out var raw)) return;
            foreach (var pair in (Dictionary<string, object>)raw)
            {
                var row = (Dictionary<string, object>)pair.Value;
                if (!row.ContainsKey("initSpeedY")) continue;
                var preset = new WorldAmbientPreset {
                    // @ashfox:binding
                };
                bindings ??= new Dictionary<string, AmbientRule>();
                bindings.Add(pair.Key, new AmbientRule(preset, (float)(double)row["initSpeedY"],
                    (float)(double)row["spreadSpeed"], row.TryGetValue("condition", out var gate) ? (string)gate : "", "", ""));
            }
        }

        internal AmbientRule Resolve(string id)
        {
            if (bindings != null && bindings.TryGetValue(id, out var rule)) return rule;
            switch (id)
            {
                // @ashfox:rules
                default: throw new FormatException("Unknown ambient preset " + id);
            }
        }
    }

    internal readonly struct AmbientRule
    {
        internal readonly WorldAmbientPreset preset;
        internal readonly float vertical, spread;
        internal readonly string weather;
        private readonly string shape, pattern;

        internal AmbientRule(WorldAmbientPreset preset, float vertical, float spread,
            string weather, string shape, string pattern)
        {
            this.preset = preset;
            this.vertical = vertical;
            this.spread = spread;
            this.weather = weather;
            this.shape = shape;
            this.pattern = pattern;
        }

        internal bool Retired(WorldAmbientEmitter item) => item.shape == shape &&
            System.Text.RegularExpressions.Regex.IsMatch(item.seed, pattern);
    }

    internal struct ParticleSource
    {
        internal Vector4 origin, extent, start, end, physics, motion, appearance;

        private static Vector4 Tint(string hex, float alpha)
        {
            if (!ColorUtility.TryParseHtmlString(hex, out var color))
                throw new FormatException("Invalid ambient color " + hex);
            var rgb = color.linear;
            return new Vector4(rgb.r, rgb.g, rgb.b, alpha);
        }

        private static float Seed(string key)
        {
            uint hash = 2166136261;
            foreach (char c in key) hash = unchecked((hash ^ c) * 16777619);
            return (hash & 0xffffff) / 16777216f;
        }

        internal ParticleSource(AmbientRule rule, Bounds bounds, string seed, int mode)
        {
            var p = rule.preset;
            var center = bounds.center;
            var half = bounds.extents;
            origin = new Vector4(center.x, center.y, center.z, Seed(seed));
            extent = new Vector4(half.x, half.y, half.z, p.lifetime);
            start = Tint(p.colorStart, p.alphaStart);
            end = Tint(p.colorEnd, p.alphaEnd);
            physics = new Vector4(p.buoyancy, p.drag, p.windCoupling, p.curlStrength);
            motion = new Vector4(rule.vertical, rule.spread, p.sizeStart, p.sizeEnd);
            appearance = new Vector4(p.lit ? 1 : 0, p.emissiveGain, p.softFade, mode);
        }
    }

    internal sealed class AmbientRow
    {
        internal readonly Bounds bounds;
        internal readonly int index, count, stageMask, bucket;
        internal readonly string weather;

        internal AmbientRow(AmbientRule rule, WorldAmbientEmitter item, int index)
        {
            this.index = index;
            stageMask = item.stageMask;
            weather = rule.weather;
            bool point = item.shape == "point";
            var tuning = AshfoxSdkTuning.WORLD_AMBIENT_TUNING;
            if (point)
            {
                float radius = item.radius > 0 ? item.radius : tuning.pointRadiusM;
                bounds = new Bounds(AshfoxGltfSpace.ToUnity(item.position), Vector3.one * (2 * radius));
            }
            else
            {
                var a = AshfoxGltfSpace.ToUnity(item.min);
                var b = AshfoxGltfSpace.ToUnity(item.max);
                bounds = new Bounds((a + b) * 0.5f, Vector3.Max(a, b) - Vector3.Min(a, b));
            }
            var p = rule.preset;
            var span = bounds.size;
            float area = Mathf.Max(1f, span.x) * Mathf.Max(1f, span.z);
            float scale = point ? 1f : Mathf.Clamp(Mathf.Sqrt(area / tuning.volumeAreaM2),
                tuning.volumeScaleMin, tuning.volumeScaleMax);
            int cap = point ? tuning.pointParticleCap : tuning.volumeParticleCap;
            float demand = p.spawnRate * p.lifetime * item.rateScale * scale;
            count = Mathf.FloorToInt(Mathf.Clamp(demand, 1f, cap) + 0.5f);
            bucket = Bucket(p);
        }

        internal static int Bucket(WorldAmbientPreset p)
        {
            int shape = p.sprite switch {
                "puff" => 0, "voxel_cube" => 1, "cross_card" => 2, "shard" => 3,
                _ => throw new FormatException("Unknown ambient sprite")
            };
            return shape * 2 + (p.blend == "additive" ? 1 : 0);
        }
    }

    // Median split by center. Large surfaces occupy a single leaf even across chunk boundaries.
    internal sealed class AmbientTree
    {
        internal readonly Bounds bounds;
        internal readonly AmbientTree left, right;
        internal readonly AmbientRow row;

        internal AmbientTree(List<AmbientRow> rows, int first, int count)
        {
            bounds = rows[first].bounds;
            if (count == 1)
            {
                row = rows[first];
                return;
            }
            var region = bounds;
            for (int i = first + 1; i < first + count; i++) region.Encapsulate(rows[i].bounds);
            bounds = region;
            rows.Sort(first, count, region.size.x >= region.size.z ? ByX : ByZ);
            int half = count / 2;
            left = new AmbientTree(rows, first, half);
            right = new AmbientTree(rows, first + half, count - half);
        }

        private static readonly IComparer<AmbientRow> ByX = Order(0);
        private static readonly IComparer<AmbientRow> ByZ = Order(2);

        private static IComparer<AmbientRow> Order(int axis) =>
            Comparer<AmbientRow>.Create((a, b) => {
                int delta = a.bounds.center[axis].CompareTo(b.bounds.center[axis]);
                return delta != 0 ? delta : a.index.CompareTo(b.index);
            });
    }
