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

        private void IndexManifestCrowdClips(string json, AshfoxAssetEntry entry)
        {
            if (entry?.crowd == null || string.IsNullOrEmpty(entry.crowd.texture) || string.IsNullOrEmpty(json)) return;
            string needle = "\"" + entry.crowd.texture + "\"";
            int pos = 0;
            while (pos < json.Length)
            {
                int cIdx = json.IndexOf("\"crowd\"", pos, StringComparison.Ordinal);
                if (cIdx < 0) return;
                int colon = json.IndexOf(':', cIdx + 7);
                if (colon < 0) return;
                int objOpen = colon + 1; while (objOpen < json.Length && char.IsWhiteSpace(json[objOpen])) objOpen++;
                if (objOpen >= json.Length || json[objOpen] != (char)123) { pos = objOpen + 1; continue; }
                int objClose = FindMatchingBrace(json, objOpen);
                if (objClose < 0) return;
                if (json.IndexOf(needle, objOpen, objClose - objOpen, StringComparison.Ordinal) >= 0)
                {
                    var parsed = ExtractCrowdClipsInRange(json, objOpen, objClose);
                    if (parsed.Count > 0) _crowdClips[entry.id] = parsed;
                    return;
                }
                pos = objClose + 1;
            }
        }

        public static Dictionary<string, AshfoxCrowdClip> ParseBatClipsJson(string batJson)
        {
            if (string.IsNullOrEmpty(batJson) || !(new AshfoxWorldWire.JsonCursor(batJson).ReadDocument() is Dictionary<string, object> meta)
                || !meta.TryGetValue("schemaVersion", out object version) || !Equals(version, @BAT_VERSION@d))
                throw new FormatException("Unsupported crowd BAT schemaVersion");
            return ExtractCrowdClipsInRange(batJson, 0, batJson.Length);
        }

        private static int FindMatchingBrace(string json, int openIdx)
        {
            int depth = 0; bool inStr = false; bool esc = false;
            for (int i = openIdx; i < json.Length; i++)
            {
                char ch = json[i];
                if (esc) { esc = false; continue; }
                if (ch == '\\' && inStr) { esc = true; continue; }
                if (ch == '"') { inStr = !inStr; continue; }
                if (inStr) continue;
                if (ch == (char)123) depth++;
                else if (ch == (char)125 && --depth == 0) return i;
            }
            return -1;
        }

        private static string ReadJsonFieldRaw(string body, string field)
        {
            int idx = body.IndexOf("\"" + field + "\"", StringComparison.Ordinal);
            if (idx < 0) return "";
            int colon = body.IndexOf(':', idx + field.Length + 2);
            if (colon < 0) return "";
            int s = colon + 1; while (s < body.Length && char.IsWhiteSpace(body[s])) s++;
            if (s < body.Length && body[s] == '"') { int e = body.IndexOf('"', s + 1); return e > s ? body.Substring(s + 1, e - s - 1) : ""; }
            int end = s; while (end < body.Length && body[end] != ',' && !char.IsWhiteSpace(body[end])) end++;
            return body.Substring(s, end - s);
        }

        private static Dictionary<string, AshfoxCrowdClip> ExtractCrowdClipsInRange(string json, int startIdx, int endIdx)
        {
            var map = new Dictionary<string, AshfoxCrowdClip>();
            if (string.IsNullOrEmpty(json) || startIdx < 0) return map;
            int limit = Math.Min(endIdx, json.Length);
            int search = startIdx;
            while (search < limit)
            {
                int keyIdx = json.IndexOf("\"clips\"", search, limit - search, StringComparison.Ordinal);
                if (keyIdx < 0) return map;
                int colon = json.IndexOf(':', keyIdx + 7, limit - (keyIdx + 7));
                if (colon < 0) return map;
                int pos = colon + 1; while (pos < limit && char.IsWhiteSpace(json[pos])) pos++;
                if (pos >= limit || json[pos] != (char)123) { search = pos + 1; continue; }
                int close = FindMatchingBrace(json, pos);
                if (close < 0 || close >= limit) return map;
                int cur = pos + 1;
                while (cur < close)
                {
                    int q0 = json.IndexOf('"', cur); if (q0 < 0 || q0 >= close) break;
                    int q1 = json.IndexOf('"', q0 + 1); if (q1 < 0 || q1 >= close) break;
                    string clipName = json.Substring(q0 + 1, q1 - q0 - 1);
                    int objOpen = json.IndexOf((char)123, q1 + 1); if (objOpen < 0 || objOpen >= close) break;
                    int objClose = FindMatchingBrace(json, objOpen); if (objClose < 0 || objClose > close) break;
                    string body = json.Substring(objOpen + 1, objClose - objOpen - 1);
                    int.TryParse(ReadJsonFieldRaw(body, "id"), NumberStyles.Integer, CultureInfo.InvariantCulture, out int cid);
                    int.TryParse(ReadJsonFieldRaw(body, "startRow"), NumberStyles.Integer, CultureInfo.InvariantCulture, out int sr);
                    int.TryParse(ReadJsonFieldRaw(body, "frameCount"), NumberStyles.Integer, CultureInfo.InvariantCulture, out int fc);
                    float.TryParse(ReadJsonFieldRaw(body, "durationSeconds"), NumberStyles.Float, CultureInfo.InvariantCulture, out float dur);
                    bool isLoop = ReadJsonFieldRaw(body, "loop") == "loop";
                    map[clipName] = new AshfoxCrowdClip(clipName, cid, sr, Math.Max(1, fc), dur, isLoop);
                    cur = objClose + 1;
                }
                return map;
            }
            return map;
        }

        public static Texture2D LoadBatTexture(byte[] rawBytes, int width, int height)
        {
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

        public AshfoxCrowdBatch CreateCrowd(string assetId, Mesh mesh, Material material, Texture2D batTexture, AshfoxWorldHandle world, IReadOnlyDictionary<string, AshfoxCrowdClip> clips = null, int capacity = 1024, int subMesh = 0)
        {
            if (world == null || world.IsDisposed || !_worlds.Contains(world)) throw new ArgumentException("Crowd requires a live owning world", nameof(world));
            var resolved = ResolveCrowdClips(assetId, clips);
            AshfoxCrowdBatch batch = null;
            batch = new AshfoxCrowdBatch(batTexture, false, mesh, material, subMesh, resolved, capacity, world, () => _crowds.Remove(batch), ResolveNormalScale(assetId));
            _crowds.Add(batch); return batch;
        }

        public AshfoxCrowdBatch CreateCrowd(string assetId, Mesh mesh, Material material, byte[] batBytes, int width, int height, AshfoxWorldHandle world, IReadOnlyDictionary<string, AshfoxCrowdClip> clips = null, int capacity = 1024, int subMesh = 0)
        {
            if (world == null || world.IsDisposed || !_worlds.Contains(world)) throw new ArgumentException("Crowd requires a live owning world", nameof(world));
            var resolved = ResolveCrowdClips(assetId, clips);
            var tex = LoadBatTexture(batBytes, width, height);
            AshfoxCrowdBatch batch = null;
            batch = new AshfoxCrowdBatch(tex, true, mesh, material, subMesh, resolved, capacity, world, () => _crowds.Remove(batch), ResolveNormalScale(assetId));
            _crowds.Add(batch); return batch;
        }

        public void DisposeCrowds() { for (int i = _crowds.Count - 1; i >= 0; i--) _crowds[i].Dispose(); _crowds.Clear(); }
        private static void IndexWorldSpawnPoints(string json, AshfoxWorldManifest manifest)
        {
            if (string.IsNullOrEmpty(json) || manifest?.zones == null) return;
            int zonesIdx = json.IndexOf("\"zones\":[", StringComparison.Ordinal); if (zonesIdx < 0) return;
            foreach (var z in manifest.zones) {
                z.spawnPoints.Clear();
                int nIdx = json.IndexOf("\"name\":\"" + z.name + "\"", zonesIdx, StringComparison.Ordinal); if (nIdx < 0) continue;
                int spIdx = json.IndexOf("\"spawnPoints\":[", nIdx, StringComparison.Ordinal); if (spIdx < 0) continue;
                int arrStart = spIdx + 14; int depth = 0; int end = arrStart;
                for (; end < json.Length; end++) { char c = json[end]; if (c == '[') depth++; else if (c == ']' && --depth == 0) break; }
                string block = json.Substring(arrStart + 1, Math.Max(0, end - arrStart - 1));
                int p = 0;
                while (p < block.Length) {
                    int s = block.IndexOf('[', p); int e = s >= 0 ? block.IndexOf(']', s + 1) : -1; if (e < 0) break;
                    string[] parts = block.Substring(s + 1, e - s - 1).Split(',');
                    if (parts.Length >= 3 && float.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out float x) && float.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out float y) && float.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out float zz)) z.spawnPoints.Add(AshfoxGltfSpace.ToUnity(new Vector3(x, y, zz)));
                    p = e + 1;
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

        public AshfoxWorldHandle LoadWorldFromJson(string worldJson, string baseDir = "")
        {
            if (_disposed) return null;
            string wireError = AshfoxWorldWire.ManifestError(worldJson, out var document);
            if (wireError != null) throw new FormatException("World manifest: " + wireError);
            var manifest = JsonUtility.FromJson<AshfoxWorldManifest>(worldJson);
            if (document.TryGetValue("cameraSpawn", out var spawn))
                manifest.cameraSpawn.camera = ResolvedCamera.FromSpawn(spawn);
            if (manifest.worldState != null && !(document.TryGetValue("worldState", out var state)
                && state is Dictionary<string, object> fields && fields.ContainsKey("life")))
                manifest.worldState.life = null;
            manifest.worldState?.life?.ambientPresets?.Bind(document);
            IndexWorldSpawnPoints(worldJson, manifest);
            AshfoxWorldHandle handle = null;
            handle = new AshfoxWorldHandle(manifest, baseDir, transform, () => DisposeWorldEntities(handle));
            if (document.TryGetValue("ambience", out var ambience)) handle.BindAmbience(this, ambience);
            _worlds.Add(handle);
            return handle;
        }

        public AshfoxWorldHandle LoadWorldFromStreamingAssets(string relativePath)
        {
            string full = Path.Combine(Application.streamingAssetsPath, relativePath);
            return LoadWorldFromJson(File.ReadAllText(full), Path.GetDirectoryName(full));
        }
        public void DisposeWorlds() { for (int i = _worlds.Count - 1; i >= 0; i--) _worlds[i].Dispose(); _worlds.Clear(); }
    }
}
