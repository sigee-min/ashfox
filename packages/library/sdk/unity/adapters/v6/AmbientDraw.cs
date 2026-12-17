        private readonly Material[] _ambientMaterials = new Material[2];
        private MaterialPropertyBlock _ambientProps;
        private Texture2D _spriteAtlas;

        private Material ParticleMaterial(int blend)
        {
            if (_ambientMaterials[blend] != null) return _ambientMaterials[blend];
            var material = new Material(Shader.Find("Ashfox/Particles")) { enableInstancing = true };
            material.SetInt("_DstBlend", (int)(blend == 1 ? UnityEngine.Rendering.BlendMode.One :
                UnityEngine.Rendering.BlendMode.OneMinusSrcAlpha));
            if (_spriteAtlas == null) {
                _spriteAtlas = new Texture2D(@SIZE@, @HEIGHT@, TextureFormat.RGBA32, false, true);
                _spriteAtlas.LoadRawTextureData(Convert.FromBase64String("@ATLAS@"));
                _spriteAtlas.Apply(false, true);
            }
            material.SetTexture("_EffectMap", _spriteAtlas);
            TrackReceiver(material);
            return _ambientMaterials[blend] = material;
        }

        private void DrawAmbient(Camera camera, AmbientView view)
        {
            var tuning = AshfoxSdkTuning.WORLD_AMBIENT_TUNING;
            if (_tier.ambientSoft) camera.depthTextureMode |= DepthTextureMode.Depth;
            var props = _ambientProps ??= new MaterialPropertyBlock();
            props.Clear();
            props.SetBuffer("_Sources", _sourceBuffer);
            props.SetBuffer("_Slots", view.instances);
            props.SetMatrix("_Root", Root.transform.localToWorldMatrix);
            props.SetVector("_Eye", view.eye);
            props.SetVector("_Motion", new Vector4(_ambientTime, -_windSpeed * tuning.windCouplingScale,
                tuning.curlFrequency, _tier.ambientDistanceM));
            props.SetVector("_Fade", new Vector4(tuning.softFadeStartM, tuning.softFadeEndM,
                tuning.distanceFadeStartM, tuning.distanceFadeEndM));
            props.SetVector("_Flags", new Vector4(_tier.ambientSoft ? 1 : 0, _tier.ambientLit ? 1 : 0, 0, 0));
            if (view.stats.weather > 0)
            {
                props.SetTexture("_OcclusionMap", view.grid.texture);
                props.SetVector("_Grid", view.grid.mapping);
            }
            int offset = 0;
            foreach (var pair in view.buckets)
            {
                int count = pair.Value.count;
                if (count == 0) continue;
                int shape = pair.Key / 2;
                props.SetInt("_Shape", shape);
                props.SetInt("_Offset", offset);
                var draw = new RenderParams(ParticleMaterial(pair.Key % 2)) {
                    camera = camera, matProps = props, receiveShadows = true,
                    worldBounds = new Bounds(camera.transform.position, Vector3.one * (2 * _tier.ambientDistanceM))
                };
                DrawParticles(draw, count);
                offset += count;
            }
        }

        internal static void DrawParticles(RenderParams draw, int count) =>
            Graphics.RenderPrimitives(draw, MeshTopology.Triangles, 6, count);

        private void ReleaseAmbientMaterials()
        {
            if (_spriteAtlas != null) UnityEngine.Object.Destroy(_spriteAtlas);
            foreach (var material in _ambientMaterials)
                if (material != null) UnityEngine.Object.Destroy(material);
        }
