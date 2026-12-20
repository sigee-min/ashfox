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
        private static void BindWorldSpawnPoints(Dictionary<string, object> document, AshfoxWorldManifest manifest)
        {
            if (manifest == null || !document.TryGetValue("zones", out var rawZones)) return;
            if (!(rawZones is List<object> zones) || manifest.zones == null || zones.Count != manifest.zones.Length)
                throw new FormatException("World manifest: zones array mismatch");
            for (int i = 0; i < zones.Count; i++)
            {
                if (!(zones[i] is Dictionary<string, object> rawZone) || manifest.zones[i] == null)
                    throw new FormatException($"World manifest: zones[{i}] must be an object");
                var target = manifest.zones[i].spawnPoints;
                target.Clear();
                if (!rawZone.TryGetValue("spawnPoints", out var rawPoints)) continue;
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
            var manifest = JsonUtility.FromJson<AshfoxWorldManifest>(worldJson);
            if (document.TryGetValue("atmosphere", out var atmoRaw) && atmoRaw is Dictionary<string, object> atmoDoc && manifest.atmosphere != null)
                manifest.atmosphere.BindWeatherAndClouds(atmoDoc);
            if (document.TryGetValue("worldState", out var wsRaw) && wsRaw is Dictionary<string, object> wsDoc &&
                wsDoc.TryGetValue("weatherPresets", out var wpRaw) && wpRaw is List<object> wpList &&
                manifest.worldState?.weatherPresets != null)
                for (int i = 0; i < wpList.Count && i < manifest.worldState.weatherPresets.Length; i++)
                    if (wpList[i] is Dictionary<string, object> row) manifest.worldState.weatherPresets[i].Bind(row);
            if (document.TryGetValue("cameraSpawn", out var spawn))
                manifest.cameraSpawn.camera = ResolvedCamera.FromSpawn(spawn);
            if (manifest.worldState != null && !(document.TryGetValue("worldState", out var state)
                && state is Dictionary<string, object> fields && fields.ContainsKey("life")))
                manifest.worldState.life = null;
            manifest.worldState?.life?.ambientPresets?.Bind(document);
            if (manifest.chunks != null && document.TryGetValue("chunks", out var rawChunks) && rawChunks is List<object> chunkDocs)
                for (int i = 0; i < manifest.chunks.Length && i < chunkDocs.Count; i++)
                    if (manifest.chunks[i] != null && chunkDocs[i] is Dictionary<string, object> chunkFields && !chunkFields.ContainsKey("voxelGi"))
                        manifest.chunks[i].voxelGi = null;
            BindWorldSpawnPoints(document, manifest);
            AshfoxWorldHandle handle = null;
            handle = new AshfoxWorldHandle(manifest, baseDir, transform, () => DisposeWorldEntities(handle), quality);
            if (document.TryGetValue("ambience", out var ambience)) handle.BindAmbience(this, ambience);
            _worlds.Add(handle);
            return handle;
        }

        public AshfoxWorldHandle LoadWorldFromStreamingAssets(string relativePath, string quality = "balanced")
        {
            string full = Path.Combine(Application.streamingAssetsPath, relativePath);
            return LoadWorldFromJson(File.ReadAllText(full), Path.GetDirectoryName(full), quality);
        }
        public void DisposeWorlds() { for (int i = _worlds.Count - 1; i >= 0; i--) _worlds[i].Dispose(); _worlds.Clear(); }
    }
}
