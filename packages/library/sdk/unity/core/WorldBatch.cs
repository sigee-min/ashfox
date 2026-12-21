        public static int ReadAshfoxTier(Transform t)
        {
            if (t == null) return -1;
            var meta = t.GetComponent<AshfoxNodeMeta>();
            return meta != null && meta.ashfoxTier >= 0 && meta.ashfoxTier <= 2 ? meta.ashfoxTier : -1;
        }

        public static string ReadAshfoxRole(Transform t)
        {
            if (t == null) return "";
            var meta = t.GetComponent<AshfoxNodeMeta>();
            return meta != null && !string.IsNullOrEmpty(meta.ashfoxRole) ? meta.ashfoxRole : "";
        }

        private static bool AnyAncestor(Transform t, Transform stop, Func<AshfoxNodeMeta, bool> pred)
        {
            for (var cur = t; cur != null && cur != stop; cur = cur.parent)
            {
                var meta = cur.GetComponent<AshfoxNodeMeta>();
                if (meta != null && pred(meta)) return true;
            }
            return false;
        }

        public static bool IsUnderRole(Transform t, Transform stop, string role) =>
            AnyAncestor(t, stop, m => m.ashfoxRole == role);

        public static Transform FindInstancedScatterOwner(Transform t)
        {
            for (var cur = t; cur != null; cur = cur.parent)
            {
                var meta = cur.GetComponent<AshfoxNodeMeta>();
                if (meta != null && meta.ashfoxInstancedScatter) return cur;
            }
            return null;
        }

        public static bool IsUnderLodTier(Transform t, Transform stop, int tier) =>
            AnyAncestor(t, stop, m => m.ashfoxTier >= 0 && m.ashfoxTier <= 2 && m.ashfoxTier == tier);

        public static bool HasNoShadowMeta(Transform t, Transform stop) =>
            AnyAncestor(t, stop, m => m.hasCastShadow && !m.ashfoxCastShadow);

        public static bool IsGroundFloraRenderer(Renderer r)
        {
            if (r == null) return false;
            if (IsUnderRole(r.transform, null, "flora_ground")) return true;
            foreach (var m in r.sharedMaterials)
                if (m != null && NormalizeMaterialName(m.name) == "world_flora_mask") return true;
            return false;
        }

        [Flags]
        internal enum ScopeFlags { None = 0, InteriorProps = 1, HorizonOrNoShadow = 2, Lod1 = 4, Lod2 = 8, Water = 16, FloraGround = 32, LeafBlock = 64 }

        private static ScopeFlags ApplyMetaFlags(AshfoxNodeMeta m, ScopeFlags f)
        {
            if (m.ashfoxTier == 1) f |= ScopeFlags.Lod1;
            else if (m.ashfoxTier == 2) f |= ScopeFlags.Lod2;
            string role = m.ashfoxRole;
            if (role == "water") f |= ScopeFlags.Water;
            else if (role == "flora_ground") f |= ScopeFlags.FloraGround;
            else if (role == "leaf_block") f |= ScopeFlags.LeafBlock;
            return f;
        }

        internal static void ScanScope(GameObject scope, List<(Renderer r, AshfoxNodeMeta meta, Transform scatterOwner, ScopeFlags flags)> renderers, List<(Transform tr, Vector3 pos)> interiorProps, Dictionary<Transform, Transform[]> lodGroups)
        {
            if (scope == null) return;
            var root = scope.transform;
            var baseFlags = ScopeFlags.None;
            Transform baseScatter = null;
            for (var cur = root.parent; cur != null; cur = cur.parent)
            {
                var meta = cur.GetComponent<AshfoxNodeMeta>();
                if (meta == null) continue;
                baseFlags = ApplyMetaFlags(meta, baseFlags);
                if (baseScatter == null && meta.ashfoxInstancedScatter) baseScatter = cur;
            }
            void Walk(Transform cur, ScopeFlags flags, Transform scatterOwner)
            {
                var meta = cur.GetComponent<AshfoxNodeMeta>();
                if (meta != null)
                {
                    string role = meta.ashfoxRole;
                    if (interiorProps != null && role == "interior_props" && (flags & ScopeFlags.InteriorProps) == 0)
                        interiorProps.Add((cur, cur.position));
                    if (lodGroups != null && meta.ashfoxTier >= 0 && meta.ashfoxTier <= 2 && cur.parent != null)
                    {
                        if (!lodGroups.TryGetValue(cur.parent, out var slots)) lodGroups[cur.parent] = slots = new Transform[3];
                        if (slots[meta.ashfoxTier] == null) slots[meta.ashfoxTier] = cur;
                    }
                    if (cur != root)
                    {
                        if (role == "interior_props") flags |= ScopeFlags.InteriorProps;
                        if (role == "horizon" || (meta.hasCastShadow && !meta.ashfoxCastShadow)) flags |= ScopeFlags.HorizonOrNoShadow;
                    }
                    flags = ApplyMetaFlags(meta, flags);
                    if (meta.ashfoxInstancedScatter) scatterOwner = cur;
                }
                if (renderers != null) { var r = cur.GetComponent<Renderer>(); if (r != null) renderers.Add((r, meta, scatterOwner, flags)); }
                for (int i = 0; i < cur.childCount; i++) Walk(cur.GetChild(i), flags, scatterOwner);
            }
            Walk(root, baseFlags, baseScatter);
        }

        public static bool ShouldDisableShadows(Renderer r, Transform stop)
        {
            if (r == null) return false;
            if (AnyAncestor(r.transform, stop, m => (m.hasCastShadow && !m.ashfoxCastShadow) || m.ashfoxTier == 2 || m.ashfoxRole == "horizon" || m.ashfoxRole == "interior_props" || m.ashfoxRole == "flora_ground"))
                return true;
            foreach (var m in r.sharedMaterials)
                if (m != null && NormalizeMaterialName(m.name) == "world_flora_mask") return true;
            return false;
        }

        public static float[] ComputeLodScreenHeights(int count, float[] distances = null, float radius = 0f)
        {
            if (count <= 1) return new[] { 0f };
            if (count == 2) return new[] { DefaultLodTransitionHeights[0], 0f };
            if (distances == null || distances.Length < 3 || radius <= 0f)
                return new[] { DefaultLodTransitionHeights[0], DefaultLodTransitionHeights[1], DefaultLodTransitionHeights[2] };
            float d1 = distances[1] > 0f ? distances[1] : RingMetresPerBlockM;
            float d2 = distances[2] > d1 ? distances[2] : RingMetresPerBlockM * 4f;
            float tanHalf = 0.577350269f;
            float h0 = Mathf.Clamp(radius / ((d1 + radius) * tanHalf), 0.25f, 0.72f);
            float h1 = Mathf.Clamp(radius / ((d2 + radius) * tanHalf), 0.08f, h0 - 0.08f);
            return new[] { h0, h1, 0f };
        }

        public static int AttachLodGroups(GameObject scope, float[] distances = null, float radius = 0f)
        {
            if (scope == null) return 0;
            var groups = new Dictionary<Transform, Transform[]>();
            ScanScope(scope, null, null, groups);
            return AttachLodGroupsFromMap(groups, distances, radius);
        }

        internal static int AttachLodGroupsFromMap(Dictionary<Transform, Transform[]> groups, float[] distances = null, float radius = 0f)
        {
            int attached = 0;
            foreach (var kv in groups)
            {
                var slots = kv.Value;
                var activeTiers = new List<Renderer[]>();
                for (int t = 0; t < 3; t++)
                {
                    if (slots[t] == null) continue;
                    var rawRs = slots[t].GetComponentsInChildren<Renderer>(true);
                    var filtered = new List<Renderer>(rawRs.Length);
                    for (int ri = 0; ri < rawRs.Length; ri++)
                        if (rawRs[ri] != null && !IsGroundFloraRenderer(rawRs[ri])) filtered.Add(rawRs[ri]);
                    var rs = filtered.ToArray();
                    if (t == 2)
                        foreach (var r in rs) if (r != null) r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                    if (rs.Length > 0) activeTiers.Add(rs);
                }
                if (activeTiers.Count < 2) continue;
                var heights = ComputeLodScreenHeights(activeTiers.Count, distances, radius);
                var lods = new LOD[activeTiers.Count];
                for (int i = 0; i < activeTiers.Count; i++)
                    lods[i] = new LOD(heights[i], activeTiers[i]);
                var lg = kv.Key.GetComponent<LODGroup>() ?? kv.Key.gameObject.AddComponent<LODGroup>();
                lg.SetLODs(lods);
                lg.RecalculateBounds();
                attached++;
            }
            return attached;
        }

        public static void ShareTemplateMeshes(GameObject instance, Dictionary<string, Mesh> sharedMeshes, string prefix)
        {
            if (instance == null || sharedMeshes == null) return;
            foreach (var mf in instance.GetComponentsInChildren<MeshFilter>(true))
            {
                if (mf == null || mf.sharedMesh == null) continue;
                string key = prefix + "|" + mf.gameObject.name + "|" + mf.sharedMesh.name;
                if (sharedMeshes.TryGetValue(key, out var canonical) && canonical != null) mf.sharedMesh = canonical;
                else sharedMeshes[key] = mf.sharedMesh;
            }
        }

        public static void CollectInteriorProps(GameObject scope, List<(Transform tr, Vector3 pos)> dst)
        {
            if (scope == null || dst == null) return;
            ScanScope(scope, null, dst, null);
        }

        public static float ChunkDistanceSq(AshfoxWorldChunkMeta meta, int cx, int cz, float manifestSize, float chunkSize, float gltfX, float worldZ)
        {
            float minX, maxX, minZ, maxZ;
            if (meta != null && meta.boundsMin != null && meta.boundsMax != null && meta.boundsMin.Length >= 3 && meta.boundsMax.Length >= 3)
            {
                minX = meta.boundsMin[0]; maxX = meta.boundsMax[0];
                minZ = meta.boundsMin[2]; maxZ = meta.boundsMax[2];
            }
            else
            {
                float half = manifestSize * 0.5f;
                minX = -half + cx * chunkSize; maxX = minX + chunkSize;
                minZ = -half + cz * chunkSize; maxZ = minZ + chunkSize;
            }
            float dx = Mathf.Max(minX - gltfX, 0f, gltfX - maxX);
            float dz = Mathf.Max(minZ - worldZ, 0f, worldZ - maxZ);
            return dx * dx + dz * dz;
        }
    }
    // @ashfox:world-wire
    [Serializable] public sealed class AshfoxVoxelGiChunkMeta { public int schemaVersion; public int cx; public int cz; public float cellScaleM; public float[] boundsMin = Array.Empty<float>(); public float[] boundsMax = Array.Empty<float>(); public bool valid; public int brickCore; public int brickHalo; public bool staticBounceExcluded = true; }
    [Serializable] public sealed class AshfoxWorldChunkMeta { public int cx; public int cz; public float[] boundsMin = Array.Empty<float>(); public float[] boundsMax = Array.Empty<float>(); public float heightMin; public float heightMax; public float[] lodDistances = Array.Empty<float>(); public int navRes; public string[] zoneIds = Array.Empty<string>(); public int landmarkCount; public string subBinPath = ""; public int subSpanCount; public string giBinPath = ""; public int giBrickCount = -1; public AshfoxVoxelGiChunkMeta voxelGi; public AshfoxWorldBoxCollider[] boxColliders = Array.Empty<AshfoxWorldBoxCollider>(); }
    [Serializable] public sealed class AshfoxWorldPlacement { public string settlement = ""; public string structure = ""; public string alias = ""; public float[] position = Array.Empty<float>(); public float facingDeg; }
    [Serializable] public sealed class AshfoxWorldSettlement { public string name = ""; public AshfoxWorldPlacement[] placements = Array.Empty<AshfoxWorldPlacement>(); }
    [Serializable] public sealed class AshfoxWorldCaveOpening { public string kind = ""; public float[] position = Array.Empty<float>(); public float radius; }
    [Serializable] public sealed class AshfoxWorldCaveChamber { public string id = ""; public float[] at = Array.Empty<float>(); public float[] size = Array.Empty<float>(); }
    [Serializable] public sealed class AshfoxWorldCave { public string name = ""; public string profile = ""; public string lighting = ""; public bool connectRoads; public float[] entrance = Array.Empty<float>(); public float[] exit = Array.Empty<float>(); public float radius; public AshfoxWorldCaveChamber[] chambers = Array.Empty<AshfoxWorldCaveChamber>(); public AshfoxWorldCaveOpening[] openings = Array.Empty<AshfoxWorldCaveOpening>(); }
    [Serializable] public sealed class AshfoxWorldNavNode { public string id = ""; public string kind = ""; public float[] position = Array.Empty<float>(); }
    [Serializable] public sealed class AshfoxWorldNavEdge { public string from = ""; public string to = ""; public float cost; public string kind = ""; }
    [Serializable] public sealed class AshfoxWorldNavGraph { public AshfoxWorldNavNode[] nodes = Array.Empty<AshfoxWorldNavNode>(); public AshfoxWorldNavEdge[] edges = Array.Empty<AshfoxWorldNavEdge>(); }
    [Serializable] public sealed class AshfoxWorldZoneBounds { public float minX; public float minZ; public float maxX; public float maxZ; }
    [Serializable] public sealed class AshfoxWorldEncounterEntry { public string model = ""; public double weight = 1.0; public int countMin = 1; public int countMax = 1; public string time = "any"; public int crowd; }
    [Serializable] public sealed class AshfoxWorldEncounterSpec { public float cooldown = 30f; public int maxActive = 4; public AshfoxWorldEncounterEntry[] entries = Array.Empty<AshfoxWorldEncounterEntry>(); }
    [Serializable] public sealed class AshfoxWorldZone { public string name = ""; public string kind = ""; public AshfoxWorldZoneBounds bounds = new AshfoxWorldZoneBounds(); public float danger; public AshfoxWorldEncounterSpec encounter; [NonSerialized] public readonly List<Vector3> spawnPoints = new List<Vector3>(); }
    [Serializable] public sealed class AshfoxWorldPlayableBounds { public float[] min = Array.Empty<float>(); public float[] max = Array.Empty<float>(); }
    [Serializable] public sealed class AshfoxGrade
    {
        public float[] coolRgb, warmRgb;
        public float saturation, shadowFade, highlightFade, wetRoughnessFloor;
        [NonSerialized] public bool hasSaturation, hasShadowFade, hasHighlightFade, hasWetRoughnessFloor;

        internal static float RequireRange(Dictionary<string, object> raw, string key, string label, float min, float max)
        {
            if (!raw.TryGetValue(key, out var val) || !(val is double d) || !double.IsFinite(d))
                throw new FormatException(label + "." + key + " must be a finite number");
            float f = (float)d;
            if (!float.IsFinite(f) || f < min || f > max)
                throw new FormatException(label + "." + key + " must be in [" + min + ", " + max + "]");
            return f;
        }

        internal static string CheckRange(float v, string label, float min, float max) =>
            !float.IsFinite(v) || v < min || v > max ? label + " must be finite and in [" + min + ", " + max + "]" : null;

        internal void Bind(Dictionary<string, object> raw)
        {
            hasSaturation = raw.ContainsKey("saturation");
            saturation = hasSaturation ? RequireRange(raw, "saturation", "grade", 0f, float.MaxValue) : 0f;
            hasShadowFade = raw.ContainsKey("shadowFade");
            shadowFade = hasShadowFade ? RequireRange(raw, "shadowFade", "grade", 0f, 1f) : 0f;
            hasHighlightFade = raw.ContainsKey("highlightFade");
            highlightFade = hasHighlightFade ? RequireRange(raw, "highlightFade", "grade", 0f, 1f) : 0f;
            hasWetRoughnessFloor = raw.ContainsKey("wetRoughnessFloor");
            wetRoughnessFloor = hasWetRoughnessFloor ? RequireRange(raw, "wetRoughnessFloor", "grade", 0f, 1f) : 0f;
        }

        internal string Validate() =>
            (hasSaturation ? CheckRange(saturation, "grade.saturation", 0f, float.MaxValue) : null)
            ?? (hasShadowFade ? CheckRange(shadowFade, "grade.shadowFade", 0f, 1f) : null)
            ?? (hasHighlightFade ? CheckRange(highlightFade, "grade.highlightFade", 0f, 1f) : null)
            ?? (hasWetRoughnessFloor ? CheckRange(wetRoughnessFloor, "grade.wetRoughnessFloor", 0f, 1f) : null);
    }
    [Serializable] public sealed class AshfoxClouds
    {
        public float coverage, altitude, density, contrast;
        [NonSerialized] public bool hasDensity, hasContrast;

        internal void Bind(Dictionary<string, object> raw)
        {
            coverage = AshfoxGrade.RequireRange(raw, "coverage", "clouds", 0f, 1f);
            altitude = AshfoxGrade.RequireRange(raw, "altitude", "clouds", -float.MaxValue, float.MaxValue);
            hasDensity = raw.ContainsKey("density");
            density = hasDensity ? AshfoxGrade.RequireRange(raw, "density", "clouds", 0f, float.MaxValue) : 0f;
            hasContrast = raw.ContainsKey("contrast");
            contrast = hasContrast ? AshfoxGrade.RequireRange(raw, "contrast", "clouds", 0f, float.MaxValue) : 0f;
        }

        internal string Validate() =>
            AshfoxGrade.CheckRange(coverage, "clouds.coverage", 0f, 1f)
            ?? AshfoxGrade.CheckRange(altitude, "clouds.altitude", -float.MaxValue, float.MaxValue)
            ?? (hasDensity ? AshfoxGrade.CheckRange(density, "clouds.density", 0f, float.MaxValue) : null)
            ?? (hasContrast ? AshfoxGrade.CheckRange(contrast, "clouds.contrast", 0f, float.MaxValue) : null);
    }
    [Serializable] public sealed class AshfoxWeather
    {
        public float rain, wetness, puddleLevel, rippleRate;

        internal void Bind(Dictionary<string, object> raw)
        {
            rain = AshfoxGrade.RequireRange(raw, "rain", "weather", 0f, 1f);
            wetness = AshfoxGrade.RequireRange(raw, "wetness", "weather", 0f, 1f);
            puddleLevel = AshfoxGrade.RequireRange(raw, "puddleLevel", "weather", 0f, 1f);
            rippleRate = AshfoxGrade.RequireRange(raw, "rippleRate", "weather", 0f, float.MaxValue);
        }

        internal string Validate() =>
            AshfoxGrade.CheckRange(rain, "weather.rain", 0f, 1f)
            ?? AshfoxGrade.CheckRange(wetness, "weather.wetness", 0f, 1f)
            ?? AshfoxGrade.CheckRange(puddleLevel, "weather.puddleLevel", 0f, 1f)
            ?? AshfoxGrade.CheckRange(rippleRate, "weather.rippleRate", 0f, float.MaxValue);
    }
    [Serializable] public sealed class AshfoxValleyMist { public float altitude, density; }
    [Serializable] public sealed class AshfoxAtmosphere
    {
        public float exposureEv, nightEmissiveGain, sunElevationDeg, sunAzimuthDeg;
        public float alpenglow, mieHalo, fogDensity, fogHeightFalloff;
        public string fogColor;
        public float[] blockLightRgb, sunKeyRgb, skyBounceRgb, groundBounceRgb;
        public AshfoxGrade grade;
        public AshfoxClouds clouds;
        public AshfoxValleyMist valleyMist;
        public AshfoxWeather weather;

        private static string CheckRgb(float[] rgb, string label, float maxVal)
        {
            if (rgb == null) return null;
            if (rgb.Length != 3) return label + " must contain 3 values";
            for (int i = 0; i < 3; i++)
                if (!float.IsFinite(rgb[i]) || rgb[i] < 0f || rgb[i] > maxVal)
                    return label + "[" + i + "] must be finite and in [0, " + maxVal + "]";
            return null;
        }

        internal string Validate() =>
            AshfoxGrade.CheckRange(exposureEv, "atmosphere.exposureEv", -float.MaxValue, float.MaxValue)
            ?? AshfoxGrade.CheckRange(nightEmissiveGain, "atmosphere.nightEmissiveGain", 0f, float.MaxValue)
            ?? AshfoxGrade.CheckRange(sunElevationDeg, "atmosphere.sunElevationDeg", -float.MaxValue, float.MaxValue)
            ?? AshfoxGrade.CheckRange(sunAzimuthDeg, "atmosphere.sunAzimuthDeg", -float.MaxValue, float.MaxValue)
            ?? AshfoxGrade.CheckRange(alpenglow, "atmosphere.alpenglow", -float.MaxValue, float.MaxValue)
            ?? AshfoxGrade.CheckRange(mieHalo, "atmosphere.mieHalo", -float.MaxValue, float.MaxValue)
            ?? AshfoxGrade.CheckRange(fogDensity, "atmosphere.fogDensity", 0f, float.MaxValue)
            ?? AshfoxGrade.CheckRange(fogHeightFalloff, "atmosphere.fogHeightFalloff", 0f, float.MaxValue)
            ?? CheckRgb(sunKeyRgb, "atmosphere.sunKeyRgb", float.MaxValue)
            ?? CheckRgb(skyBounceRgb, "atmosphere.skyBounceRgb", float.MaxValue)
            ?? CheckRgb(groundBounceRgb, "atmosphere.groundBounceRgb", 255f)
            ?? CheckRgb(blockLightRgb, "atmosphere.blockLightRgb", 255f)
            ?? (valleyMist != null ? (AshfoxGrade.CheckRange(valleyMist.altitude, "valleyMist.altitude", -float.MaxValue, float.MaxValue) ?? AshfoxGrade.CheckRange(valleyMist.density, "valleyMist.density", 0f, 1f)) : null)
            ?? grade?.Validate()
            ?? clouds?.Validate()
            ?? weather?.Validate();

        internal void BindWeatherAndClouds(Dictionary<string, object> raw)
        {
            AshfoxGrade nextGrade = grade;
            if (raw.TryGetValue("grade", out var gv) && gv is Dictionary<string, object> gd)
            {
                nextGrade = new AshfoxGrade { coolRgb = grade?.coolRgb, warmRgb = grade?.warmRgb };
                nextGrade.Bind(gd);
            }
            AshfoxClouds nextClouds = clouds;
            if (raw.TryGetValue("clouds", out var cv) && cv is Dictionary<string, object> cd)
            {
                nextClouds = new AshfoxClouds();
                nextClouds.Bind(cd);
            }
            AshfoxWeather nextWeather = null;
            if (raw.TryGetValue("weather", out var wv) && wv is Dictionary<string, object> wd)
            {
                nextWeather = new AshfoxWeather();
                nextWeather.Bind(wd);
            }
            grade = nextGrade;
            clouds = nextClouds;
            weather = nextWeather;
        }
    }
    [Serializable] public sealed class AshfoxWorldCameraSpawn { public ResolvedCamera camera { get; internal set; } public float[] position = Array.Empty<float>(); public float[] target = Array.Empty<float>(); public float fovDeg = 46f; public float minDistance = 6f; public float maxDistance = 300f; }
    [Serializable] public sealed class AshfoxWorldManifest
    {
        public ResolvedWater[] water = Array.Empty<ResolvedWater>();
        public float waterFlowSpeed = 1f;
        public int schemaVersion = 1; public string id = ""; public bool streaming; public float size; public float chunkSize; public int chunksPerAxis;
        public AshfoxAtmosphere atmosphere;
        public AshfoxWorldPlayableBounds playableBounds = new AshfoxWorldPlayableBounds(); public AshfoxWorldCameraSpawn cameraSpawn = new AshfoxWorldCameraSpawn();
        public float heightMin; public float heightMax; public float seaLevel; public string horizonFile = ""; public string canopyFile = ""; public AshfoxWorldHeightBinFormat heightBin = new AshfoxWorldHeightBinFormat();
        public AshfoxWorldState worldState = new AshfoxWorldState(); public AshfoxWorldNavGraph navGraph = new AshfoxWorldNavGraph();
        public AshfoxWorldCave[] caves = Array.Empty<AshfoxWorldCave>();
        public AshfoxWorldSettlement[] settlements = Array.Empty<AshfoxWorldSettlement>();
        public AshfoxWorldZone[] zones = Array.Empty<AshfoxWorldZone>(); public AshfoxWorldChunkMeta[] chunks = Array.Empty<AshfoxWorldChunkMeta>();
    }
    public struct AshfoxSubSpanRecord { public ushort cellIdx; public bool walkable; public bool portal; public bool road; public float skyAccess; public float floorY; public float ceilingY; }
    public struct AshfoxVerticalSpan { public float floorY; public float ceilingY; public bool subterranean; public float skyAccess; }
    public sealed class AshfoxSubChunkData { public int subRes; public readonly Dictionary<int, List<AshfoxSubSpanRecord>> byCell = new Dictionary<int, List<AshfoxSubSpanRecord>>(); }
    public sealed class AshfoxWorldPathResult { public bool found; public float totalCost; public readonly List<string> nodeIds = new List<string>(); public readonly List<Vector3> waypoints = new List<Vector3>(); }
    public sealed class AshfoxWorldEncounterRoll { public string model = ""; public int count; public Vector3 position; }
    public sealed class AshfoxWorldHandle : IDisposable
    {
        private sealed class AshfoxChunkRecord { public int cx; public int cz; public GameObject go; public byte[] nav; public byte[] height; public byte[] gi; public TerrainData td; public GameObject colliderHost; public AshfoxSubChunkData sub; public List<Renderer> water; public List<Renderer> flora; public List<AshfoxScatterDrawBatch> scatter; }
        private readonly Dictionary<(int, int), AshfoxChunkRecord> _chunks = new Dictionary<(int, int), AshfoxChunkRecord>();
        private bool _subShaderPushed;
        private readonly List<(int, int)> _chunkKeyScratch = new List<(int, int)>();
        private readonly Action _onDispose; private bool _disposed; private Material _waterMaterial; private float _waterTime;
        private bool _waterSceneColorWarned; private bool _hasWaterAtmosphere; private Vector3 _waterSunDir; private Color _waterSunColor, _waterSkyColor, _waterHorizonColor; private float _waterFogDensity;
        private float _floraTime;
        private float _wetRainIntensity; private float _wetTargetRain; private float _wetSurface; private float _wetPuddle; private float _wetRippleTime;
        private Texture2D _shoreTex; private Vector4 _shoreBounds = Vector4.zero; private Vector4 _shoreRange = new Vector4(0f, 1f, 0f, 0f);
        private readonly Dictionary<(int, int), AshfoxWorldChunkMeta> _chunkMetaByKey = new Dictionary<(int, int), AshfoxWorldChunkMeta>();
        private readonly Dictionary<(int, int), AshfoxShelterGrid> _shelterGrids = new Dictionary<(int, int), AshfoxShelterGrid>();
        private bool _hasColliderFocus; private Vector3 _colliderFocus;
        private readonly List<Renderer> _waterRenderers = new List<Renderer>();
        private readonly List<Material> _waterMaterials = new List<Material>();
        private readonly HashSet<Material> _waterMatSet = new HashSet<Material>();
        private readonly List<Renderer> _floraRenderers = new List<Renderer>();
        private readonly List<Material> _floraMaterials = new List<Material>();
        private readonly Dictionary<Material, float> _floraBaseAmp = new Dictionary<Material, float>();
        private readonly HashSet<Material> _scatterMaterials = new HashSet<Material>();
        private readonly HashSet<Material> _floraMatSet = new HashSet<Material>();
        private readonly HashSet<Material> _terrainArrayMatSet = new HashSet<Material>();
        private readonly Dictionary<string, Material> _sharedChunkMaterials = new Dictionary<string, Material>();
        private readonly AshfoxOwnedVariants<Material> _ownedChunkMaterials = new AshfoxOwnedVariants<Material>();
        private readonly Dictionary<string, Mesh> _sharedStructureMeshes = new Dictionary<string, Mesh>();
        private readonly List<GameObject> _settlementObjects = new List<GameObject>();
        private readonly List<(Transform tr, Vector3 pos)> _interiorPropNodes = new List<(Transform, Vector3)>();
        private Texture2DArray _sharedBaseArr; private Texture2DArray _sharedOrmhArr; private Texture2DArray _sharedNormArr;
        private float[] _waterGridY; private int _waterGridW; private bool _hasWaterGridData;
        private Light _sunLight;
        public const int AshfoxInteriorPropLayer = 30;
        private const float AshfoxInteriorCullDistM = AshfoxWorldBatch.InteriorCullDistanceM;
        private float _waterPlaneY;
        public const string AshfoxWorldTerrainArrayShader = AshfoxSdkShaders.TerrainArray;
        public const string AshfoxWorldTerrainPomShader = AshfoxWorldTerrainArrayShader;
        private readonly Dictionary<string, AshfoxLifeModel> _lifeModels;
        public IReadOnlyDictionary<string, AshfoxLifeModel> LifeModels => _lifeModels;
        public AshfoxWorldLife Life => Manifest?.worldState?.life;
        private bool _canopyAcquired;
        public byte[] CanopyGlb { get; private set; }
        public string CanopyFile { get; private set; } = "";
        public GameObject CanopyObject { get; private set; }
        public bool HasCanopy => CanopyGlb != null || CanopyObject != null;
        public AshfoxWorldManifest Manifest { get; }
        public bool IsDisposed => _disposed;
        public string BaseDir { get; }
        public string ActiveTimeStage { get; private set; }
        public string ActiveWeather { get; private set; }
        public GameObject Root { get; }
        internal static bool IsSafeRelPath(string uri)
        {
            if (string.IsNullOrEmpty(uri) || uri.Contains("://") || Path.IsPathRooted(uri) || uri[0] == '/' || uri[0] == '\\') return false;
            foreach (var part in uri.Replace('\\', '/').Split('/'))
                if (part == "..") return false;
            return true;
        }
        internal void AcquireCanopy()
        {
            if (_disposed || _canopyAcquired || string.IsNullOrEmpty(Manifest.canopyFile)) return;
            if (!IsSafeRelPath(Manifest.canopyFile)) throw new InvalidDataException("Unsafe canopyFile path: " + Manifest.canopyFile);
            if (string.IsNullOrEmpty(BaseDir)) throw new InvalidDataException("World canopy sidecar missing base directory");
            string full = Path.Combine(BaseDir, Manifest.canopyFile);
            if (!File.Exists(full)) throw new InvalidDataException("World canopy sidecar missing: " + Manifest.canopyFile);
            var bytes = File.ReadAllBytes(full);
            if (!ResolvedCamera.TryReadGlbChunks(bytes, out _, out _, out _))
                throw new InvalidDataException("Invalid world canopy GLB: " + Manifest.canopyFile);
            CanopyGlb = bytes;
            CanopyFile = Manifest.canopyFile;
            _canopyAcquired = true;
        }
        public bool RegisterCanopy(GameObject canopyGo, byte[] glb = null)
        {
            if (_disposed) { if (canopyGo != null) UnityEngine.Object.Destroy(canopyGo); return false; }
            if (CanopyObject != null) return ReferenceEquals(CanopyObject, canopyGo);
            if (glb != null)
            {
                if (!ResolvedCamera.TryReadGlbChunks(glb, out _, out _, out _))
                    throw new InvalidDataException("Invalid world canopy GLB");
                if (canopyGo != null) AshfoxWorldBatch.AttachNodeMetaFromGlb(canopyGo, glb);
                if (CanopyGlb == null) { CanopyGlb = glb; _canopyAcquired = true; }
            }
            if (canopyGo == null) return false;
            canopyGo.name = "world_canopy";
            AshfoxWorldBatch.StampNodeMeta(canopyGo.transform, "canopy_mist", -1, false);
            foreach (var r in canopyGo.GetComponentsInChildren<Renderer>(true))
                if (r != null) r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
            canopyGo.transform.SetParent(Root.transform, false);
            CanopyObject = canopyGo;
            return true;
        }
        internal AshfoxWorldHandle(AshfoxWorldManifest manifest, string baseDir, Transform parent, Action onDispose, string quality = "balanced")
        {
            Manifest = manifest; BaseDir = baseDir ?? ""; _onDispose = onDispose;
            _lifeModels = AshfoxLifeModel.Load(manifest.worldState?.life, BaseDir);
            if (manifest.chunks != null) foreach (var cm in manifest.chunks) _chunkMetaByKey[(cm.cx, cm.cz)] = cm;
            ActiveTimeStage = manifest.worldState?.defaultStage ?? "";
            ActiveWeather = manifest.worldState?.weatherPresets != null && manifest.worldState.weatherPresets.Length > 0 ? manifest.worldState.weatherPresets[0].preset : "clear";
            _tier = AshfoxSdkTuning.Quality(quality);
            _tierName = quality;
            (_waterSkyColor, _waterHorizonColor) = ReadAtmosphereSkyColors(ResolveActiveTimeStage());
            BuildAmbient(manifest.worldState?.life);
            ApplyLookWeather();
            Root = new GameObject("world_" + manifest.id); Root.transform.SetParent(parent, false);
            SyncVoxelGiForTier(quality);
        }
        private static float SampleHeight01(byte[] heightBin, int n, float fx, float fz)
        {
            int x0 = Mathf.Clamp(Mathf.FloorToInt(fx), 0, n - 1);
            int z0 = Mathf.Clamp(Mathf.FloorToInt(fz), 0, n - 1);
            int x1 = Mathf.Min(n - 1, x0 + 1);
            int z1 = Mathf.Min(n - 1, z0 + 1);
            float tx = Mathf.Clamp01(fx - x0);
            float tz = Mathf.Clamp01(fz - z0);
            float Read(int x, int z) { int o = (z * n + x) * 2; return ((ushort)(heightBin[o] | (heightBin[o + 1] << 8))) / 65535f; }
            float a = Mathf.Lerp(Read(x0, z0), Read(x1, z0), tx);
            float b = Mathf.Lerp(Read(x0, z1), Read(x1, z1), tx);
            return Mathf.Lerp(a, b, tz);
        }
        private AshfoxWorldChunkMeta FindChunkMeta(int cx, int cz)
        {
            return _chunkMetaByKey.TryGetValue((cx, cz), out var cm) ? cm : null;
        }
        private TerrainData AttachChunkColliders(int cx, int cz, GameObject chunkGo, byte[] heightBin) => AttachChunkColliders(cx, cz, chunkGo, heightBin, out _);
        private TerrainData AttachChunkColliders(int cx, int cz, GameObject chunkGo, byte[] heightBin, out GameObject colliderHost)
        {
            colliderHost = null;
            if (chunkGo == null) return null;
            var meta = FindChunkMeta(cx, cz);
            if (meta == null) return null;
            var host = new GameObject("AshfoxColliders"); host.transform.SetParent(chunkGo.transform, false);
            bool hasAnyCollider = false;
            if (meta.boxColliders != null)
            {
                foreach (var b in meta.boxColliders)
                {
                    if (b?.min == null || b.max == null || b.min.Length < 3 || b.max.Length < 3) continue;
                    var ux0 = AshfoxGltfSpace.ToUnityX(b.max[0]); var ux1 = AshfoxGltfSpace.ToUnityX(b.min[0]);
                    var bc = host.AddComponent<BoxCollider>();
                    bc.center = new Vector3((ux0 + ux1) * 0.5f, (b.min[1] + b.max[1]) * 0.5f, (b.min[2] + b.max[2]) * 0.5f);
                    bc.size = new Vector3(Mathf.Abs(ux1 - ux0), Mathf.Abs(b.max[1] - b.min[1]), Mathf.Abs(b.max[2] - b.min[2]));
                    hasAnyCollider = true;
                }
            }
            var fmt = Manifest.heightBin;
            int n = fmt != null ? fmt.samplesPerAxis : 0;
            if (n <= 1 || heightBin == null || heightBin.Length < n * n * 2)
            {
                if (hasAnyCollider) colliderHost = host;
                else UnityEngine.Object.Destroy(host);
                return null;
            }
            int res = Mathf.NextPowerOfTwo(n) + 1;
            float spanY = Mathf.Max(0.01f, fmt.decodeMax - fmt.decodeMin);
            var td = new TerrainData { heightmapResolution = res, size = new Vector3(Manifest.chunkSize, spanY, Manifest.chunkSize) };
            var heights = new float[res, res];
            for (int gz = 0; gz < res; gz++)
            {
                float fz = Mathf.Clamp((gz / (float)(res - 1)) * n - 0.5f, 0f, n - 1);
                for (int gx = 0; gx < res; gx++)
                {
                    float fx = Mathf.Clamp((1f - gx / (float)(res - 1)) * n - 0.5f, 0f, n - 1);
                    heights[gz, gx] = SampleHeight01(heightBin, n, fx, fz);
                }
            }
            td.SetHeights(0, 0, heights);
            float half = Manifest.size * 0.5f;
            float ox = AshfoxGltfSpace.ToUnityX(-half + (cx + 1) * Manifest.chunkSize);
            float oz = -half + cz * Manifest.chunkSize;
            var hfGo = new GameObject("HeightfieldCollider"); hfGo.transform.SetParent(host.transform, false);
            hfGo.transform.localPosition = new Vector3(ox, fmt.decodeMin, oz);
            hfGo.AddComponent<TerrainCollider>().terrainData = td;
            colliderHost = host;
            return td;
        }
        private static AshfoxSubChunkData DecodeSubSpans(byte[] subBin)
        {
            if (subBin == null || subBin.Length < AshfoxWorldWire.AsubHdr) return null;
            for (int i = 0; i < AshfoxWorldWire.AsubMagic.Length; i++) if (subBin[i] != AshfoxWorldWire.AsubMagic[i]) return null;
            ushort subRes = BitConverter.ToUInt16(subBin, AshfoxWorldWire.AsubResOff);
            uint spanCount = BitConverter.ToUInt32(subBin, AshfoxWorldWire.AsubCntOff);
            if (BitConverter.ToUInt16(subBin, AshfoxWorldWire.AsubVerOff) != AshfoxWorldWire.AsubVer || subRes == 0 || spanCount > (uint)((subBin.Length - AshfoxWorldWire.AsubHdr) / AshfoxWorldWire.AsubRec)) return null;
            var data = new AshfoxSubChunkData { subRes = subRes };
            for (int i = 0; i < (int)spanCount; i++)
            {
                int o = AshfoxWorldWire.AsubHdr + i * AshfoxWorldWire.AsubRec;
                ushort cellIdx = BitConverter.ToUInt16(subBin, o + AshfoxWorldWire.AsubCellOff);
                byte flags = subBin[o + AshfoxWorldWire.AsubFlagOff];
                if (!data.byCell.TryGetValue(cellIdx, out var list)) { list = new List<AshfoxSubSpanRecord>(); data.byCell[cellIdx] = list; }
                list.Add(new AshfoxSubSpanRecord { cellIdx = cellIdx, walkable = (flags & AshfoxWorldWire.AsubWalk) != 0, portal = (flags & AshfoxWorldWire.AsubPortal) != 0, road = (flags & AshfoxWorldWire.AsubRoad) != 0, skyAccess = subBin[o + AshfoxWorldWire.AsubSkyOff] / (float)AshfoxWorldWire.AsubSkyScale, floorY = BitConverter.ToSingle(subBin, o + AshfoxWorldWire.AsubFloorOff), ceilingY = BitConverter.ToSingle(subBin, o + AshfoxWorldWire.AsubCeilOff) });
            }
            return data;
        }
