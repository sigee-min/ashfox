        private RenderTexture _faces;
        private Material _depth;
        private readonly Vector4[] _sources = new Vector4[AshfoxSdkTuning.MaxCubes];
        private readonly HashSet<Material> _receivers = new HashSet<Material>();
        private readonly List<Material> _drawSlots = new List<Material>();
        private int _cubeCount;

        internal void TrackReceiver(Material material)
        {
            if (material == null || !ReceivesPoints(material) || !_receivers.Add(material)) return;
            BindPoints(material);
        }

        internal void ForgetReceiver(Material material) => _receivers.Remove(material);

        private static bool ReceivesPoints(Material material) =>
            material.shader.name == "Ashfox/WorldLeafBlock" || material.shader.name == "Ashfox/WorldTerrainArray" ||
            material.shader.name == "Ashfox/Particles";

        private void BindPoints(Material material)
        {
            material.SetFloat("_AshfoxCubeCount", _cubeCount);
            material.SetTexture("_AshfoxFaces", _faces);
            if (_cubeCount > 0) material.SetVectorArray("_AshfoxPoint", _sources);
        }

        private void PublishPoints()
        {
            _receivers.RemoveWhere(material => material == null);
            foreach (var material in _receivers) BindPoints(material);
        }

        private void ReleaseFaces()
        {
            if (_faces != null) { _faces.Release(); UnityEngine.Object.Destroy(_faces); }
            if (_depth != null) UnityEngine.Object.Destroy(_depth);
            _faces = null;
            _depth = null;
            for (int i = 0; i < _pool.Count; i++) _schedule.Deactivate(i);
            _cubeCount = 0;
            Array.Clear(_sources, 0, _sources.Length);
            PublishPoints();
            if (_disposed)
            {
                _receivers.Clear();
                _casters.Clear();
            }
        }

        private void AllocateFaces()
        {
            int size = AshfoxSdkTuning.FaceSize;
            _faces = new RenderTexture(size, size, 0, RenderTextureFormat.RFloat) {
                dimension = UnityEngine.Rendering.TextureDimension.Tex2DArray,
                volumeDepth = _tier.shadowedPointLights * AshfoxSdkTuning.Faces,
                filterMode = FilterMode.Point, wrapMode = TextureWrapMode.Clamp
            };
            _faces.Create();
            _depth = new Material(Shader.Find("Hidden/Ashfox/PointDepth"));
        }

        private void DrawCaster(UnityEngine.Rendering.CommandBuffer commands, Renderer renderer)
        {
            renderer.GetSharedMaterials(_drawSlots);
            for (int i = 0; i < _drawSlots.Count; i++)
            {
                var source = _drawSlots[i];
                if (source == null) continue;
                int pass = source.FindPass("AshfoxPointDepth");
                if (pass >= 0) commands.DrawRenderer(renderer, source, i, pass);
                else commands.DrawRenderer(renderer, _depth, i, 0);
            }
            _drawSlots.Clear();
        }

        private void Submit(PointSchedule.Job job)
        {
            var fixture = _owners[job.light];
            var p = fixture.position;
            var center = new Vector3(p[0], p[1], p[2]);
            using (var commands = new UnityEngine.Rendering.CommandBuffer())
            {
                commands.SetRenderTarget(_faces, 0, CubemapFace.Unknown, job.light * AshfoxSdkTuning.Faces + job.face);
                commands.ClearRenderTarget(false, true, Color.white);
                commands.SetGlobalVector("_AshfoxOrigin", new Vector4(p[0], p[1], p[2], fixture.radius));
                commands.SetGlobalFloat("_AshfoxFace", job.face);
                commands.SetGlobalFloat("_AshfoxNear", AshfoxSdkTuning.ShadowNear);
                foreach (var caster in _casters.Values)
                {
                    if (!caster.previous.HasValue) continue;
                    var box = caster.previous.Value;
                    if ((PointSchedule.Mask(center, fixture.radius, box.min, box.max) & (1 << job.face)) == 0) continue;
                    DrawCaster(commands, caster.renderer);
                }
                Graphics.ExecuteCommandBuffer(commands);
            }
            _schedule.Complete(job, _shadowFrame);
        }

        internal void UpdatePoints(Vector3? focus)
        {
            if (_disposed) return;
            bool urp = UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline?.GetType().Name == "UniversalRenderPipelineAsset";
            if (!urp || !focus.HasValue) RefreshCasters(false);
            if (!urp)
            {
                if (_faces != null) ReleaseFaces();
                foreach (var light in _pool) light.enabled = false;
                return;
            }
            if (!focus.HasValue) return;
            if (_faces != null && _faces.volumeDepth != _tier.shadowedPointLights * AshfoxSdkTuning.Faces) ReleaseFaces();
            AssignPoints(focus.Value);
            RefreshCasters(_selected.Count > 0);
            if (_selected.Count == 0)
            {
                if (_faces != null) ReleaseFaces();
                return;
            }
            if (_faces == null) AllocateFaces();
            foreach (var job in _schedule.Plan(_shadowFrame, _tier.pointShadowFacesPerFrame)) Submit(job);
            SyncSources();
            _shadowFrame++;
        }

        private void SyncSources()
        {
            // Drawing new slices changes the texture contents, not its binding.
            bool changed = false;
            _cubeCount = 0;
            for (int id = 0; id < _owners.Length; id++)
            {
                var fixture = _owners[id];
                var source = Vector4.zero;
                if (fixture != null)
                {
                    var light = _pool[id];
                    light.intensity *= _schedule.Fade(id, _shadowFrame);
                    var p = light.transform.position;
                    source = new Vector4(p.x, p.y, p.z, light.range);
                    _cubeCount = id + 1;
                }
                if (_sources[id].Equals(source)) continue;
                _sources[id] = source;
                changed = true;
            }
            if (changed) PublishPoints();
        }
