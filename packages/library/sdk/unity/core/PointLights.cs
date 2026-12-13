        private sealed class Caster
        {
            public Renderer renderer;
            public Bounds? previous;
            public Matrix4x4 matrix;
            public Mesh mesh;
            public MeshFilter filter;
            public bool dynamic;
            public int slots;
        }
        private sealed class PointSlot
        {
            public Light light;
            public AshfoxWorldNightLight source;
        }

        private readonly Dictionary<Renderer, Caster> _casters = new Dictionary<Renderer, Caster>();
        private readonly List<Renderer> _removed = new List<Renderer>();
        private readonly List<PointSlot> _pool = new List<PointSlot>();
        private readonly List<(double score, int order, AshfoxWorldNightLight fixture)> _nearby =
            new List<(double, int, AshfoxWorldNightLight)>();
        private readonly PointSchedule _schedule = new PointSchedule();
        private int _shadowFrame;

        internal void TrackCaster(Renderer renderer, bool moving)
        {
            if (renderer == null || _casters.ContainsKey(renderer)) return;
            _casters.Add(renderer, new Caster {
                renderer = renderer, filter = renderer.GetComponent<MeshFilter>(),
                dynamic = moving, slots = renderer.sharedMaterials.Length
            });
        }

        private static Bounds GltfBounds(Bounds bounds)
        {
            var p = bounds.center;
            return new Bounds(new Vector3(AshfoxGltfSpace.ToGltfX(p.x), p.y, p.z), bounds.size);
        }

        private void RefreshCasters()
        {
            foreach (var pair in _casters)
            {
                var caster = pair.Value;
                var r = pair.Key;
                if (r == null) _removed.Add(r);
                bool live = r != null && r.enabled && r.gameObject.activeInHierarchy &&
                    r.shadowCastingMode != UnityEngine.Rendering.ShadowCastingMode.Off;
                Bounds? next = live ? GltfBounds(r.bounds) : (Bounds?)null;
                var mesh = caster.filter != null ? caster.filter.sharedMesh : (r as SkinnedMeshRenderer)?.sharedMesh;
                if (next.Equals(caster.previous) && (!live ||
                    (caster.matrix.Equals(r.localToWorldMatrix) && mesh == caster.mesh))) continue;
                if (caster.previous.HasValue) _schedule.Invalidate(caster.previous.Value, _shadowFrame, !caster.dynamic);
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

        private void Rank(AshfoxWorldNightLight[] lights, Vector3 focus)
        {
            foreach (var fixture in lights)
            {
                if (fixture.position.Length != 3 || fixture.radius <= AshfoxSdkTuning.ShadowNear || fixture.intensity <= 0) continue;
                float distance = Vector3.Distance(AshfoxGltfSpace.ToUnity(fixture.position), focus);
                if (distance > _tier.csmMaxFar + fixture.radius) continue;
                _nearby.Add((distance / fixture.Weight, _nearby.Count, fixture));
            }
        }

        private void Assign(int index, AshfoxWorldNightLight fixture, bool shadow)
        {
            if (index == _pool.Count)
            {
                var go = new GameObject("Ashfox point");
                go.transform.SetParent(Root.transform, false);
                _pool.Add(new PointSlot { light = go.AddComponent<Light>() });
            }
            var slot = _pool[index];
            var light = slot.light;
            light.enabled = true;
            light.type = LightType.Point;
            light.shadows = LightShadows.None;
            light.transform.position = AshfoxGltfSpace.ToUnity(fixture.position);
            light.range = fixture.radius;
            light.color = ParseHexColor(fixture.color, Color.white);
            light.intensity = fixture.intensity * Atmo.outdoorLightGain;
            if (slot.source != fixture) _schedule.Deactivate(index);
            slot.source = fixture;
            if (!shadow) return;
            var p = fixture.position;
            _schedule.Activate(index, new Vector3(p[0], p[1], p[2]), fixture.radius, _shadowFrame);
        }

        private int AssignPoints(Vector3 focus)
        {
            _nearby.Clear();
            Rank(GetActiveNightLights(), focus);
            Rank(GetActiveSubterraneanLights(), focus);
            _nearby.Sort((x,y) => x.score == y.score ? x.order.CompareTo(y.order) : x.score.CompareTo(y.score));
            int count = Math.Min(_nearby.Count, _tier.maxPointLights);
            int shadows = 0;
            for (int i = 0; i < count && shadows < _tier.shadowedPointLights; i++)
                if (_nearby[i].fixture.shadow) Assign(shadows++, _nearby[i].fixture, true);
            int next = shadows, skip = shadows;
            for (int i = 0; i < count; i++)
            {
                var source = _nearby[i].fixture;
                if (source.shadow && skip-- > 0) continue;
                Assign(next++, source, false);
            }
            for (int i = shadows; i < _pool.Count; i++)
            {
                _schedule.Deactivate(i);
                if (i >= count) _pool[i].light.enabled = false;
            }
            return shadows;
        }
