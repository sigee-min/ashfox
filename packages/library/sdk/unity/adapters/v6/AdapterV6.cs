// Layer 3 Unity 6 URP adapter bridge: URP Volume reflection, RenderSettings, Shader.Find, Shader.SetGlobal*, MaterialPropertyBlock/DrawMeshInstanced, and Texture2DArray.
// @ashfox:adapter-draw-start
    internal sealed class AshfoxCrowdDrawAdapter
    {
        private readonly MaterialPropertyBlock _mpb = new MaterialPropertyBlock();

        public void DrawCrowdBatch(Mesh mesh, int subMesh, Material material, Texture2D batTexture, float time, Vector4 normScale, Matrix4x4[] matrices, Vector4[] clips, Vector4[] states, int count, AshfoxWetnessState wetness)
        {
            _mpb.Clear();
            _mpb.SetTexture("_AshfoxBatTex", batTexture);
            _mpb.SetFloat("_AshfoxBatTime", time);
            _mpb.SetVector("_AshfoxBatNormScale", normScale);
            _mpb.SetVectorArray("_AshfoxBatClip", clips);
            _mpb.SetVectorArray("_AshfoxBatState", states);
            _mpb.SetFloat("uAshfoxSurfaceWetness", wetness.surfaceWetness);
            _mpb.SetFloat("uAshfoxRainIntensity", wetness.rainIntensity);
            Graphics.DrawMeshInstanced(mesh, subMesh, material, matrices, count, _mpb);
        }

        public static void DrawInstancedBatch(Mesh mesh, int subMesh, Material material, Matrix4x4[] matrices, int count) =>
            Graphics.DrawMeshInstanced(mesh, subMesh, material, matrices, count);

        public static float ResolveMetallicFactor(Material source, string propertyName)
        {
            float value = source.GetFloat(propertyName);
            if (QualitySettings.activeColorSpace != ColorSpace.Linear || source.shader == null) return value;
            int idx = source.shader.FindPropertyIndex(propertyName);
            if (idx >= 0 && (source.shader.GetPropertyFlags(idx) & UnityEngine.Rendering.ShaderPropertyFlags.Gamma) != 0)
                return Mathf.GammaToLinearSpace(value);
            return value;
        }
    }
    // Static scatter uses the existing GPU-instancing path, keeping the renderer SRP-batcher contract.
    internal sealed class AshfoxScatterDrawBatch
    {
        private readonly Mesh mesh;
        private readonly Material material;
        private readonly int subMesh, layer;
        private readonly int tier = -1;
        private readonly Transform owner;
        private readonly LODGroup lod;
        private readonly float[] transitions;
        private readonly UnityEngine.Rendering.ShadowCastingMode shadows;
        private readonly bool receiveShadows;
        private readonly List<(Transform transform, Matrix4x4 matrix, float exposure)> instances = new List<(Transform, Matrix4x4, float)>();
        private readonly Matrix4x4[] matrixBuffer = new Matrix4x4[AshfoxInstancedBatch.MaxBatch];
        private readonly float[] exposureBuffer = new float[AshfoxInstancedBatch.MaxBatch];
        private readonly MaterialPropertyBlock block = new MaterialPropertyBlock();

        internal AshfoxScatterDrawBatch(Transform owner, MeshRenderer source, Mesh mesh, Material material, int subMesh)
        {
            this.owner=owner; this.mesh=mesh; this.material=material; this.subMesh=subMesh;
            material.enableInstancing=true;
            shadows=source.shadowCastingMode; receiveShadows=source.receiveShadows; layer=source.gameObject.layer;
            lod=source.GetComponentInParent<LODGroup>(true);
            if (lod != null)
            {
                var lods=lod.GetLODs();
                transitions=new float[lods.Length];
                for(int i=0;i<lods.Length;i++)
                {
                    transitions[i]=lods[i].screenRelativeTransitionHeight;
                    foreach(var renderer in lods[i].renderers) if(renderer==source) tier=i;
                }
            }
        }

        internal void Add(Transform transform, float exposure) => instances.Add((transform, transform.localToWorldMatrix, exposure));
        private bool Visible(Camera camera)
        {
            if (owner == null || !owner.gameObject.activeInHierarchy) return false;
            if (lod==null || !lod.enabled || tier<0) return true;
            var scale=lod.transform.lossyScale;
            float size=lod.size*Mathf.Max(Mathf.Abs(scale.x),Mathf.Abs(scale.y),Mathf.Abs(scale.z));
            var center=lod.transform.TransformPoint(lod.localReferencePoint);
            float distance=Vector3.Distance(camera.transform.position,center);
            float denominator=camera.orthographic ? 2f*camera.orthographicSize : 2f*distance*Mathf.Tan(camera.fieldOfView*Mathf.Deg2Rad*0.5f);
            float relative=size/Mathf.Max(1e-4f,denominator)*QualitySettings.lodBias;
            return AshfoxWetBinding.LodTier(transitions, relative, QualitySettings.maximumLODLevel)==tier;
        }

        internal void Render(Camera camera, AshfoxWetnessState wetness, float rippleTime, Color horizon, Color zenith)
        {
            if (mesh == null || material == null || (camera.cullingMask & (1 << layer)) == 0 || !Visible(camera)) return;
            int count = 0;
            foreach (var (transform, matrix, exposure) in instances)
            {
                if (transform == null || !transform.gameObject.activeInHierarchy) continue;
                matrixBuffer[count] = matrix;
                exposureBuffer[count++] = exposure;
                if (count != matrixBuffer.Length) continue;
                Submit(camera, count, wetness, rippleTime, horizon, zenith);
                count = 0;
            }
            if (count > 0) Submit(camera, count, wetness, rippleTime, horizon, zenith);
        }

        private void Submit(Camera camera, int count, AshfoxWetnessState wetness, float rippleTime, Color horizon, Color zenith)
        {
            block.Clear();
            block.SetFloatArray("_AshfoxScatterSkyExposure", exposureBuffer);
            block.SetFloat("uAshfoxSurfaceWetness", wetness.surfaceWetness);
            block.SetFloat("uAshfoxRainIntensity", wetness.rainIntensity);
            block.SetFloat("uAshfoxPuddleCoverage", wetness.puddleCoverage);
            block.SetFloat("uAshfoxRippleTime", rippleTime);
            block.SetVector("_AshfoxPuddleHorizonColor", horizon);
            block.SetVector("_AshfoxPuddleZenithColor", zenith);
            Graphics.DrawMeshInstanced(mesh, subMesh, material, matrixBuffer, count, block, shadows, receiveShadows, layer, camera);
        }
    }
// @ashfox:adapter-draw-end

// @ashfox:adapter-world-start
        private static void PushGlobalFloat(string prop, float val) => Shader.SetGlobalFloat(prop, val);
        private static void PushSubterraneanGlobals(int oc, Vector4[] openings, int zc, Vector4[] zonesXZ, Vector4[] zonesY)
        {
            Shader.SetGlobalFloat("_AshfoxSubOpeningCount", oc);
            Shader.SetGlobalVectorArray("_AshfoxSubOpenings", openings);
            Shader.SetGlobalFloat("_AshfoxSubZoneCount", zc);
            Shader.SetGlobalVectorArray("_AshfoxSubZonesXZ", zonesXZ);
            Shader.SetGlobalVectorArray("_AshfoxSubZonesY", zonesY);
        }
        private void PushWaterTime(float waterTime, Vector2 off)
        {
            Shader.SetGlobalFloat("_AshfoxWaterTime", waterTime);
            if (_waterMaterial != null) { _waterMaterial.mainTextureOffset = off; if (_waterMaterial.HasProperty("_BumpMap")) _waterMaterial.SetTextureOffset("_BumpMap", off); return; }
            for (int i = _waterMaterials.Count - 1; i >= 0; i--)
            {
                var m = _waterMaterials[i];
                if (m == null) { _waterMaterials.RemoveAt(i); continue; }
                m.mainTextureOffset = off;
                if (m.HasProperty("_BumpMap")) m.SetTextureOffset("_BumpMap", off);
            }
        }
        private void PushFloraTime(float floraTime)
        {
            Shader.SetGlobalFloat("_AshfoxFloraTime", floraTime);
            for (int i = _floraMaterials.Count - 1; i >= 0; i--)
            {
                var m = _floraMaterials[i];
                if (m == null) { _floraMaterials.RemoveAt(i); continue; }
                if (m.HasProperty("_FloraTime")) m.SetFloat("_FloraTime", floraTime);
            }
        }
        private void PushFloraWind()
        {
            float maxAmp = AshfoxSdkTuning.WEATHER_TUNING.floraMaxAmp;
            for (int i = _floraMaterials.Count - 1; i >= 0; i--)
            {
                var m = _floraMaterials[i];
                if (m == null) { _floraMaterials.RemoveAt(i); continue; }
                if (m.HasProperty("_FloraAmp") && _floraBaseAmp.TryGetValue(m, out float baseAmp))
                    m.SetFloat("_FloraAmp", Mathf.Clamp(baseAmp * _windSpeed, 0f, maxAmp));
            }
        }
        private void PushSkyTime(float skyTime)
        {
            Shader.SetGlobalFloat("_AshfoxSkyTime", skyTime);
            if (_skyboxMat != null) _skyboxMat.SetFloat("_SkyTime", skyTime);
        }
        private void ApplyScatterReflection(Material material)
        {
            material.SetVector("_AshfoxPuddleHorizonColor", _waterHorizonColor);
            material.SetVector("_AshfoxPuddleZenithColor", _waterSkyColor);
        }

        private void PushWetnessGlobals()
        {
            Shader.SetGlobalFloat("uAshfoxRainIntensity", _wetRainIntensity);
            Shader.SetGlobalFloat("uAshfoxSurfaceWetness", _wetSurface);
            Shader.SetGlobalFloat("uAshfoxPuddleCoverage", _wetPuddle);
            Shader.SetGlobalFloat("uAshfoxRippleTime", _wetRippleTime);
            foreach (var material in _scatterMaterials) ApplyScatterReflection(material);
            Shader.SetGlobalTexture("_AshfoxShoreMap", _shoreTex != null ? (Texture)_shoreTex : Texture2D.blackTexture);
            Shader.SetGlobalVector("_AshfoxShoreBounds", _shoreBounds);
            Shader.SetGlobalVector("_AshfoxShoreRange", _shoreRange);
        }
        private void ApplyUnderwaterOptics(float uw)
        {
            Shader.SetGlobalFloat("_AshfoxUnderwater", uw);
            if (uw > 0.01f)
            {
                if (!_uwFogSaved) { _savedFogEnabled = RenderSettings.fog; _savedFogMode = RenderSettings.fogMode; _savedFogColor = RenderSettings.fogColor; _savedFogDensity = RenderSettings.fogDensity; _uwFogSaved = true; }
                var uwCol = AshfoxSdkTuning.UnderwaterTintColor;
                RenderSettings.fog = true; RenderSettings.fogMode = FogMode.ExponentialSquared;
                RenderSettings.fogColor = Color.Lerp(_savedFogColor, uwCol, uw);
                RenderSettings.fogDensity = Mathf.Lerp(_savedFogDensity, 0.055f, uw);
            }
            else if (_uwFogSaved)
            {
                RenderSettings.fog = _savedFogEnabled; RenderSettings.fogMode = _savedFogMode; RenderSettings.fogColor = _savedFogColor; RenderSettings.fogDensity = _savedFogDensity; _uwFogSaved = false;
            }
        }
        private void EnsureCloudLut()
        {
            if (_cloudLut == null) _cloudLut = AshfoxWorldBatch.BuildCloudLutTexture();
            Shader.SetGlobalTexture("_CloudLut", _cloudLut);
            if (_skyboxMat != null && _skyboxMat.HasProperty("_CloudLut")) _skyboxMat.SetTexture("_CloudLut", _cloudLut);
        }
        public void ConfigureWorldAtmosphere(Light sunLight = null, Material skyboxMat = null, Component postVolume = null)
        {
            _sunLight = sunLight;
            if (skyboxMat != null) _skyboxMat = skyboxMat;
            else if (_skyboxMat == null) { var sh = Shader.Find("Ashfox/WorldSky"); if (sh != null) _skyboxMat = new Material(sh); }
            if (_skyboxMat != null) RenderSettings.skybox = _skyboxMat;
            EnsureCloudLut();
            _volume = postVolume;
            ApplyAtmosphereStage();
        }
        // URP camera depth/opaque textures drive water refraction and the opaque RGB Beer-Lambert composite.
        private static float RenderPipelineFlag(string prop)
        {
            var rp = UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline;
            var pi = rp != null ? rp.GetType().GetProperty(prop) : null;
            return pi != null && pi.PropertyType == typeof(bool) && (bool)pi.GetValue(rp) ? 1f : 0f;
        }
        // Water is one opaque pass over the scene colour captured after opaques. Built-in captures it through
        // the shader's named GrabPass; URP needs each camera's opaque texture, requested here per camera.
        // Without it the shader composites over an opaque bed colour and this logs once.
        private float WaterSceneColorFlag()
        {
            if (UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline == null) return 1f;
            int configured = RequireUrpCameraColorTextures();
            if (configured > 0 || RenderPipelineFlag("supportsCameraOpaqueTexture") > 0.5f) return 1f;
            if (configured < 0 && !_waterSceneColorWarned)
            {
                _waterSceneColorWarned = true;
                Debug.LogWarning("Ashfox: water needs the URP camera opaque texture (requiresColorTexture or the pipeline Opaque Texture); compositing water over an opaque bed colour without refraction");
            }
            return 0f;
        }
        // Cameras whose URP additional data now requires the opaque texture; -1 when that API is unavailable.
        private static int RequireUrpCameraColorTextures()
        {
            var dataType = Type.GetType("UnityEngine.Rendering.Universal.UniversalAdditionalCameraData, Unity.RenderPipelines.Universal.Runtime");
            var prop = dataType?.GetProperty("requiresColorTexture");
            int count = Camera.allCamerasCount;
            if (prop == null || !prop.CanWrite || prop.PropertyType != typeof(bool)) return -1;
            if (count == 0) return 0;
            var cams = new Camera[count];
            count = Camera.GetAllCameras(cams);
            int configured = 0;
            for (int i = 0; i < count; i++)
            {
                var cam = cams[i];
                if (cam == null) continue;
                var data = cam.GetComponent(dataType);
                if (data == null) data = cam.gameObject.AddComponent(dataType);
                if (data == null) continue;
                prop.SetValue(data, true);
                configured++;
            }
            return configured;
        }
        // Live stage sun and sky for water optics: pushed to every bound water material on each stage change and to materials bound later.
        private void ApplyWaterAtmosphere(Material m)
        {
            if (m == null) return;
            if (m.HasProperty("_HasDepthTex")) m.SetFloat("_HasDepthTex", RenderPipelineFlag("supportsCameraDepthTexture"));
            if (m.HasProperty("_HasOpaqueTex")) m.SetFloat("_HasOpaqueTex", WaterSceneColorFlag());
            if (m.HasProperty("_WaterCausticOctaves")) m.SetFloat("_WaterCausticOctaves", _tier.waterCausticOctaves);
            if (!_hasWaterAtmosphere) return;
            if (Look != null && m.HasProperty("_CloudCoverage")) m.SetFloat("_CloudCoverage", Look.clouds.coverage);
            if (m.HasProperty("_SunDir")) m.SetVector("_SunDir", _waterSunDir);
            if (m.HasProperty("_SunColor")) m.SetColor("_SunColor", _waterSunColor);
            if (m.HasProperty("_SkyColor")) m.SetColor("_SkyColor", _waterSkyColor);
            if (m.HasProperty("_HorizonColor")) m.SetColor("_HorizonColor", _waterHorizonColor);
            if (m.HasProperty("_FogColor")) m.SetColor("_FogColor", _waterFogColor);
            if (m.HasProperty("_FogDensity")) m.SetFloat("_FogDensity", _waterFogDensity);
        }
        private void PushWaterAtmosphere()
        {
            ApplyWaterAtmosphere(_waterMaterial);
            for (int i = _waterMaterials.Count - 1; i >= 0; i--)
            {
                var m = _waterMaterials[i];
                if (m == null) { _waterMaterials.RemoveAt(i); continue; }
                ApplyWaterAtmosphere(m);
            }
        }
        private void PushWaterFloat(string prop, float val, Camera camera)
        {
            Shader.SetGlobalFloat(prop, val);
            if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetFloat(prop, val);
            if (!HasVisibleWaterInFrustum(camera)) return;
            for (int i = _waterMaterials.Count - 1; i >= 0; i--)
            {
                var m = _waterMaterials[i];
                if (m == null) { _waterMaterials.RemoveAt(i); continue; }
                if (m.HasProperty(prop)) m.SetFloat(prop, val);
            }
        }
        public static void ConfigureInteriorPropCulling(Camera cam)
        {
            if (cam == null) return;
            var dists = cam.layerCullDistances;
            if (dists != null && dists.Length == 32 && dists[AshfoxInteriorPropLayer] <= 0f)
            {
                dists[AshfoxInteriorPropLayer] = AshfoxInteriorCullDistM;
                cam.layerCullDistances = dists;
                cam.layerCullSpherical = true;
            }
        }
        public static Texture2DArray BuildTerrainTexture2DArray(Texture2D atlas, int cols, int rows, int tilePx, int layerCount, bool linear)
        {
            if (atlas == null || cols <= 0 || rows <= 0 || tilePx <= 0 || layerCount <= 0 || layerCount > 255 ||
                (long)cols * rows < layerCount || (long)cols * tilePx != atlas.width || (long)rows * tilePx != atlas.height) return null;
            var arr = new Texture2DArray(tilePx, tilePx, layerCount, atlas.format, true, linear) { wrapMode = TextureWrapMode.Repeat, filterMode = FilterMode.Trilinear, anisoLevel = 16 };
            for (int l = 0; l < layerCount; l++)
            {
                int x0 = (l % cols) * tilePx; int y0 = atlas.height - (l / cols + 1) * tilePx;
                Graphics.CopyTexture(atlas, 0, 0, x0, y0, tilePx, tilePx, arr, l, 0, 0, 0);
            }
            arr.Apply(true, false); return arr;
        }
        private static void BindDepths(IReadOnlyList<float> depths)
        {
            if (depths.Count > 256) throw new InvalidDataException("Terrain layer index exceeds byte range");
            var packed = new Vector4[256];
            for (int i = 0; i < depths.Count; i++) packed[i] = new Vector4(depths[i],0,0,0);
            Shader.SetGlobalVectorArray("_AshfoxDepths", packed);
        }

        private static void ApplyTerrainArraysToMaterial(Material m, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float scale, float fadeEnd)
        {
            if (m == null) return;
            if (m.HasProperty("_BaseArr")) m.SetTexture("_BaseArr", baseArr);
            if (m.HasProperty("_OrmhArr") && ormhArr != null) m.SetTexture("_OrmhArr", ormhArr);
            if (m.HasProperty("_NormArr") && normArr != null) m.SetTexture("_NormArr", normArr);
            if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", Mathf.Clamp(scale, 0f, 0.05f));
            if (m.HasProperty("_PomFadeStart")) m.SetFloat("_PomFadeStart", AshfoxSdkTuning.PomFadeStartM);
            if (m.HasProperty("_TileSize")) m.SetFloat("_TileSize", baseArr.width);
            if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd);
        }
        private static void ApplyTerrainArraysToRenderer(Renderer r, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float scale, float fadeEnd)
        {
            if (r == null || IsWaterRenderer(r)) return;
            foreach (var m in r.sharedMaterials) ApplyTerrainArraysToMaterial(m, baseArr, ormhArr, normArr, scale, fadeEnd);
        }
        public static void BindTerrainArray(GameObject scope, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            Shader.SetGlobalFloat("_AshfoxPomEnable", 1f);
            if (scope == null || baseArr == null) return;
            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) ApplyTerrainArraysToRenderer(r, baseArr, ormhArr, normArr, scale, fadeEnd);
        }
        public static void BindTerrainPom(GameObject scope, Texture2D heightMap, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            if (scope == null || heightMap == null) return;
            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) {
                foreach (var m in r.sharedMaterials) {
                    if (m == null || IsWaterRenderer(r)) continue;
                    if (m.HasProperty("_ParallaxMap")) { m.SetTexture("_ParallaxMap", heightMap); if (m.HasProperty("_Parallax")) m.SetFloat("_Parallax", scale); m.EnableKeyword("_PARALLAXMAP"); }
                    if (m.HasProperty("_HeightMap")) { m.SetTexture("_HeightMap", heightMap); if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", scale); if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd); }
                }
            }
        }
        private void RestoreWaterFog()
        {
            if (_uwFogSaved) { RenderSettings.fog = _savedFogEnabled; RenderSettings.fogMode = _savedFogMode; RenderSettings.fogColor = _savedFogColor; RenderSettings.fogDensity = _savedFogDensity; _uwFogSaved = false; }
        }
// @ashfox:adapter-world-end
