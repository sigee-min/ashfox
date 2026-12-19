// Layer 2 Unity core: BAT crowd buffer logic and AshfoxAssetActor (actor/socket/armor/IK/hitzone/damage state).
// @ashfox:crowd-core-start
    public sealed class AshfoxCrowdClip
    {
        public string Name; public int Id; public int StartRow; public int FrameCount; public float DurationSeconds; public bool Loop;
        public AshfoxCrowdClip(string name, int id, int startRow, int frameCount, float durationSeconds, bool loop)
        { Name = name; Id = id; StartRow = startRow; FrameCount = frameCount; DurationSeconds = durationSeconds; Loop = loop; }
    }

    public sealed class AshfoxCrowdBatch : IDisposable
    {
        public const int MaxBatch = 1023;
        public const string CrowdSkinShaderSource = AshfoxSdkShaders.CrowdSkin;

        private readonly Mesh _mesh; private readonly bool _ownsMesh; private readonly Material _material; private readonly int _subMesh;
        private readonly Texture2D _batTexture; private readonly bool _ownsTexture;
        private readonly Dictionary<string, AshfoxCrowdClip> _clips;
        private readonly List<Matrix4x4> _matrices = new List<Matrix4x4>();
        private readonly List<Vector4> _clipVecs = new List<Vector4>();
        private readonly List<Vector4> _stateVecs = new List<Vector4>();
        private readonly List<int> _ids = new List<int>();
        private readonly Dictionary<int, int> _slots = new Dictionary<int, int>();
        private readonly Matrix4x4[] _matBuf = new Matrix4x4[MaxBatch];
        private readonly Vector4[] _clipBuf = new Vector4[MaxBatch];
        private readonly Vector4[] _stateBuf = new Vector4[MaxBatch];
        private readonly AshfoxCrowdDrawAdapter _drawAdapter = new AshfoxCrowdDrawAdapter();
        private readonly Action _onDispose; private AshfoxCrowdClip _defaultClip; private Vector4 _normScale = new Vector4(1f, 1f, 1f, 0f); private float _time; private int _nextId; private bool _disposed;

        private static AshfoxCrowdClip ValidateAndCopyClip(string name, AshfoxCrowdClip clip, int height)
        {
            if (clip == null || string.IsNullOrEmpty(name))
                throw new ArgumentException("Crowd clip and name must be non-null.");
            if (height < 1 || clip.StartRow < 0 || clip.FrameCount < 1 || clip.StartRow > height - clip.FrameCount)
                throw new ArgumentException($"Crowd clip '{name}' [{clip.StartRow}, +{clip.FrameCount}) exceeds BAT texture height {height}.");
            return new AshfoxCrowdClip(name, clip.Id, clip.StartRow, clip.FrameCount, clip.DurationSeconds, clip.Loop);
        }

        internal static Dictionary<string, AshfoxCrowdClip> SnapshotClips(IReadOnlyDictionary<string, AshfoxCrowdClip> clips, int height)
        {
            var copy = new Dictionary<string, AshfoxCrowdClip>();
            if (clips != null)
                foreach (var kv in clips)
                    copy[kv.Key] = ValidateAndCopyClip(kv.Key, kv.Value, height);
            return copy;
        }

        public AshfoxCrowdBatch(Texture2D batTexture, bool ownsTexture, Mesh mesh, Material material, int subMesh, IReadOnlyDictionary<string, AshfoxCrowdClip> clips, int capacity, AshfoxWorldHandle world, Action onDispose = null, Vector3? normalScale = null)
        {
            World = world ?? throw new ArgumentNullException(nameof(world));
            _clips = SnapshotClips(clips, batTexture != null ? batTexture.height : 0);
            foreach (var clip in _clips.Values) { _defaultClip = clip; break; }
            _batTexture = batTexture; _ownsTexture = ownsTexture; _material = material; _subMesh = subMesh; _onDispose = onDispose;
            if (mesh != null)
            {
                _mesh = UnityEngine.Object.Instantiate(mesh); _ownsMesh = true;
                var b = _mesh.bounds; b.Expand(Mathf.Max(16f, b.size.magnitude * 4f)); _mesh.bounds = b;
            }
            Capacity = Mathf.Max(0, capacity);
            if (normalScale.HasValue) _normScale = new Vector4(normalScale.Value.x, normalScale.Value.y, normalScale.Value.z, 0f);
            if (_material != null && !_material.enableInstancing) _material.enableInstancing = true;
        }

        public AshfoxWorldHandle World { get; }
        public int Capacity { get; }
        public int Count => _matrices.Count;
        public int DrawCallCount => (_matrices.Count + MaxBatch - 1) / MaxBatch;
        public void DefineClip(AshfoxCrowdClip clip)
        {
            if (clip == null) return;
            var copy = ValidateAndCopyClip(clip.Name, clip, _batTexture != null ? _batTexture.height : 0);
            _clips[copy.Name] = copy;
            if (_defaultClip == null) _defaultClip = copy;
        }

        public int Add(Matrix4x4 matrix, string clipName = null)
        {
            if (_disposed || _matrices.Count >= Capacity) return -1;
            int id = _nextId++; var clip = !string.IsNullOrEmpty(clipName) && _clips.TryGetValue(clipName, out var found) ? found : _defaultClip;
            _slots[id] = _matrices.Count; _ids.Add(id); _matrices.Add(matrix);
            _clipVecs.Add(clip != null ? new Vector4(clip.StartRow, clip.FrameCount, clip.DurationSeconds, clip.Loop ? 1f : 0f) : Vector4.zero);
            _stateVecs.Add(new Vector4(_time, 1f, 1f, 0f));
            return id;
        }

        public bool SetTransform(int id, Matrix4x4 matrix)
        {
            if (!_slots.TryGetValue(id, out var slot)) return false;
            _matrices[slot] = matrix; return true;
        }

        public bool SetWetExposure(int id, float exposure)
        {
            if (!_slots.TryGetValue(id, out var slot)) return false;
            var s = _stateVecs[slot];
            s.z = Mathf.Clamp01(exposure);
            _stateVecs[slot] = s;
            return true;
        }

        public void SyncWetExposure()
        {
            if (_disposed || World.IsDisposed) return;
            for (int i = 0; i < _matrices.Count; i++)
            {
                var c = _matrices[i].GetColumn(3);
                var s = _stateVecs[i];
                s.z = AshfoxWetBinding.EntityExposure(c.x,c.y,c.z,(x,y,z) => World.QueryWetExposureAt(new Vector3(x,y,z)));
                _stateVecs[i] = s;
            }
        }

        public bool Play(int id, string clipName, bool? loop = null, float phase = 0f, float speed = 1f)
        {
            if (!_slots.TryGetValue(id, out var slot) || !_clips.TryGetValue(clipName, out var clip)) return false;
            _clipVecs[slot] = new Vector4(clip.StartRow, clip.FrameCount, clip.DurationSeconds, (loop ?? clip.Loop) ? 1f : 0f);
            float exp = _stateVecs[slot].z;
            _stateVecs[slot] = new Vector4(_time - phase, speed, exp, 0f); return true;
        }

        public bool Remove(int id)
        {
            if (!_slots.TryGetValue(id, out var slot)) return false;
            int last = _matrices.Count - 1;
            _matrices[slot] = _matrices[last]; _clipVecs[slot] = _clipVecs[last]; _stateVecs[slot] = _stateVecs[last];
            _ids[slot] = _ids[last]; _slots[_ids[slot]] = slot;
            _matrices.RemoveAt(last); _clipVecs.RemoveAt(last); _stateVecs.RemoveAt(last); _ids.RemoveAt(last); _slots.Remove(id);
            return true;
        }

        public void SetBounds(Bounds localBounds) { if (_mesh != null) _mesh.bounds = localBounds; }
        public void Update(float dt) { if (!_disposed && dt > 0f) _time += dt; }

        public void Render()
        {
            if (_disposed || World.IsDisposed || _mesh == null || _material == null || _batTexture == null) return;
            for (int start = 0; start < _matrices.Count; start += MaxBatch)
            {
                int n = Mathf.Min(MaxBatch, _matrices.Count - start);
                _matrices.CopyTo(start, _matBuf, 0, n); _clipVecs.CopyTo(start, _clipBuf, 0, n); _stateVecs.CopyTo(start, _stateBuf, 0, n);
                _drawAdapter.DrawCrowdBatch(_mesh, _subMesh, _material, _batTexture, _time, _normScale, _matBuf, _clipBuf, _stateBuf, n, World.GetWetness());
            }
        }

        public void Dispose()
        {
            if (_disposed) return; _disposed = true;
            _matrices.Clear(); _clipVecs.Clear(); _stateVecs.Clear(); _ids.Clear(); _slots.Clear();
            if (_ownsMesh && _mesh != null) UnityEngine.Object.Destroy(_mesh);
            if (_ownsTexture && _batTexture != null) UnityEngine.Object.Destroy(_batTexture);
            _onDispose?.Invoke();
        }
    }
// @ashfox:crowd-core-end
