        private RenderTexture _faces;
        private Material _depth;
        private Vector4[] _sources;
        private void ReleaseFaces()
        {
            if (_faces != null) { _faces.Release(); UnityEngine.Object.Destroy(_faces); }
            if (_depth != null) UnityEngine.Object.Destroy(_depth);
            _faces = null;
            _depth = null;
            for (int i = 0; i < _pool.Count; i++) _schedule.Deactivate(i);
            Shader.SetGlobalFloat("_AshfoxCubeCount", 0);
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
            _sources = new Vector4[AshfoxSdkTuning.MaxCubes];
        }

        private void Submit(PointSchedule.Job job)
        {
            var fixture = _pool[job.light].source;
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
                    for (int i = 0; i < caster.slots; i++) commands.DrawRenderer(caster.renderer, _depth, i, 0);
                }
                Graphics.ExecuteCommandBuffer(commands);
            }
            _schedule.Complete(job, _shadowFrame);
        }

        internal void UpdatePoints(Vector3 focus)
        {
            if (_disposed) return;
            if (UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline?.GetType().Name != "UniversalRenderPipelineAsset")
            {
                if (_faces != null) ReleaseFaces();
                foreach (var slot in _pool) slot.light.enabled = false;
                return;
            }
            if (_faces != null && _faces.volumeDepth != _tier.shadowedPointLights * AshfoxSdkTuning.Faces) ReleaseFaces();
            int count = AssignPoints(focus);
            Shader.SetGlobalFloat("_AshfoxCubeCount", count);
            if (count == 0) return;
            if (_faces == null) AllocateFaces();
            RefreshCasters();
            foreach (var job in _schedule.Plan(_shadowFrame, _tier.pointShadowFacesPerFrame)) Submit(job);
            for (int i = 0; i < count; i++)
            {
                var light = _pool[i].light;
                var p = light.transform.position;
                light.intensity *= _schedule.Fade(i, _shadowFrame);
                _sources[i] = new Vector4(p.x, p.y, p.z, light.range);
            }
            Shader.SetGlobalVectorArray("_AshfoxPoint", _sources);
            Shader.SetGlobalTexture("_AshfoxFaces", _faces);
            _shadowFrame++;
        }
