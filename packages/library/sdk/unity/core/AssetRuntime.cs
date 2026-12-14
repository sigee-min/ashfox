    public sealed class AshfoxRuntime : MonoBehaviour
    {
        public const float Lod1Distance = 18f;
        public const float Lod2Distance = 45f;
        public const float AnimCullDistance = 80f;
        private readonly Dictionary<string, AshfoxAssetEntry> _assets = new Dictionary<string, AshfoxAssetEntry>();
        public AshfoxAssetEntry GetAssetEntry(string assetId) => !string.IsNullOrEmpty(assetId) && _assets.TryGetValue(assetId, out var entry) ? entry : null;
        private readonly Dictionary<string, Queue<GameObject>> _vfxPools = new Dictionary<string, Queue<GameObject>>();
        private readonly Dictionary<string, GameObject> _vfxPrefabs = new Dictionary<string, GameObject>();
        private readonly Dictionary<string, AudioClip> _audioClips = new Dictionary<string, AudioClip>();
        private readonly Stack<AudioSource> _sourcePool = new Stack<AudioSource>();
        private readonly Dictionary<(Mesh, Material, int), AshfoxInstancedBatch> _instanced = new Dictionary<(Mesh, Material, int), AshfoxInstancedBatch>();
        private readonly List<AshfoxAssetActor> _actors = new List<AshfoxAssetActor>();
        private int _frameIndex;
        private Camera[] _scatterCameras = Array.Empty<Camera>();
        private bool _hotReloadEnabled;
        private string _hotReloadBaseUrl = "";
        private float _hotReloadInterval = 0.5f;
        private float _hotReloadTimer;
        private string _lastHotReloadHash = "";
        private UnityWebRequest _sseRequest;
        private UnityWebRequest _latestRequest;
        private int _sseOffset;
        private bool _disposed;
        public event Action<AshfoxAssetUpdateEvent> OnAssetUpdated;
        private readonly List<AshfoxWorldHandle> _worlds = new List<AshfoxWorldHandle>();
        private readonly Dictionary<string, Dictionary<string, AshfoxClipMeta>> _clipMeta = new Dictionary<string, Dictionary<string, AshfoxClipMeta>>();
        private sealed class AshfoxActiveVfx { public string id; public GameObject go; public float elapsed; public float duration; public bool loop; }
        private readonly Dictionary<string, AshfoxVfxSpec> _vfxSpecs = new Dictionary<string, AshfoxVfxSpec>();
        private readonly List<AshfoxActiveVfx> _activeVfx = new List<AshfoxActiveVfx>();
        public AshfoxManifest Manifest { get; private set; }

        /// <summary>Loads <c>assets.json</c> through the canonical game asset wire schema, throwing <see cref="FormatException"/> on any violation.</summary>
        public AshfoxManifest LoadManifestFromJson(string json)
        {
            string wireError = AshfoxGameWire.ManifestError(json);
            if (wireError != null) throw new FormatException("Game asset manifest: " + wireError);
            var manifest = JsonUtility.FromJson<AshfoxManifest>(json);
            var document = (Dictionary<string, object>)new AshfoxWorldWire.JsonCursor(json).ReadDocument();
            var entries = (List<object>)document["assets"];
            for (int i = 0; i < entries.Count; i++)
            {
                var entry = (Dictionary<string, object>)entries[i];
                manifest.assets[i].armor = ReadArmor(entry, manifest.assets[i].armor);
                if ((string)entry["kind"] == "sound")
                    DeriveSoundDurations(entry, manifest.assets[i].variants);
            }
            Manifest = manifest;
            _assets.Clear(); _crowdClips.Clear();
            foreach (var entry in Manifest.assets) { _assets[entry.id] = entry; IndexManifestCrowdClips(json, entry); }
            return Manifest;
        }
        public AshfoxManifest LoadManifestFromStreamingAssets(string relativePath = "assets.json")
        {
            string full = Path.Combine(Application.streamingAssetsPath, relativePath);
            _manifestDir = Path.GetDirectoryName(full) ?? "";
            return LoadManifestFromJson(File.ReadAllText(full));
        }
        private static void DeriveSoundDurations(Dictionary<string, object> entry, AshfoxSoundVariant[] variants)
        {
            var raw = (List<object>)entry["variants"];
            for (int i = 0; i < raw.Count; i++)
            {
                var variant = (Dictionary<string, object>)raw[i];
                variants[i].durationSeconds = (float)AshfoxGameWire.SoundDurationSeconds((double)variant["frames"]);
            }
        }
        private static AshfoxArmorMeta ReadArmor(Dictionary<string, object> document, AshfoxArmorMeta armor)
        {
            if (!document.TryGetValue("armor", out var declaration)) return null;
            if (!(declaration is Dictionary<string, object> piece)
                || !piece.TryGetValue("rig", out var rig) || !(rig is string rigId) || string.IsNullOrEmpty(rigId)
                || !piece.TryGetValue("slot", out var slot) || !(slot is string slotId) || string.IsNullOrEmpty(slotId))
                throw new FormatException("Malformed armor metadata: rig and slot must be nonempty strings.");
            return armor ?? throw new FormatException("Declared armor metadata could not be deserialized.");
        }

        public static AshfoxHooksDocument LoadHooksFromJson(string json)
        {
            var document = (Dictionary<string, object>)new AshfoxWorldWire.JsonCursor(json).ReadDocument();
            var hooks = JsonUtility.FromJson<AshfoxHooksDocument>(json);
            hooks.armor = ReadArmor(document, hooks.armor);
            return hooks;
        }
        public static AshfoxVfxSpec LoadVfxSpecFromJson(string json) => JsonUtility.FromJson<AshfoxVfxSpec>(json);
        private string _manifestDir = "";
        public void RegisterVfxPrefab(string id, GameObject prefab)
        {
            _vfxPrefabs[id] = prefab;
            var spec = LoadManifestVfxSpec(id);
            if (spec == null) Debug.LogWarning($"Ashfox: no .vfx.json for {id} (LoadManifestFromStreamingAssets first); VFX blend modes not applied");
            else ApplyVfxBlend(prefab, spec);
        }
        private AshfoxVfxSpec LoadManifestVfxSpec(string id)
        {
            if (!_assets.TryGetValue(id, out var entry) || string.IsNullOrEmpty(entry.vfxSpec) || string.IsNullOrEmpty(_manifestDir)) return null;
            string full = Path.Combine(_manifestDir, entry.vfxSpec);
            return File.Exists(full) ? LoadVfxSpecFromJson(File.ReadAllText(full)) : null;
        }
        /// <summary>Straight-alpha texels: alpha is applied once by the blend state, never premultiplied again.</summary>
        public static void ApplyVfxBlend(GameObject root, AshfoxVfxSpec spec)
        {
            var table = new Dictionary<string, string>();
            foreach (var el in spec.elements ?? Array.Empty<AshfoxVfxLayer>()) table[AshfoxSdkTuning.VfxElementPrefix + el.id] = el.blendMode;
            foreach (var b in spec.bursts ?? Array.Empty<AshfoxVfxLayer>()) table[AshfoxSdkTuning.VfxBurstPrefix + b.id] = b.blendMode;
            foreach (var r in root.GetComponentsInChildren<Renderer>(true))
                foreach (var mat in r.sharedMaterials)
                    if (mat != null && table.TryGetValue(mat.name.Replace(" (Instance)", ""), out var mode)) ApplyVfxBlendMode(mat, mode);
        }
        private static void ApplyVfxBlendMode(Material mat, string mode)
        {
            if (!AshfoxSdkTuning.TryResolveVfxDstBlend(mode, out var dst)) { Debug.LogError($"Ashfox: unknown VFX blend mode \"{mode}\" on {mat.name}"); return; }
            if (!mat.HasProperty("_SrcBlend") || !mat.HasProperty("_DstBlend"))
            {
                Debug.LogWarning($"Ashfox: shader {mat.shader.name} on {mat.name} exposes no _SrcBlend/_DstBlend; VFX blend mode {mode} not applied");
                return;
            }
            mat.SetOverrideTag("RenderType", "Transparent");
            mat.SetInt("_SrcBlend", (int)UnityEngine.Rendering.BlendMode.SrcAlpha);
            mat.SetInt("_DstBlend", (int)dst);
            if (mat.HasProperty("_ZWrite")) mat.SetInt("_ZWrite", 0);
            if (mat.HasProperty("_Surface")) mat.SetFloat("_Surface", 1f);
            mat.renderQueue = (int)UnityEngine.Rendering.RenderQueue.Transparent;
        }
        public AshfoxSoundVariant PrimaryVariant(string id) => _assets.TryGetValue(id, out var entry) && entry.variants != null && entry.variants.Length > 0 ? entry.variants[0] : null;
        public bool IsStreamed(string id) => PrimaryVariant(id)?.stream ?? false;
        public bool IsLoop(string id) => PrimaryVariant(id)?.playback?.kind == "loop";
        public AudioClipLoadType PreferredLoadType(string id) => IsStreamed(id) ? AudioClipLoadType.Streaming : AudioClipLoadType.DecompressOnLoad;
        public AudioType PreferredAudioType(string id) => ResolveCodec(id) == "ogg" ? AudioType.OGGVORBIS : AudioType.WAV;
        public string ResolveCodec(string id)
        {
            var variant = PrimaryVariant(id);
            if (variant != null && !string.IsNullOrEmpty(variant.codec)) return variant.codec;
            return _assets.TryGetValue(id, out var entry) && !string.IsNullOrEmpty(entry.codec) ? entry.codec : "wav";
        }

        public void ConfigureAudioDownload(string id, DownloadHandlerAudioClip handler)
        {
            if (handler != null) handler.streamAudio = IsStreamed(id);
        }

        public void RegisterAudioClip(string id, AudioClip clip)
        {
            if (clip == null) return;
            _audioClips[id] = clip;
            if (!IsStreamed(id) && clip.loadState == AudioDataLoadState.Unloaded) clip.LoadAudioData();
        }

        public void PrewarmAudioSources(int count)
        {
            if (_disposed) return;
            for (int i = 0; i < count; i++) ReturnAudioSource(CreateAudioSource());
        }

        public AudioSource RentAudioSource()
        {
            if (_disposed) return null;
            var source = _sourcePool.Count > 0 ? _sourcePool.Pop() : CreateAudioSource();
            source.gameObject.SetActive(true);
            return source;
        }

        internal AudioClip AmbienceClip(string id) => _audioClips.TryGetValue(id, out var clip) ? clip : null;

        public void ReturnAudioSource(AudioSource source)
        {
            if (source == null) return;
            source.Stop(); source.clip = null; source.loop = false;
            var filter = source.GetComponent<AudioLowPassFilter>();
            if (filter != null) filter.enabled = false;
            source.outputAudioMixerGroup = null;
            source.volume = source.spatialBlend = source.dopplerLevel = 1;
            source.minDistance = 1;
            source.maxDistance = 500;
            if (_disposed) { Destroy(source.gameObject); return; }
            source.gameObject.SetActive(false);
            _sourcePool.Push(source);
        }

        private AudioSource CreateAudioSource()
        {
            var go = new GameObject("ashfox_audio");
            go.transform.SetParent(transform, false);
            var source = go.AddComponent<AudioSource>();
            source.playOnAwake = false; source.spatialBlend = 1.0f;
            return source;
        }

        public bool TryPlaySound(string id, AudioSource source)
        {
            if (source == null || !_audioClips.TryGetValue(id, out var clip)) return false;
            source.spatialBlend = 1.0f;
            if (IsLoop(id)) { source.clip = clip; source.loop = true; source.Play(); }
            else source.PlayOneShot(clip);
            return true;
        }

        public void RegisterVfxPrefab(string id, GameObject prefab, AshfoxVfxSpec spec)
        {
            if (prefab == null || spec == null || spec.durationSeconds <= 0f || (spec.loop != "loop" && spec.loop != "once"))
            {
                Debug.LogError("ashfox: VFX \"" + id + "\" needs its prefab and its .vfx.json spec (loop, durationSeconds > 0)");
                return;
            }
            _vfxPrefabs[id] = prefab; _vfxSpecs[id] = spec;
            ApplyVfxBlend(prefab, spec);
        }

        public bool IsVfxLoop(string id) => _vfxSpecs.TryGetValue(id, out var spec) && spec.loop == "loop";

        public void PrewarmVfxPool(string id, GameObject prefab, AshfoxVfxSpec spec, int count)
        {
            if (_disposed) return;
            RegisterVfxPrefab(id, prefab, spec);
            if (!_vfxPrefabs.ContainsKey(id)) return;
            if (!_vfxPools.TryGetValue(id, out var pool)) { pool = new Queue<GameObject>(); _vfxPools[id] = pool; }
            for (int i = 0; i < count; i++) { var go = Instantiate(prefab, transform); go.SetActive(false); pool.Enqueue(go); }
        }

        public GameObject SpawnVfx(string id, Transform anchor)
        {
            if (_disposed) return null;
            if (!_vfxSpecs.TryGetValue(id, out var spec)) { Debug.LogError("ashfox: VFX \"" + id + "\" is not registered; call RegisterVfxPrefab with its .vfx.json spec"); return null; }
            GameObject instance = _vfxPools.TryGetValue(id, out var pool) && pool.Count > 0 ? pool.Dequeue() : Instantiate(_vfxPrefabs[id]);
            instance.transform.SetParent(anchor != null ? anchor : transform, false);
            instance.transform.localPosition = Vector3.zero; instance.transform.localRotation = Quaternion.identity;
            instance.SetActive(true);
            bool loop = spec.loop == "loop";
            RestartVfxClip(instance, loop);
            _activeVfx.Add(new AshfoxActiveVfx { id = id, go = instance, duration = spec.durationSeconds, loop = loop });
            return instance;
        }

        private static void RestartVfxClip(GameObject instance, bool loop)
        {
            var animator = instance.GetComponentInChildren<Animator>(true);
            if (animator != null) { animator.Rebind(); animator.Update(0f); }
        }

        public void StopVfx(GameObject instance)
        {
            for (int i = _activeVfx.Count - 1; i >= 0; i--) if (_activeVfx[i].go == instance) { ReturnVfx(_activeVfx[i].id, instance); return; }
        }

        public void ReturnVfx(string id, GameObject instance)
        {
            if (instance == null) return;
            for (int i = _activeVfx.Count - 1; i >= 0; i--) if (_activeVfx[i].go == instance) _activeVfx.RemoveAt(i);
            if (_disposed) { Destroy(instance); return; }
            instance.SetActive(false); instance.transform.SetParent(transform, false);
            if (!_vfxPools.TryGetValue(id, out var pool)) { pool = new Queue<GameObject>(); _vfxPools[id] = pool; }
            pool.Enqueue(instance);
        }

        private void TickVfx(float dt)
        {
            for (int i = _activeVfx.Count - 1; i >= 0; i--)
            {
                if (i >= _activeVfx.Count) continue;
                var vfx = _activeVfx[i];
                if (vfx.go == null) { _activeVfx.RemoveAt(i); continue; }
                vfx.elapsed += dt;
                if (vfx.elapsed < vfx.duration) continue;
                if (!vfx.loop) { ReturnVfx(vfx.id, vfx.go); continue; }
                while (vfx.elapsed >= vfx.duration) vfx.elapsed -= vfx.duration;
                RestartVfxClip(vfx.go, true);
            }
        }

        private void DisposeVfx()
        {
            foreach (var vfx in _activeVfx) if (vfx.go != null) Destroy(vfx.go);
            _activeVfx.Clear();
            foreach (var pool in _vfxPools.Values) while (pool.Count > 0) { var go = pool.Dequeue(); if (go != null) Destroy(go); }
            _vfxPools.Clear(); _vfxPrefabs.Clear(); _vfxSpecs.Clear();
        }

        public static int AttachGlbNodeMeta(GameObject root, byte[] glb) => AshfoxWorldBatch.AttachNodeMetaFromGlb(root, glb);

        public static int AttachGltfNodeMeta(GameObject root, string gltfJson) => AshfoxWorldBatch.AttachNodeMetaFromGltfJson(root, gltfJson);

        public void RegisterModelGlb(string assetId, byte[] glb) => _clipMeta[assetId] = LoadClipMetaFromGlb(glb);

        public AshfoxClipMeta FindClipMeta(string assetId, string clipName) =>
            assetId != null && clipName != null && _clipMeta.TryGetValue(assetId, out var clips) && clips.TryGetValue(clipName, out var meta) ? meta : null;

        public static Dictionary<string, AshfoxClipMeta> LoadClipMetaFromGlb(byte[] glb)
        {
            if (glb == null || glb.Length < 20 || BitConverter.ToUInt32(glb, 0) != 0x46546C67u) throw new InvalidDataException("ashfox: clip metadata needs the exported binary glTF (.glb)");
            int jsonLength = (int)BitConverter.ToUInt32(glb, 12);
            if (BitConverter.ToUInt32(glb, 16) != 0x4E4F534Au || jsonLength < 0 || 20 + jsonLength > glb.Length) throw new InvalidDataException("ashfox: GLB has no JSON chunk");
            return LoadClipMetaFromGltfJson(Encoding.UTF8.GetString(glb, 20, jsonLength));
        }

        public static Dictionary<string, AshfoxClipMeta> LoadClipMetaFromGltfJson(string json)
        {
            var result = new Dictionary<string, AshfoxClipMeta>();
            var doc = JsonUtility.FromJson<AshfoxGltfClipDocument>(json);
            if (doc?.animations == null) return result;
            int cursor = Math.Max(0, json.IndexOf("\"animations\"", StringComparison.Ordinal));
            foreach (var clip in doc.animations)
            {
                var ex = clip.extras;
                if (ex == null || (ex.ashfoxLoop != "loop" && ex.ashfoxLoop != "once" && ex.ashfoxLoop != "hold_on_last_frame") || ex.ashfoxDurationSeconds < 0f)
                    throw new InvalidDataException("ashfox: animation \"" + clip.name + "\" has no ashfoxLoop/ashfoxDurationSeconds extras; export it with Ashfox");
                var cues = ex.ashfoxCues ?? Array.Empty<AshfoxClipCue>();
                cursor = AttachCuePayloads(json, cursor, cues);
                result[clip.name] = new AshfoxClipMeta { name = clip.name, loop = ex.ashfoxLoop == "loop", durationSeconds = ex.ashfoxDurationSeconds, cues = cues };
            }
            return result;
        }

        private const char JsonOpen = (char)123; private const char JsonClose = (char)125;

        private static int AttachCuePayloads(string json, int cursor, AshfoxClipCue[] cues)
        {
            if (cues.Length == 0) return cursor;
            int key = json.IndexOf("\"ashfoxCues\"", cursor, StringComparison.Ordinal);
            if (key < 0) return cursor;
            int pos = json.IndexOf('[', key);
            foreach (var cue in cues)
            {
                int open = json.IndexOf(JsonOpen, pos); int close = MatchJsonObject(json, open);
                if (close < 0) break;
                string obj = json.Substring(open, close - open + 1);
                int payloadKey = obj.IndexOf("\"payload\"", StringComparison.Ordinal);
                if (payloadKey >= 0) { int po = obj.IndexOf(JsonOpen, payloadKey); int pc = MatchJsonObject(obj, po); if (pc > po) cue.payloadJson = obj.Substring(po, pc - po + 1); }
                pos = close + 1;
            }
            return pos;
        }

        private static int MatchJsonObject(string s, int open)
        {
            if (open < 0) return -1;
            int depth = 0; bool inString = false;
            for (int i = open; i < s.Length; i++)
            {
                char c = s[i];
                if (inString) { if (c == '\\') i++; else if (c == '"') inString = false; continue; }
                if (c == '"') inString = true;
                else if (c == JsonOpen) depth++;
                else if (c == JsonClose && --depth == 0) return i;
            }
            return -1;
        }

        public AshfoxAssetActor Spawn(string assetId, GameObject prefab, AshfoxWorldHandle world, Vector3 position, Quaternion rotation, string hooksJson = null)
        {
            if (world == null || world.IsDisposed || !_worlds.Contains(world)) throw new ArgumentException("Actor requires a live owning world", nameof(world));
            _assets.TryGetValue(assetId, out var entry);
            var hooks = string.IsNullOrEmpty(hooksJson) ? null : LoadHooksFromJson(hooksJson);
            var go = Instantiate(prefab, position, rotation);
            var actor = go.GetComponent<AshfoxAssetActor>() ?? go.AddComponent<AshfoxAssetActor>();
            actor.Initialize(this, assetId, hooks, hooks?.colliders ?? entry?.colliders);
            actor.BindOwningWorld(world);
            _actors.Add(actor);
            return actor;
        }

        public void Update(float dt, Camera camera = null) =>
            UpdateAt(dt, camera != null ? (Vector3?)camera.transform.position : null, camera);

        public void Update(float dt, Vector3 cameraPosition) => UpdateAt(dt, cameraPosition, Camera.main);

        private void UpdateAt(float dt, Vector3? cameraPosition, Camera camera)
        {
            for (int i = _actors.Count - 1; i >= 0; i--)
            {
                var actor = _actors[i];
                if (actor == null) { _actors.RemoveAt(i); continue; }
                float distSq = cameraPosition.HasValue ? (actor.transform.position - cameraPosition.Value).sqrMagnitude : 0f;
                actor.TickAnimation(dt, distSq, _frameIndex);
                actor.SyncWetExposure();
            }
            _frameIndex++;
            TickVfx(dt);
            foreach (var c in _crowds)
            {
                c.Update(dt);
                c.SyncWetExposure();
                c.Render();
            }
            var focusPos = cameraPosition ?? (Camera.main != null ? (Vector3?)Camera.main.transform.position : null);
            foreach (var world in _worlds)
            {
                if (focusPos.HasValue) world.UpdateColliderRing(focusPos.Value);
                world.UpdateAtmosphere(dt);
                world.UpdateAmbience(dt, focusPos);
                world.ReleaseExpiredViews();
                world.UpdatePoints(focusPos);
            }
            int cameraCount = Camera.allCamerasCount;
            if (_scatterCameras.Length < cameraCount) _scatterCameras = new Camera[cameraCount];
            if (cameraCount > 0) cameraCount = Camera.GetAllCameras(_scatterCameras);
            bool supplied = false;
            for (int i = 0; i < cameraCount; i++)
            {
                var renderingCamera = _scatterCameras[i];
                supplied |= renderingCamera == camera;
                foreach (var world in _worlds) world.RenderScatter(renderingCamera);
            }
            if (camera != null && !supplied)
                foreach (var world in _worlds) world.RenderScatter(camera);
        }

        public void EnableHotReload(string devServerUrl = "http://127.0.0.1:4173", float pollIntervalSeconds = 0.5f)
        {
            DisableHotReload();
            _hotReloadEnabled = true;
            _hotReloadBaseUrl = string.IsNullOrEmpty(devServerUrl) ? "http://127.0.0.1:4173" : devServerUrl.TrimEnd('/');
            _hotReloadInterval = Mathf.Max(0.1f, pollIntervalSeconds);
            _hotReloadTimer = 0f;
            StartSseStream();
            RequestLatestEvent();
        }

        public void DisableHotReload()
        {
            _hotReloadEnabled = false;
            _sseOffset = 0;
            if (_sseRequest != null) { _sseRequest.Abort(); _sseRequest.Dispose(); _sseRequest = null; }
            if (_latestRequest != null) { _latestRequest.Abort(); _latestRequest.Dispose(); _latestRequest = null; }
        }

        public void Dispose()
        {
            _disposed = true;
            DisableHotReload();
            OnAssetUpdated = null;
            foreach (var actor in _actors) if (actor != null) Destroy(actor.gameObject);
            _actors.Clear(); _instanced.Clear(); _audioClips.Clear(); DisposeCrowds(); DisposeWorlds();
            DisposeVfx();
            while (_sourcePool.Count > 0) { var src = _sourcePool.Pop(); if (src != null) Destroy(src.gameObject); }
        }

        private void OnDestroy() => Dispose();

        private void StartSseStream()
        {
            if (!_hotReloadEnabled || string.IsNullOrEmpty(_hotReloadBaseUrl)) return;
            _sseOffset = 0;
            _sseRequest = UnityWebRequest.Get(_hotReloadBaseUrl + "/events");
            _sseRequest.SendWebRequest();
        }

        private void RequestLatestEvent()
        {
            if (!_hotReloadEnabled || string.IsNullOrEmpty(_hotReloadBaseUrl) || _latestRequest != null) return;
            _latestRequest = UnityWebRequest.Get(_hotReloadBaseUrl + "/events/latest.json");
            _latestRequest.SendWebRequest();
        }

        public bool ProcessHotReloadPayload(string payload)
        {
            if (string.IsNullOrEmpty(payload)) return false;
            bool applied = false;
            foreach (var rawLine in payload.Split('\n'))
            {
                string line = rawLine.Trim();
                if (line.Length == 0) continue;
                string json = line.StartsWith("data:", StringComparison.Ordinal) ? line.Substring(5).Trim() : line;
                if (json.Length == 0 || json[0] != (char)123) continue;
                var ev = JsonUtility.FromJson<AshfoxAssetUpdateEvent>(json);
                if (ev == null) continue;
                if (ev.type != "asset_updated") { if (ev.kind == "ready") RequestLatestEvent(); continue; }
                if (string.IsNullOrEmpty(ev.hash) || ev.hash == _lastHotReloadHash) continue;
                _lastHotReloadHash = ev.hash; applied = true; OnAssetUpdated?.Invoke(ev);
            }
            return applied;
        }

        private void TickHotReload(float dt)
        {
            if (!_hotReloadEnabled) return;
            if (_sseRequest != null)
            {
                string text = _sseRequest.downloadHandler != null ? _sseRequest.downloadHandler.text : "";
                if (!string.IsNullOrEmpty(text) && text.Length > _sseOffset)
                {
                    int nl = text.LastIndexOf('\n');
                    if (nl >= _sseOffset) { ProcessHotReloadPayload(text.Substring(_sseOffset, nl - _sseOffset + 1)); _sseOffset = nl + 1; }
                }
                if (_sseRequest.isDone) { _sseRequest.Dispose(); _sseRequest = null; }
            }
            if (_latestRequest != null && _latestRequest.isDone)
            {
                if (_latestRequest.result == UnityWebRequest.Result.Success) ProcessHotReloadPayload(_latestRequest.downloadHandler.text);
                _latestRequest.Dispose(); _latestRequest = null;
            }
            _hotReloadTimer += dt;
            if (_sseRequest == null && _hotReloadTimer >= _hotReloadInterval) { _hotReloadTimer = 0f; RequestLatestEvent(); }
        }
