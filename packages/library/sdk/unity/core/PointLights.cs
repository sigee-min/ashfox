        private sealed class Caster
        {
            public Renderer renderer;
            public Bounds? previous;
            public Matrix4x4 matrix;
            public Mesh mesh;
            public MeshFilter filter;
            public bool dynamic;
            private Transform[] bones;
            private Matrix4x4[] pose;

            // A fixed renderer AABB can contain many poses. Cache the rig per mesh
            // so sampling animation does not allocate a new bones array each frame.
            public bool RefreshPose(SkinnedMeshRenderer skin)
            {
                if (bones == null || mesh != skin.sharedMesh)
                {
                    bones = skin.bones;
                    pose = new Matrix4x4[bones.Length];
                }
                bool changed = false;
                for (int i = 0; i < bones.Length; i++)
                {
                    var current = bones[i] == null ? default(Matrix4x4) : bones[i].localToWorldMatrix;
                    if (pose[i].Equals(current)) continue;
                    pose[i] = current;
                    changed = true;
                }
                return changed;
            }
        }
        private readonly Dictionary<Renderer, Caster> _casters = new Dictionary<Renderer, Caster>();
        private readonly List<Renderer> _removed = new List<Renderer>();
        private readonly List<Light> _pool = new List<Light>();
        private readonly List<(double score, float distance, int order, AshfoxWorldNightLight fixture)> _nearby =
            new List<(double, float, int, AshfoxWorldNightLight)>();
        private readonly HashSet<string> _seenLightIds = new HashSet<string>();
        private readonly HashSet<string> _seenMountKeys = new HashSet<string>();
        private readonly PointSchedule _schedule = new PointSchedule();
        private int _shadowFrame;

        internal void TrackCaster(Renderer renderer, bool moving)
        {
            if (renderer == null || _casters.ContainsKey(renderer)) return;
            _casters.Add(renderer, new Caster {
                renderer = renderer, filter = renderer.GetComponent<MeshFilter>(),
                dynamic = moving
            });
        }

        private static Bounds GltfBounds(Bounds bounds)
        {
            var p = bounds.center;
            return new Bounds(new Vector3(AshfoxGltfSpace.ToGltfX(p.x), p.y, p.z), bounds.size);
        }

        private void RefreshCasters(bool active)
        {
            foreach (var pair in _casters)
            {
                var caster = pair.Value;
                var r = pair.Key;
                if (r == null)
                {
                    if (caster.previous.HasValue) _schedule.Invalidate(caster.previous.Value, _shadowFrame, !caster.dynamic);
                    _removed.Add(r);
                    continue;
                }
                if (!active) continue;
                bool live = r.enabled && r.gameObject.activeInHierarchy &&
                    r.shadowCastingMode != UnityEngine.Rendering.ShadowCastingMode.Off;
                Bounds? next = live ? GltfBounds(r.bounds) : (Bounds?)null;
                var mesh = caster.filter != null ? caster.filter.sharedMesh : (r as SkinnedMeshRenderer)?.sharedMesh;
                bool poseChanged = live && r is SkinnedMeshRenderer skin && caster.RefreshPose(skin);
                if (!poseChanged && next.Equals(caster.previous) && (!live ||
                    (caster.matrix.Equals(r.localToWorldMatrix) && mesh == caster.mesh))) continue;
                if (caster.previous.HasValue && !next.Equals(caster.previous))
                    _schedule.Invalidate(caster.previous.Value, _shadowFrame, !caster.dynamic);
                if (live)
                {
                    caster.matrix = r.localToWorldMatrix;
                    caster.mesh = mesh;
                    _schedule.Invalidate(next.Value, _shadowFrame, !caster.dynamic);
                }
                caster.previous = next;
            }
            foreach (var key in _removed) _casters.Remove(key);
            _removed.Clear();
        }

        private static bool IsValidLight(AshfoxWorldNightLight fixture) =>
            fixture != null &&
            fixture.position != null && fixture.position.Length == 3 &&
            !float.IsNaN(fixture.position[0]) && !float.IsInfinity(fixture.position[0]) &&
            !float.IsNaN(fixture.position[1]) && !float.IsInfinity(fixture.position[1]) &&
            !float.IsNaN(fixture.position[2]) && !float.IsInfinity(fixture.position[2]) &&
            !double.IsNaN(fixture.radius) && !double.IsInfinity(fixture.radius) &&
            !double.IsNaN(fixture.intensity) && !double.IsInfinity(fixture.intensity) &&
            fixture.radius > AshfoxSdkTuning.ShadowNear && fixture.intensity > 0;

        private static string MountKey(AshfoxWorldNightLight fixture)
        {
            string id = fixture.id ?? "";
            int sep = id.LastIndexOf('/');
            string placement = sep >= 0 ? id.Substring(0, sep) : id;
            const double scale = 1024.0;
            var p = fixture.position;
            return $"{placement}:{Math.Round(p[0] * scale)},{Math.Round(p[1] * scale)},{Math.Round(p[2] * scale)}";
        }

        private void Rank(AshfoxWorldNightLight[] lights, Vector3 focus)
        {
            foreach (var fixture in lights)
            {
                if (!IsValidLight(fixture)) continue;
                if (!string.IsNullOrEmpty(fixture.id) && !_seenLightIds.Add(fixture.id)) continue;
                if (fixture.sourceKind == "building" && !_seenMountKeys.Add(MountKey(fixture))) continue;
                float distance = Vector3.Distance(AshfoxGltfSpace.ToUnity(fixture.position), focus);
                if (distance > _tier.csmMaxFar + fixture.radius) continue;
                _nearby.Add((distance / fixture.Weight, distance, _nearby.Count, fixture));
            }
        }

        // Ranking selects membership. A retained fixture owns the same six slices even
        // when its rank changes or a lower numbered slot becomes vacant.
        private readonly AshfoxWorldNightLight[] _owners = new AshfoxWorldNightLight[AshfoxSdkTuning.MaxCubes];
        private readonly List<AshfoxWorldNightLight> _selected = new List<AshfoxWorldNightLight>();

        private void SelectShadows(int count)
        {
            _selected.Clear();
            for (int i = 0; i < count && _selected.Count < _tier.shadowedPointLights; i++)
                if (_nearby[i].fixture.shadow) _selected.Add(_nearby[i].fixture);
            for (int i = 0; i < _owners.Length; i++)
            {
                if (i < _tier.shadowedPointLights && _selected.Contains(_owners[i])) continue;
                _owners[i] = null;
                _schedule.Deactivate(i);
            }
            foreach (var source in _selected)
            {
                int id = Array.IndexOf(_owners, source);
                if (id < 0) id = Array.IndexOf(_owners, null);
                _owners[id] = source;
                var p = source.position;
                _schedule.Activate(id, new Vector3(p[0], p[1], p[2]), source.radius, _shadowFrame);
            }
        }

        private void Assign(int index, AshfoxWorldNightLight fixture)
        {
            if (index == _pool.Count)
            {
                var go = new GameObject("Ashfox point");
                go.transform.SetParent(Root.transform, false);
                _pool.Add(go.AddComponent<Light>());
            }
            var light = _pool[index];
            light.enabled = true;
            light.type = LightType.Point;
            light.shadows = LightShadows.None;
            light.transform.position = AshfoxGltfSpace.ToUnity(fixture.position);
            light.range = fixture.radius;
            light.color = ParseHexColor(fixture.color, Color.white);
            light.intensity = fixture.intensity * Atmo.outdoorLightGain;
        }

        private bool Reserved(int index) => index < _owners.Length && _owners[index] != null;

        private void AssignPoints(Vector3 focus)
        {
            _nearby.Clear();
            _seenLightIds.Clear();
            _seenMountKeys.Clear();
            Rank(GetActiveNightLights(), focus);
            Rank(GetActiveSubterraneanLights(), focus);
            _nearby.Sort((x, y) =>
            {
                int cmp = x.score.CompareTo(y.score);
                if (cmp != 0) return cmp;
                cmp = x.distance.CompareTo(y.distance);
                if (cmp != 0) return cmp;
                cmp = string.CompareOrdinal(x.fixture.id ?? "", y.fixture.id ?? "");
                return cmp != 0 ? cmp : x.order.CompareTo(y.order);
            });
            int count = Math.Min(_nearby.Count, _tier.maxPointLights);
            SelectShadows(count);
            for (int id = 0; id < _owners.Length; id++)
                if (Reserved(id)) Assign(id, _owners[id]);

            int next = 0;
            for (int i = 0; i < count; i++)
            {
                var source = _nearby[i].fixture;
                if (_selected.Contains(source)) continue;
                while (Reserved(next)) next++;
                Assign(next++, source);
            }
            for (int i = next; i < _pool.Count; i++)
                if (!Reserved(i)) _pool[i].enabled = false;
        }
