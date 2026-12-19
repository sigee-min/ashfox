        private AmbientTree _points, _volumes;
        private ParticleSource[] _particleSources;
        private GraphicsBuffer _sourceBuffer;
        private readonly Dictionary<Camera, AmbientView> _views = new Dictionary<Camera, AmbientView>();
        private readonly List<Camera> _expired = new List<Camera>();
        private readonly Dictionary<(string, bool), (int source, int bucket)> _precipitation =
            new Dictionary<(string, bool), (int, int)>();
        private float _dryIntensity, _windSpeed = 1f, _drops, _dropTarget, _ambientTime, _wetRippleRate, _wetPuddleTarget;
        private bool _hasWetPuddleTarget;
        private string _rainProfile, _dryProfile;
        private static readonly Dictionary<string, WeatherResponse> Responses =
            new Dictionary<string, WeatherResponse> {
                // @ashfox:weather
            };

        private static WeatherResponse Response(AshfoxWorldWeatherPreset w) =>
            w.response ?? (Responses.TryGetValue(w.preset, out var response) ? response : null);
        private int _weatherRevision;

        public readonly struct AmbientStats
        {
            public readonly int particles, draws, weather, splashes;
            internal AmbientStats(int particles, int draws, int weather, int splashes)
            {
                this.particles = particles;
                this.draws = draws;
                this.weather = weather;
                this.splashes = splashes;
            }
        }

        public AmbientStats GetAmbientStats(Camera camera) =>
            _views.TryGetValue(camera, out var view) ? view.stats : default;

        private void SelectPrecipitation(AshfoxWorldWeatherPreset w)
        {
            var response = Response(w);
            _windSpeed = w.windSpeed;
            _wetTargetRain = Mathf.Clamp01(response?.wetness ?? 0f);
            if (w.precipKind == "rain") _rainProfile = w.preset;
            if ((w.precipKind == "snow" || w.precipKind == "ash")) _dryProfile = w.preset;
            _dropTarget = response != null && response.hasRain
                ? Mathf.Clamp01(response.rain)
                : (w.precipKind == "rain" ? Mathf.Clamp01(w.precipIntensity) : 0f);
            _hasWetPuddleTarget = w.response != null && w.response.hasPuddleLevel && float.IsFinite(w.response.puddleLevel);
            _wetPuddleTarget = _hasWetPuddleTarget ? Mathf.Clamp01(w.response.puddleLevel) : 0f;
            _wetRippleRate = response != null && response.hasRippleRate
                ? Mathf.Max(0f, response.rippleRate)
                : (_dropTarget > 0f && Responses.TryGetValue("rain", out var rp) ? rp.rippleRate : 0f);
            _dryIntensity = (w.precipKind == "snow" || w.precipKind == "ash") ? Mathf.Clamp01(w.precipIntensity) : 0f;
        }

        private void BuildAmbient(AshfoxWorldLife life)
        {
            var weather = Manifest.worldState?.weatherPresets;
            if (weather != null && weather.Length > 0) SelectPrecipitation(weather[0]);
            if (life?.ambientPresets == null) return;
            var sources = new List<ParticleSource>();
            var points = new List<AmbientRow>();
            var volumes = new List<AmbientRow>();
            foreach (var item in life.ambientEmitters)
            {
                var rule = life.ambientPresets.Resolve(item.preset);
                var row = new AmbientRow(rule, item, sources.Count);
                sources.Add(new ParticleSource(rule, row.bounds, item.seed, 0));
                (item.shape == "point" ? points : volumes).Add(row);
            }
            if (points.Count > 0) _points = new AmbientTree(points, 0, points.Count);
            if (volumes.Count > 0) _volumes = new AmbientTree(volumes, 0, volumes.Count);
            void Weather(string kind, string id, int mode)
            {
                var rule = life.ambientPresets.Resolve(id);
                if (rule.preset == null || rule.preset.lifetime <= 0) return;
                _precipitation.Add((kind, mode == 3), (sources.Count, AmbientRow.Bucket(rule.preset)));
                sources.Add(new ParticleSource(rule, default, kind, mode));
            }
            if (weather != null)
                foreach (var w in weather)
                {
                    if (string.IsNullOrEmpty(w.precipPreset) || w.precipIntensity <= 0) continue;
                    Weather(w.preset, w.precipPreset, w.precipKind == "rain" ? 1 : 2);
                    var impact = Response(w)?.impact;
                    if (!string.IsNullOrEmpty(impact)) Weather(w.preset, impact, 3);
                }
            _particleSources = sources.ToArray();
        }

        private sealed class ParticleBucket
        {
            internal readonly List<Vector2Int> slots = new List<Vector2Int>();
            internal int count;

            internal void Append(int index, int take)
            {
                for (int i = 0; i < take; i++)
                {
                    var slot = new Vector2Int(index, i);
                    if (count == slots.Count) slots.Add(slot);
                    else slots[count] = slot;
                    count++;
                }
            }
        }

        private sealed class AmbientView : IDisposable
        {
            internal readonly Dictionary<int, ParticleBucket> buckets =
                new Dictionary<int, ParticleBucket>();
            internal readonly WeatherGrid grid = new WeatherGrid();
            internal GraphicsBuffer instances;
            internal AmbientStats stats;
            internal int frame, total, calls, stage;
            internal Vector3 eye;
            private Vector2Int[] _packed;

            internal void Begin(Vector3 camera, int mask)
            {
                eye = camera;
                stage = mask;
                frame = Time.frameCount;
                total = calls = 0;
                foreach (var bucket in buckets.Values) bucket.count = 0;
            }

            internal int Add(AshfoxSdkTuning.Tier tier, int key, int index, int wanted)
            {
                int take = Math.Min(wanted, tier.ambientParticlesMax - total);
                if (take <= 0) return 0;
                if (!buckets.TryGetValue(key, out var bucket))
                    buckets.Add(key, bucket = new ParticleBucket());
                if (bucket.count == 0)
                {
                    if (calls >= tier.ambientDrawCallsMax) return 0;
                    calls++;
                }
                total += take;
                bucket.Append(index, take);
                return take;
            }

            internal void Upload()
            {
                bool resize = instances == null || instances.count < total;
                if (resize)
                {
                    instances?.Dispose();
                    _packed = new Vector2Int[Mathf.NextPowerOfTwo(total)];
                    instances = new GraphicsBuffer(GraphicsBuffer.Target.Structured, _packed.Length, sizeof(int) * 2);
                }
                int offset = 0, first = total, last = -1;
                foreach (var bucket in buckets.Values)
                {
                    for (int i = 0; i < bucket.count; i++, offset++)
                    {
                        if (!resize && _packed[offset] == bucket.slots[i]) continue;
                        _packed[offset] = bucket.slots[i];
                        first = Math.Min(first, offset);
                        last = offset;
                    }
                }
                if (last >= first) instances.SetData(_packed, first, first, last - first + 1);
            }

            public void Dispose()
            {
                instances?.Dispose();
                grid.Dispose();
            }
        }

        private void Collect(AmbientTree node, AmbientView view)
        {
            if (node == null || view.total >= _tier.ambientParticlesMax) return;
            float range = _tier.ambientDistanceM;
            if (node.bounds.SqrDistance(view.eye) >= range * range) return;
            var row = node.row;
            if (row == null)
            {
                Collect(node.left, view);
                Collect(node.right, view);
                return;
            }
            if ((row.stageMask & view.stage) == 0) return;
            if (row.weather.Length > 0 && row.weather != ActiveWeather) return;
            view.Add(_tier, row.bucket, row.index, row.count);
        }

        private int ReserveWeather(AmbientView view)
        {
            bool rain = _dryIntensity <= 0;
            string profile = rain ? _rainProfile : _dryProfile;
            float intensity = rain ? _drops : _dryIntensity;
            var tuning = AshfoxSdkTuning.WORLD_AMBIENT_TUNING;
            if (intensity <= tuning.intensityEpsilon || profile == null || !_precipitation.TryGetValue((profile, false), out var drops))
                return 0;
            int count = Mathf.Clamp(Mathf.FloorToInt(_tier.weatherParticlesMax * intensity + 0.5f),
                1, _tier.weatherParticlesMax);
            bool available = _precipitation.TryGetValue((profile, true), out var splash);
            int splashes = _tier.weatherSplashes && available ? Math.Min(tuning.splashMaxCount, Mathf.FloorToInt(count * tuning.splashShare)) : 0;
            view.Add(_tier, drops.bucket, drops.source, count - splashes);
            return view.Add(_tier, splash.bucket, splash.source, splashes);
        }

        private void RenderAmbient(Camera camera)
        {
            UpdateUnderwaterOptics(camera);
            if (!_views.TryGetValue(camera, out var view)) _views.Add(camera, view = new AmbientView());
            view.Begin(Root.transform.InverseTransformPoint(camera.transform.position),
                AshfoxWorldWire.StageMask(ActiveTimeStage));
            if (_particleSources == null || _particleSources.Length == 0) return;
            int splashes = ReserveWeather(view);
            int weather = view.total;
            if (weather > 0) view.grid.Sync(this, view.eye);
            else view.grid.Dispose();
            Collect(_points, view);
            Collect(_volumes, view);
            view.stats = new AmbientStats(view.total, view.calls, weather, splashes);
            if (view.total == 0) return;
            if (_sourceBuffer == null)
            {
                _sourceBuffer = new GraphicsBuffer(GraphicsBuffer.Target.Structured, _particleSources.Length,
                    System.Runtime.InteropServices.Marshal.SizeOf<ParticleSource>());
                _sourceBuffer.SetData(_particleSources);
            }
            view.Upload();
            DrawAmbient(camera, view);
        }

        internal void ReleaseExpiredViews()
        {
            _expired.Clear();
            foreach (var pair in _views)
                if (pair.Key == null || pair.Value.frame < Time.frameCount - 1) _expired.Add(pair.Key);
            foreach (var camera in _expired)
            {
                _views[camera].Dispose();
                _views.Remove(camera);
            }
        }

        private void DisposeAmbient()
        {
            foreach (var pair in _views) pair.Value.Dispose();
            _views.Clear();
            _sourceBuffer?.Dispose();
            ReleaseAmbientMaterials();
        }
