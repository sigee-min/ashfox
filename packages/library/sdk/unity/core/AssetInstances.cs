        public Sprite CreateSprite(string id, Texture2D texture)
        {
            if (texture == null || !_assets.TryGetValue(id, out var entry) || entry.kind != "sprite") return null;
            return CreateSprite(entry, texture, new Rect(0, 0, entry.width, entry.height));
        }

        /// <summary>Atlas frames are top-left origin; Unity rects start at the bottom-left.</summary>
        public static Rect AtlasFrameRect(int x, int y, int w, int h, int atlasHeight) => new Rect(x, atlasHeight - y - h, w, h);

        public Sprite CreateAtlasSprite(string id, Texture2D atlas, int x, int y, int w, int h)
        {
            if (atlas == null || !_assets.TryGetValue(id, out var entry) || entry.kind != "sprite") return null;
            return CreateSprite(entry, atlas, AtlasFrameRect(x, y, w, h, atlas.height));
        }

        private static Sprite CreateSprite(AshfoxAssetEntry entry, Texture2D texture, Rect rect)
        {
            if (entry.filter != "nearest" && entry.filter != "linear") throw new InvalidOperationException($"Ashfox sprite {entry.id} has no filter hint");
            if (entry.pixelsPerUnit <= 0f) throw new InvalidOperationException($"Ashfox sprite {entry.id} has no pixelsPerUnit");
            texture.filterMode = entry.filter == "nearest" ? FilterMode.Point : FilterMode.Bilinear;
            texture.wrapMode = TextureWrapMode.Clamp;
            var s = entry.nineSlice;
            var border = s != null ? new Vector4(s.left, s.bottom, s.right, s.top) : Vector4.zero;
            return Sprite.Create(texture, rect, new Vector2(0.5f, 0.5f), entry.pixelsPerUnit, 0, SpriteMeshType.FullRect, border);
        }

        public AshfoxInstanceHandle SpawnInstanced(Mesh mesh, Material material, Matrix4x4 matrix, int subMesh = 0)
        {
            var key = (mesh, material, subMesh);
            if (!_instanced.TryGetValue(key, out var batch)) { batch = new AshfoxInstancedBatch(mesh, material, subMesh); _instanced[key] = batch; }
            return new AshfoxInstanceHandle(batch, batch.Add(matrix));
        }

        public AshfoxInstanceHandle SpawnInstanced(Mesh mesh, Material material, Vector3 position, Quaternion rotation, Vector3 scale, int subMesh = 0) =>
            SpawnInstanced(mesh, material, Matrix4x4.TRS(position, rotation, scale), subMesh);

        public int InstancedDrawCalls
        {
            get { int calls = 0; foreach (var batch in _instanced.Values) calls += batch.DrawCallCount; return calls; }
        }

        private void Update()
        {
            TickHotReload(Time.unscaledDeltaTime);
            foreach (var batch in _instanced.Values) batch.Render();
        }
        private readonly List<AshfoxCrowdBatch> _crowds = new List<AshfoxCrowdBatch>();
        private readonly Dictionary<string, Dictionary<string, AshfoxCrowdClip>> _crowdClips = new Dictionary<string, Dictionary<string, AshfoxCrowdClip>>();

        public int CrowdDrawCalls
        {
            get { int calls = 0; foreach (var c in _crowds) calls += c.DrawCallCount; return calls; }
        }

        public static Dictionary<string, AshfoxCrowdClip> ParseBatClipsJson(string batJson)
        {
            if (string.IsNullOrEmpty(batJson) || !(new AshfoxWorldWire.JsonCursor(batJson).ReadDocument() is Dictionary<string, object> meta)
                || !meta.TryGetValue("schemaVersion", out object version) || !Equals(version, AshfoxGameWire.Limit("crowdBatVersion")))
                throw new FormatException("Unsupported crowd BAT schemaVersion");
            return ReadCrowdClips(meta);
        }

        private static int ReadClipInt(Dictionary<string, object> body, string field) =>
            body.TryGetValue(field, out var v) && v is double d && d == Math.Truncate(d) && d >= int.MinValue && d <= int.MaxValue ? (int)d : 0;

        private static int RequireClipInt(Dictionary<string, object> body, string clipName, string field, int min)
        {
            if (!body.TryGetValue(field, out var v) || !AshfoxWorldWire.Whole(v, min) || (double)v > int.MaxValue)
                throw new FormatException($"Crowd clip '{clipName}'.{field} must be an integer >= {min}.");
            return (int)(double)v;
        }

        private static Dictionary<string, AshfoxCrowdClip> ReadCrowdClips(Dictionary<string, object> meta)
        {
            var map = new Dictionary<string, AshfoxCrowdClip>();
            if (meta == null || !meta.TryGetValue("clips", out object raw) || !(raw is Dictionary<string, object> clips)) return map;
            foreach (var pair in clips)
            {
                if (!(pair.Value is Dictionary<string, object> body)) continue;
                int startRow = RequireClipInt(body, pair.Key, "startRow", 0);
                int fc = RequireClipInt(body, pair.Key, "frameCount", 1);
                float dur = body.TryGetValue("durationSeconds", out var dv) && dv is double dd ? (float)dd : 0f;
                bool isLoop = body.TryGetValue("loop", out var lv) && lv is string ls && ls == "loop";
                map[pair.Key] = new AshfoxCrowdClip(pair.Key, ReadClipInt(body, "id"), startRow, fc, dur, isLoop);
            }
            return map;
        }

        public static Texture2D LoadBatTexture(byte[] rawBytes, int width, int height)
        {
            long maxAxis = (long)AshfoxGameWire.Limit("crowdBatMaxAxis");
            long texelsPerBone = (long)AshfoxGameWire.Limit("crowdBatTexelsPerBone");
            long bytesPerTexel = (long)AshfoxGameWire.Limit("crowdBatBytesPerTexel");
            long maxBytes = (long)AshfoxGameWire.Limit("crowdBatMaxBytes");
            if (rawBytes == null)
                throw new ArgumentNullException(nameof(rawBytes));
            if (width <= 0 || width > maxAxis || height <= 0 || height > maxAxis || width % texelsPerBone != 0)
                throw new ArgumentException($"Invalid crowd BAT dimensions {width}x{height} (max axis {maxAxis}, width multiple of {texelsPerBone}).");
            long expectedBytes = (long)width * height * bytesPerTexel;
            if (expectedBytes > maxBytes || rawBytes.LongLength != expectedBytes)
                throw new ArgumentException($"Invalid crowd BAT size {rawBytes.LongLength} bytes for {width}x{height} (expected {expectedBytes}, max {maxBytes}).");
            var tex = new Texture2D(width, height, TextureFormat.RGBAHalf, false, true);
            tex.filterMode = FilterMode.Point; tex.wrapMode = TextureWrapMode.Clamp;
            tex.LoadRawTextureData(rawBytes); tex.Apply(false, true);
            return tex;
        }

        private Vector3? ResolveNormalScale(string assetId)
        {
            if (!_assets.TryGetValue(assetId, out var entry) || entry?.crowd?.normalScale == null || entry.crowd.normalScale.Length != 3) return null;
            var ns = entry.crowd.normalScale; return new Vector3(ns[0], ns[1], ns[2]);
        }

        private IReadOnlyDictionary<string, AshfoxCrowdClip> ResolveCrowdClips(string assetId, IReadOnlyDictionary<string, AshfoxCrowdClip> clips)
        {
            if (clips != null && clips.Count > 0) return clips;
            if (_crowdClips.TryGetValue(assetId, out var fromManifest) && fromManifest.Count > 0) return fromManifest;
            throw new ArgumentException($"Ashfox crowd '{assetId}' requires clip metadata (load manifest/bat.json or pass explicit clips).");
        }

        public AshfoxCrowdBatch CreateCrowd(string assetId, Mesh mesh, Material material, Texture2D batTexture, AshfoxWorldHandle world, IReadOnlyDictionary<string, AshfoxCrowdClip> clips = null, int capacity = 1024, int subMesh = 0) =>
            CreateCrowdCore(assetId, mesh, material, batTexture, false, world, clips, capacity, subMesh);

        public AshfoxCrowdBatch CreateCrowd(string assetId, Mesh mesh, Material material, byte[] batBytes, int width, int height, AshfoxWorldHandle world, IReadOnlyDictionary<string, AshfoxCrowdClip> clips = null, int capacity = 1024, int subMesh = 0) =>
            CreateCrowdCore(assetId, mesh, material, null, true, world, clips, capacity, subMesh, batBytes, width, height);

        private AshfoxCrowdBatch CreateCrowdCore(string assetId, Mesh mesh, Material material, Texture2D batTexture, bool ownsTex, AshfoxWorldHandle world, IReadOnlyDictionary<string, AshfoxCrowdClip> clips, int capacity, int subMesh, byte[] batBytes = null, int width = 0, int height = 0)
        {
            if (world == null || world.IsDisposed || !_worlds.Contains(world)) throw new ArgumentException("Crowd requires a live owning world", nameof(world));
            var resolved = ResolveCrowdClips(assetId, clips);
            var validated = AshfoxCrowdBatch.SnapshotClips(resolved, ownsTex ? height : (batTexture != null ? batTexture.height : 0));
            var tex = ownsTex ? LoadBatTexture(batBytes, width, height) : batTexture;
            AshfoxCrowdBatch batch = null;
            batch = new AshfoxCrowdBatch(tex, ownsTex, mesh, material, subMesh, validated, capacity, world, () => _crowds.Remove(batch), ResolveNormalScale(assetId));
            _crowds.Add(batch); return batch;
        }

        public void DisposeCrowds() { for (int i = _crowds.Count - 1; i >= 0; i--) _crowds[i].Dispose(); _crowds.Clear(); }
        private static float[] ReadFloatArray(object raw, string label, int length)
        {
            if (!(raw is List<object> list) || (length > 0 && list.Count != length))
                throw new FormatException("World manifest: " + label + " must be a list of " + length + " numbers");
            var arr = new float[list.Count];
            for (int i = 0; i < list.Count; i++)
            {
                if (!AshfoxWorldWire.IsNum(list[i], out double d) || !float.IsFinite((float)d))
                    throw new FormatException("World manifest: " + label + " must contain finite numbers");
                arr[i] = (float)d;
            }
            return arr;
        }
        private static AshfoxWorldNightLight[] HydrateLightList(Dictionary<string, object> state, string field)
        {
            if (!state.TryGetValue(field, out var raw) || !(raw is List<object> list)) return Array.Empty<AshfoxWorldNightLight>();
            var arr = new AshfoxWorldNightLight[list.Count];
            for (int i = 0; i < list.Count; i++)
            {
                var d = (Dictionary<string, object>)list[i];
                var light = new AshfoxWorldNightLight {
                    id = d.TryGetValue("id", out var idv) && idv is string ids ? ids : "",
                    sourceKind = d.TryGetValue("sourceKind", out var skv) && skv is string sks ? sks : "",
                    fixture = (string)d["fixture"],
                    position = ReadFloatArray(d["position"], "worldState." + field + "[" + i + "].position", 3),
                    color = (string)d["color"],
                    radius = (float)(double)d["radius"],
                    intensity = (float)(double)d["intensity"],
                    shadow = d.TryGetValue("shadow", out var shv) ? (shv is bool sb && sb) : true,
                };
                if (d.TryGetValue("flicker", out var flv) && AshfoxWorldWire.IsNum(flv, out double fl))
                {
                    light.hasFlicker = true;
                    light.flicker = (float)fl;
                }
                if (d.TryGetValue("enclosure", out var env) && env is Dictionary<string, object> ed)
                    light.enclosure = new AshfoxWorldLightEnclosure {
                        min = ReadFloatArray(ed["min"], "worldState." + field + "[" + i + "].enclosure.min", 3),
                        max = ReadFloatArray(ed["max"], "worldState." + field + "[" + i + "].enclosure.max", 3),
                    };
                arr[i] = light;
            }
            return arr;
        }
        private static void HydrateWorldState(Dictionary<string, object> wsDoc, AshfoxWorldManifest manifest)
        {
            if (manifest.worldState == null) manifest.worldState = new AshfoxWorldState();
            var ws = manifest.worldState;
            if (wsDoc.TryGetValue("urbanStageLighting", out var urban) && urban is bool ub) ws.urbanStageLighting = ub;
            if (wsDoc.TryGetValue("defaultStage", out var defStage) && defStage is string ds) ws.defaultStage = ds;
            if (wsDoc.TryGetValue("timeStages", out var tsRaw) && tsRaw is List<object> tsList)
            {
                ws.timeStages = new AshfoxWorldTimeStage[tsList.Count];
                for (int i = 0; i < tsList.Count; i++)
                {
                    var d = (Dictionary<string, object>)tsList[i];
                    var st = new AshfoxWorldTimeStage {
                        stage = (string)d["stage"],
                        skyColor = d.TryGetValue("skyColor", out var sk) && sk is string sks ? sks : "",
                        horizonColor = d.TryGetValue("horizonColor", out var hz) && hz is string hzs ? hzs : "",
                        fogColor = d.TryGetValue("fogColor", out var fg) && fg is string fgs ? fgs : "",
                        sunElevationDeg = d.TryGetValue("sunElevationDeg", out var el) && AshfoxWorldWire.IsNum(el, out double eld) ? (float)eld : 0f,
                        sunAzimuthDeg = d.TryGetValue("sunAzimuthDeg", out var az) && AshfoxWorldWire.IsNum(az, out double azd) ? (float)azd : 0f,
                        fogDensity = d.TryGetValue("fogDensity", out var fd) && AshfoxWorldWire.IsNum(fd, out double fdd) ? (float)fdd : 0f,
                        ambientRgb = d.TryGetValue("ambientRgb", out var ar) ? ReadFloatArray(ar, "worldState.timeStages[" + i + "].ambientRgb", 3) : Array.Empty<float>(),
                    };
                    ws.timeStages[i] = st;
                }
            }
            ws.nightLights = HydrateLightList(wsDoc, "nightLights");
            ws.interiorLights = HydrateLightList(wsDoc, "interiorLights");
            ws.subterraneanLights = HydrateLightList(wsDoc, "subterraneanLights");
        }
        private static void BindWorldSpawnPoints(Dictionary<string, object> document, AshfoxWorldManifest manifest)
        {
            if (manifest == null || !document.TryGetValue("zones", out var rawZones)) return;
            if (!(rawZones is List<object> zones))
                throw new FormatException("World manifest: zones must be a list");
            var hydrated = new AshfoxWorldZone[zones.Count];
            for (int i = 0; i < zones.Count; i++)
            {
                if (!(zones[i] is Dictionary<string, object> rawZone))
                    throw new FormatException($"World manifest: zones[{i}] must be an object");
                var existing = manifest.zones != null && i < manifest.zones.Length && manifest.zones[i] != null
                    ? manifest.zones[i] : new AshfoxWorldZone();
                if (rawZone.TryGetValue("name", out var nv) && nv is string ns) existing.name = ns;
                if (rawZone.TryGetValue("kind", out var kv) && kv is string ks) existing.kind = ks;
                if (rawZone.TryGetValue("danger", out var dv) && AshfoxWorldWire.IsNum(dv, out double dd)) existing.danger = (float)dd;
                if (rawZone.TryGetValue("bounds", out var bv))
                {
                    if (!(bv is Dictionary<string, object> bd) ||
                        !bd.TryGetValue("minX", out var x0v) || !AshfoxWorldWire.IsNum(x0v, out double x0) ||
                        !bd.TryGetValue("minZ", out var z0v) || !AshfoxWorldWire.IsNum(z0v, out double z0) ||
                        !bd.TryGetValue("maxX", out var x1v) || !AshfoxWorldWire.IsNum(x1v, out double x1) ||
                        !bd.TryGetValue("maxZ", out var z1v) || !AshfoxWorldWire.IsNum(z1v, out double z1) ||
                        x1 < x0 || z1 < z0)
                        throw new FormatException($"World manifest: zones[{i}].bounds is invalid");
                    existing.bounds = new AshfoxWorldZoneBounds { minX = (float)x0, minZ = (float)z0, maxX = (float)x1, maxZ = (float)z1 };
                }
                var target = existing.spawnPoints;
                target.Clear();
                if (rawZone.TryGetValue("spawnPoints", out var rawPoints))
                {
                    if (!(rawPoints is List<object> points))
                        throw new FormatException($"World manifest: zones[{i}].spawnPoints must be a list");
                    foreach (var pt in points)
                    {
                        if (!AshfoxWorldWire.Vec3Ok(pt))
                            throw new FormatException($"World manifest: zones[{i}].spawnPoints must contain vec3 tuples");
                        var p = (List<object>)pt;
                        float x = (float)(double)p[0], y = (float)(double)p[1], z = (float)(double)p[2];
                        if (!float.IsFinite(x) || !float.IsFinite(y) || !float.IsFinite(z))
                            throw new FormatException($"World manifest: zones[{i}].spawnPoints must be finite");
                        target.Add(AshfoxGltfSpace.ToUnity(new Vector3(x, y, z)));
                    }
                }
                hydrated[i] = existing;
            }
            manifest.zones = hydrated;
        }
        private void DisposeWorldEntities(AshfoxWorldHandle world)
        {
            _worlds.Remove(world);
            for (int i = _actors.Count - 1; i >= 0; i--)
            {
                var actor = _actors[i];
                if (actor == null || actor.World != world) continue;
                _actors.RemoveAt(i);
                Destroy(actor.gameObject);
            }
            for (int i = _crowds.Count - 1; i >= 0; i--)
                if (_crowds[i].World == world) _crowds[i].Dispose();
        }

        public AshfoxWorldHandle LoadWorldFromJson(string worldJson, string baseDir = "", string quality = "balanced")
        {
            if (_disposed) return null;
            AshfoxSdkTuning.Quality(quality);
            string wireError = AshfoxWorldWire.ManifestError(worldJson, out var document);
            if (wireError != null) throw new FormatException("World manifest: " + wireError);
            if (document.TryGetValue("worldState", out var lightState))
            {
                string lightsErr = AshfoxWorldWire.LightsError(lightState, AshfoxWorldNightLight.FixtureWeights);
                if (lightsErr != null) throw new FormatException("World manifest: " + lightsErr);
            }
            var manifest = JsonUtility.FromJson<AshfoxWorldManifest>(worldJson);
            manifest.seaLevel = (float)(double)document["seaLevel"];
            manifest.horizonFile = document.TryGetValue("horizonFile", out var hf) && hf is string hfs ? hfs : "";
            manifest.canopyFile = document.TryGetValue("canopyFile", out var cf) && cf is string cfs ? cfs : "";
            if (document.TryGetValue("atmosphere", out var atmoRaw) && atmoRaw is Dictionary<string, object> atmoDoc && manifest.atmosphere != null)
                manifest.atmosphere.BindWeatherAndClouds(atmoDoc);
            if (document.TryGetValue("worldState", out var wsRaw) && wsRaw is Dictionary<string, object> wsDoc)
            {
                HydrateWorldState(wsDoc, manifest);
                if (wsDoc.TryGetValue("weatherPresets", out var wpRaw) && wpRaw is List<object> wpList &&
                    manifest.worldState?.weatherPresets != null)
                    for (int i = 0; i < wpList.Count && i < manifest.worldState.weatherPresets.Length; i++)
                        if (wpList[i] is Dictionary<string, object> row) manifest.worldState.weatherPresets[i].Bind(row);
                if (wsDoc.TryGetValue("life", out var lifeRaw) && lifeRaw is Dictionary<string, object> lifeDoc)
                {
                    if (manifest.worldState.life == null) manifest.worldState.life = new AshfoxWorldLife();
                    manifest.worldState.life.Bind(lifeDoc);
                }
                else manifest.worldState.life = null;
            }
            else if (manifest.worldState != null) manifest.worldState.life = null;
            if (document.TryGetValue("cameraSpawn", out var spawn))
                manifest.cameraSpawn.camera = ResolvedCamera.FromSpawn(spawn);
            manifest.worldState?.life?.ambientPresets?.Bind(document);
            if (manifest.chunks != null && document.TryGetValue("chunks", out var rawChunks) && rawChunks is List<object> chunkDocs)
                for (int i = 0; i < manifest.chunks.Length && i < chunkDocs.Count; i++)
                    if (manifest.chunks[i] != null && chunkDocs[i] is Dictionary<string, object> chunkFields && !chunkFields.ContainsKey("voxelGi"))
                        manifest.chunks[i].voxelGi = null;
            BindWorldSpawnPoints(document, manifest);
            AshfoxWorldHandle handle = null;
            try
            {
                handle = new AshfoxWorldHandle(manifest, baseDir, transform, () => DisposeWorldEntities(handle), quality);
                handle.AcquireCanopy();
                if (document.TryGetValue("ambience", out var ambience)) handle.BindAmbience(this, ambience);
                _worlds.Add(handle);
                return handle;
            }
            catch
            {
                handle?.Dispose();
                throw;
            }
        }

        public AshfoxWorldHandle LoadWorldFromStreamingAssets(string relativePath, string quality = "balanced")
        {
            string full = Path.Combine(Application.streamingAssetsPath, relativePath);
            return LoadWorldFromJson(File.ReadAllText(full), Path.GetDirectoryName(full), quality);
        }
        public void DisposeWorlds() { for (int i = _worlds.Count - 1; i >= 0; i--) _worlds[i].Dispose(); _worlds.Clear(); }
    }
}
