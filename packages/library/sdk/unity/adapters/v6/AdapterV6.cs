// Layer 3 Unity 6 URP adapter bridge: URP Volume reflection, RenderSettings, Shader.Find, Shader.SetGlobal*, MaterialPropertyBlock/DrawMeshInstanced, planar reflection RenderTexture, and Texture2DArray.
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

        internal void Render(Camera camera, AshfoxWetnessState wetness, float rippleTime, float reflectionTier, Color horizon, Color zenith)
        {
            if (mesh == null || material == null || (camera.cullingMask & (1 << layer)) == 0 || !Visible(camera)) return;
            int count = 0;
            foreach (var (transform, matrix, exposure) in instances)
            {
                if (transform == null || !transform.gameObject.activeInHierarchy) continue;
                matrixBuffer[count] = matrix;
                exposureBuffer[count++] = exposure;
                if (count != matrixBuffer.Length) continue;
                Submit(camera, count, wetness, rippleTime, reflectionTier, horizon, zenith);
                count = 0;
            }
            if (count > 0) Submit(camera, count, wetness, rippleTime, reflectionTier, horizon, zenith);
        }

        private void Submit(Camera camera, int count, AshfoxWetnessState wetness, float rippleTime, float reflectionTier, Color horizon, Color zenith)
        {
            block.Clear();
            block.SetFloatArray("_AshfoxScatterSkyExposure", exposureBuffer);
            block.SetFloat("uAshfoxSurfaceWetness", wetness.surfaceWetness);
            block.SetFloat("uAshfoxRainIntensity", wetness.rainIntensity);
            block.SetFloat("uAshfoxPuddleCoverage", wetness.puddleCoverage);
            block.SetFloat("uAshfoxRippleTime", rippleTime);
            block.SetFloat("uAshfoxReflectionTier", reflectionTier);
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
        private void PushSkyTime(float skyTime)
        {
            Shader.SetGlobalFloat("_AshfoxSkyTime", skyTime);
            if (_skyboxMat != null) _skyboxMat.SetFloat("_SkyTime", skyTime);
        }
        private void ApplyScatterReflection(Material material)
        {
            material.SetVector("_AshfoxPuddleHorizonColor", _waterHorizonColor);
            material.SetVector("_AshfoxPuddleZenithColor", _waterSkyColor);
            material.SetFloat("uAshfoxReflectionTier", WetReflectionTierIndex(_wetReflectionTier));
        }

        private void PushWetnessGlobals()
        {
            Shader.SetGlobalFloat("uAshfoxRainIntensity", _wetRainIntensity);
            Shader.SetGlobalFloat("uAshfoxSurfaceWetness", _wetSurface);
            Shader.SetGlobalFloat("uAshfoxPuddleCoverage", _wetPuddle);
            Shader.SetGlobalFloat("uAshfoxRippleTime", _wetRippleTime);
            Shader.SetGlobalFloat("uAshfoxReflectionTier", WetReflectionTierIndex(_wetReflectionTier));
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
            BindGrade();
            QualitySettings.shadowCascades = 2;
            QualitySettings.shadowDistance = 145f;
            QualitySettings.shadowCascade2Split = 0.22f;
            ApplyAtmosphereStage();
            if (postVolume != null) ConfigureWorldPostVolume(postVolume);
        }
        private static Vector4 GradeVector(float[] rgb, float value) =>
            new Vector4(rgb?[0] ?? 255f, rgb?[1] ?? 255f, rgb?[2] ?? 255f, value);
        private void BindGrade()
        {
            var atmo = Manifest.atmosphere;
            var grade = atmo?.grade;
            Shader.SetGlobalVector("_AshfoxCool", GradeVector(grade?.coolRgb, grade?.contrast ?? 1f));
            Shader.SetGlobalVector("_AshfoxWarm", GradeVector(grade?.warmRgb, grade?.saturation ?? 1f));
            Shader.SetGlobalFloat("_AshfoxEV", Manifest.cameraSpawn?.camera?.exposure?.targetEv ?? atmo?.exposureEv ?? 0f);
        }
        private static void SetUrpOverride(object profile, string typeName, Action<object> configure)
        {
            if (profile == null) return;
            var compType = Type.GetType(typeName + ", Unity.RenderPipelines.Universal.Runtime") ?? Type.GetType(typeName + ", Unity.RenderPipelines.Core.Runtime");
            if (compType == null) return;
            var pType = profile.GetType();
            var list = (pType.GetField("components")?.GetValue(profile) ?? pType.GetProperty("components")?.GetValue(profile)) as System.Collections.IList;
            if (list == null) return;
            foreach (var item in list) { if (compType.IsInstanceOfType(item)) { configure(item); return; } }
        }
        private static void SetParamValue(object comp, string fieldName, object val)
        {
            var f = comp?.GetType().GetField(fieldName);
            var p = f?.GetValue(comp);
            if (p == null) return;
            var pt = p.GetType();
            pt.GetProperty("overrideState")?.SetValue(p, true);
            pt.GetField("overrideState")?.SetValue(p, true);
            pt.GetProperty("value")?.SetValue(p, val);
            pt.GetField("value")?.SetValue(p, val);
        }
        public static void ConfigureWorldPostVolume(Component volume)
        {
            if (volume == null) return;
            var profile = volume.GetType().GetProperty("sharedProfile")?.GetValue(volume) ?? volume.GetType().GetProperty("profile")?.GetValue(volume);
            if (profile == null) return;
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Tonemapping", c => {
                var modeEnum = Type.GetType("UnityEngine.Rendering.Universal.TonemappingMode, Unity.RenderPipelines.Universal.Runtime");
                if (modeEnum != null) SetParamValue(c, "mode", Enum.Parse(modeEnum, "None"));
            });
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Bloom", c => { SetParamValue(c, "intensity", AshfoxSdkTuning.BloomStrength); SetParamValue(c, "threshold", AshfoxSdkTuning.BloomThreshold); SetParamValue(c, "scatter", AshfoxSdkTuning.BloomRadius); });
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.ColorAdjustments", c => { SetParamValue(c, "contrast", 0f); SetParamValue(c, "saturation", 0f); SetParamValue(c, "postExposure", 0f); });
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Vignette", c => { SetParamValue(c, "intensity", AshfoxSdkTuning.GradeVignette); });
        }
        private static (Color zenith, Color horizon) ReadAtmosphereSkyColors(AshfoxWorldTimeStage stage) =>
            (ParseHexColor(stage.skyColor, new Color(0.28f, 0.50f, 0.79f)) * 0.94f,
             ParseHexColor(stage.horizonColor, new Color(0.81f, 0.89f, 0.97f)));

        public void ApplyAtmosphereStage()
        {
            var st = ResolveActiveTimeStage();
            float elDeg = st.sunElevationDeg; float azDeg = st.sunAzimuthDeg;
            float daylight = Mathf.Clamp01((elDeg + 6f) / 24f);
            float lightEl = elDeg >= 0f ? elDeg : Mathf.Max(18f, -elDeg + 10f);
            float az = azDeg * Mathf.Deg2Rad; float el = lightEl * Mathf.Deg2Rad; float trueEl = elDeg * Mathf.Deg2Rad;
            var lightDirGltf = new Vector3(Mathf.Sin(az) * Mathf.Cos(el), Mathf.Sin(el), Mathf.Cos(az) * Mathf.Cos(el)).normalized;
            var sunDirGltf = new Vector3(Mathf.Sin(az) * Mathf.Cos(trueEl), Mathf.Sin(trueEl), Mathf.Cos(az) * Mathf.Cos(trueEl)).normalized;
            var lightDir = new Vector3(AshfoxGltfSpace.ToUnityX(lightDirGltf.x), lightDirGltf.y, lightDirGltf.z).normalized;
            var sunDir = new Vector3(AshfoxGltfSpace.ToUnityX(sunDirGltf.x), sunDirGltf.y, sunDirGltf.z).normalized;
            float warmth = 1f - Mathf.Clamp01((lightEl - 12f) / 42f);
            var sunCol = Color.Lerp(new Color(1f, 0.961f, 0.894f), new Color(1f, 0.729f, 0.451f), warmth * 0.72f);
            if (daylight < 1f) sunCol = Color.Lerp(new Color(0.604f, 0.690f, 0.902f), sunCol, daylight);
            float sunInt = Mathf.Lerp(AshfoxSdkTuning.SunNightIntensity, AshfoxSdkTuning.SunDayIntensity + (1f - warmth) * 0.45f, daylight);
            var (zenith, horizon) = ReadAtmosphereSkyColors(st);
            var haze = Color.Lerp(ParseHexColor(st.fogColor, horizon), horizon, 0.32f);
            RenderSettings.ambientMode = UnityEngine.Rendering.AmbientMode.Trilight;
            RenderSettings.ambientSkyColor = Color.Lerp(zenith, Color.white, AshfoxSdkTuning.HemiSkyMixWhite);
            RenderSettings.ambientEquatorColor = haze;
            RenderSettings.ambientGroundColor = Color.Lerp(ParseHexColor(AshfoxSdkTuning.HemiGroundCoolHex, Color.gray), haze * 0.55f, 0.45f);
            RenderSettings.fog = true; RenderSettings.fogMode = FogMode.ExponentialSquared; RenderSettings.fogColor = haze;
            RenderSettings.fogDensity = Mathf.Max(0f, st.fogDensity) * ActiveWeatherFogMultiplier();
            if (_sunLight != null) { _sunLight.type = LightType.Directional; _sunLight.shadows = LightShadows.Soft; _sunLight.color = sunCol; _sunLight.intensity = sunInt; _sunLight.shadowBias = 0.02f; _sunLight.shadowNormalBias = 0.45f; _sunLight.transform.rotation = Quaternion.LookRotation(-lightDir, Vector3.up); }
            if (_skyboxMat != null) { EnsureCloudLut(); _skyboxMat.SetColor("_ZenithColor", zenith); _skyboxMat.SetColor("_HorizonColor", horizon); _skyboxMat.SetColor("_HazeColor", haze); _skyboxMat.SetColor("_GroundColor", haze * 0.55f); _skyboxMat.SetVector("_SunDir", sunDir); _skyboxMat.SetColor("_SunColor", sunCol * (0.2f + 0.8f * daylight)); _skyboxMat.SetFloat("_CloudCover", AshfoxSdkTuning.CloudCoverage); }
            Shader.SetGlobalVector("_AshfoxSunDir", sunDir); Shader.SetGlobalColor("_AshfoxZenithColor", zenith); Shader.SetGlobalColor("_AshfoxHorizonColor", horizon);
            _hasWaterAtmosphere = true; _waterSunDir = sunDir; _waterSunColor = sunCol * (0.2f + 0.8f * daylight); _waterSkyColor = zenith; _waterHorizonColor = horizon;
            PushWaterAtmosphere();
            PushWetnessGlobals();
            Shader.SetGlobalFloat("_AshfoxAerialNear", AshfoxSdkTuning.AerialNearM); Shader.SetGlobalFloat("_AshfoxAerialMid", AshfoxSdkTuning.AerialMidM); Shader.SetGlobalFloat("_AshfoxAerialFar", AshfoxSdkTuning.AerialFarM);
            DynamicGI.UpdateEnvironment();
        }
        public void ConfigurePlanarReflection(Camera mainCam, float waterY = 0f, int downsample = 2, int reflectMask = ~0)
        {
            _waterPlaneY = waterY; _reflDownsample = Mathf.Clamp(downsample, 1, 4); _reflMask = reflectMask;
            if (_reflCam == null) {
                var go = new GameObject("AshfoxWaterReflCam") { hideFlags = HideFlags.HideAndDontSave };
                _reflCam = go.AddComponent<Camera>(); _reflCam.enabled = false;
            }
            if (mainCam != null) _reflCam.CopyFrom(mainCam);
            PushWaterAtmosphere();
        }
        private RenderTexture EnsureReflectionTarget(int camW, int camH)
        {
            float scale = Mathf.Min(1f / _reflDownsample, (float)AshfoxReflMaxResPx / Mathf.Max(1, Mathf.Max(camW, camH)));
            int w = Mathf.Max(2, Mathf.FloorToInt(camW * scale)); int h = Mathf.Max(2, Mathf.FloorToInt(camH * scale));
            if (_reflRt != null && _reflRt.width == w && _reflRt.height == h) return _reflRt;
            if (_reflRt != null) _reflRt.Release();
            _reflRt = new RenderTexture(w, h, 16, RenderTextureFormat.DefaultHDR) { filterMode = FilterMode.Bilinear, wrapMode = TextureWrapMode.Clamp };
            _reflRt.Create(); return _reflRt;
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
            if (!_hasWaterAtmosphere) return;
            if (m.HasProperty("_SunDir")) m.SetVector("_SunDir", _waterSunDir);
            if (m.HasProperty("_SunColor")) m.SetColor("_SunColor", _waterSunColor);
            if (m.HasProperty("_SkyColor")) m.SetColor("_SkyColor", _waterSkyColor);
            if (m.HasProperty("_HorizonColor")) m.SetColor("_HorizonColor", _waterHorizonColor);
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
        private void PushWaterFloat(string prop, float val)
        {
            Shader.SetGlobalFloat(prop, val);
            if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetFloat(prop, val);
            for (int i = _waterMaterials.Count - 1; i >= 0; i--)
            {
                var m = _waterMaterials[i];
                if (m == null) { _waterMaterials.RemoveAt(i); continue; }
                if (m.HasProperty(prop)) m.SetFloat(prop, val);
            }
        }
        private void PushWaterMatrix(string prop, Matrix4x4 val)
        {
            Shader.SetGlobalMatrix(prop, val);
            if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetMatrix(prop, val);
            for (int i = _waterMaterials.Count - 1; i >= 0; i--)
            {
                var m = _waterMaterials[i];
                if (m == null) { _waterMaterials.RemoveAt(i); continue; }
                if (m.HasProperty(prop)) m.SetMatrix(prop, val);
            }
        }
        private void PushWaterTex(string prop, Texture val)
        {
            Shader.SetGlobalTexture(prop, val);
            if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetTexture(prop, val);
            for (int i = _waterMaterials.Count - 1; i >= 0; i--)
            {
                var m = _waterMaterials[i];
                if (m == null) { _waterMaterials.RemoveAt(i); continue; }
                if (m.HasProperty(prop)) m.SetTexture(prop, val);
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
        public void RenderPlanarReflection(Camera mainCam)
        {
            if (_disposed || mainCam == null) { PushWaterFloat("_HasPlanarRefl", 0f); return; }
            mainCam.cullingMask |= (1 << AshfoxReflDetailLayer);
            ConfigureInteriorPropCulling(mainCam);
            float resolvedWaterY = _hasWaterGridData ? ResolveWaterYAt(mainCam.transform.position + mainCam.transform.forward * 16f) : _waterPlaneY;
            float uw = UpdateUnderwaterOptics(mainCam, resolvedWaterY);
            if (uw > 0.5f || mainCam.transform.position.y < _waterPlaneY + 0.02f || !HasVisibleWaterInFrustum(mainCam)) { _hasCachedRefl = false; PushWaterFloat("_HasPlanarRefl", 0f); return; }
            var camPos = mainCam.transform.position; var camRot = mainCam.transform.rotation;
            if (_hasCachedRefl && _reflRt != null && (camPos - _lastReflCamPos).sqrMagnitude < 0.0004f && Quaternion.Angle(camRot, _lastReflCamRot) < 0.01f && Mathf.Abs(_waterPlaneY - _lastReflWaterY) < 0.005f && _reflSkipFrames < 2)
            {
                _reflSkipFrames++;
                PushWaterFloat("_HasPlanarRefl", 1f);
                return;
            }
            _reflSkipFrames = 0;
            if (_reflCam == null) ConfigurePlanarReflection(mainCam, _waterPlaneY, _reflDownsample, _reflMask);
            _reflCam.CopyFrom(mainCam); _reflCam.enabled = false; _reflCam.farClipPlane = Mathf.Min(mainCam.farClipPlane, AshfoxReflMaxFarM);
            var rt = EnsureReflectionTarget(Mathf.Max(64, mainCam.pixelWidth), Mathf.Max(64, mainCam.pixelHeight));
            var reflMat = Matrix4x4.identity; reflMat.m11 = -1f; reflMat.m13 = 2f * _waterPlaneY;
            _reflCam.worldToCameraMatrix = mainCam.worldToCameraMatrix * reflMat;
            var cpos = _reflCam.worldToCameraMatrix.MultiplyPoint(new Vector3(0f, _waterPlaneY - AshfoxSdkTuning.PlanarClipBiasM, 0f));
            var cnorm = _reflCam.worldToCameraMatrix.MultiplyVector(Vector3.up).normalized;
            var clipPlane = new Vector4(cnorm.x, cnorm.y, cnorm.z, -Vector3.Dot(cpos, cnorm));
            _reflCam.projectionMatrix = mainCam.CalculateObliqueMatrix(clipPlane);
            _reflCam.cullingMask = (_reflMask & mainCam.cullingMask) & ~((1 << AshfoxReflDetailLayer) | (1 << AshfoxInteriorPropLayer));
            _reflCam.useOcclusionCulling = true;
            _reflCam.layerCullSpherical = true;
            var reflDists = new float[32];
            reflDists[AshfoxReflDetailLayer] = 0.01f;
            reflDists[AshfoxInteriorPropLayer] = 0.01f;
            _reflCam.layerCullDistances = reflDists;
            _reflCam.targetTexture = rt;
            var hidden = new List<Renderer>();
            for (int i = _waterRenderers.Count - 1; i >= 0; i--)
            {
                var r = _waterRenderers[i];
                if (r == null) { _waterRenderers.RemoveAt(i); continue; }
                if (r.enabled) { r.enabled = false; hidden.Add(r); }
            }
            bool prevInvert = GL.invertCulling; GL.invertCulling = true;
            float prevLodBias = QualitySettings.lodBias; int prevMaxLod = QualitySettings.maximumLODLevel;
            QualitySettings.lodBias = Mathf.Min(prevLodBias, 0.35f);
            QualitySettings.maximumLODLevel = Math.Max(prevMaxLod, 1);
            try { Shader.SetGlobalFloat("_AshfoxPomEnable", 0f); _reflCam.Render(); } finally { QualitySettings.lodBias = prevLodBias; QualitySettings.maximumLODLevel = prevMaxLod; Shader.SetGlobalFloat("_AshfoxPomEnable", 1f); GL.invertCulling = prevInvert; _reflCam.targetTexture = null; foreach (var r in hidden) if (r != null) r.enabled = true; }
            var vp = GL.GetGPUProjectionMatrix(_reflCam.projectionMatrix, true) * _reflCam.worldToCameraMatrix;
            _hasCachedRefl = true; _lastReflCamPos = camPos; _lastReflCamRot = camRot; _lastReflWaterY = _waterPlaneY;
            PushWaterTex("_ReflectionTex", rt); PushWaterMatrix("_AshfoxWaterReflVP", vp); PushWaterFloat("_HasPlanarRefl", 1f);
        }
        public static Texture2DArray BuildTerrainTexture2DArray(Texture2D atlas, int cols, int rows, int tilePx, int layerCount, bool linear)
        {
            if (atlas == null || cols <= 0 || tilePx <= 0 || layerCount <= 0) return null;
            var arr = new Texture2DArray(tilePx, tilePx, layerCount, atlas.format, true, linear) { wrapMode = TextureWrapMode.Repeat, filterMode = FilterMode.Trilinear, anisoLevel = 16 };
            for (int l = 0; l < layerCount; l++)
            {
                int x0 = (l % cols) * tilePx; int y0 = atlas.height - (l / cols + 1) * tilePx;
                if (x0 + tilePx > atlas.width || y0 < 0) continue;
                Graphics.CopyTexture(atlas, 0, 0, x0, y0, tilePx, tilePx, arr, l, 0, 0, 0);
            }
            arr.Apply(true, false); return arr;
        }
        private static void ApplyTerrainArraysToMaterial(Material m, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float[] orientMask, float scale, float fadeEnd)
        {
            if (m == null) return;
            if (m.HasProperty("_BaseArr")) m.SetTexture("_BaseArr", baseArr);
            if (m.HasProperty("_OrmhArr") && ormhArr != null) m.SetTexture("_OrmhArr", ormhArr);
            if (m.HasProperty("_NormArr") && normArr != null) m.SetTexture("_NormArr", normArr);
            if (orientMask != null)
            {
                PackOrientMaskBits(orientMask, out int lo, out int hi);
                if (m.HasProperty("_OrientMaskLo")) m.SetInt("_OrientMaskLo", lo);
                if (m.HasProperty("_OrientMaskHi")) m.SetInt("_OrientMaskHi", hi);
            }
            if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", scale);
            if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd);
        }
        private static void ApplyTerrainArraysToRenderer(Renderer r, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float[] orientMask, float scale, float fadeEnd)
        {
            if (r == null || IsWaterRenderer(r)) return;
            foreach (var m in r.sharedMaterials) ApplyTerrainArraysToMaterial(m, baseArr, ormhArr, normArr, orientMask, scale, fadeEnd);
        }
        public static void BindTerrainArray(GameObject scope, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float[] orientMask = null, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            Shader.SetGlobalFloat("_AshfoxPomEnable", 1f);
            if (scope == null || baseArr == null) return;
            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) ApplyTerrainArraysToRenderer(r, baseArr, ormhArr, normArr, orientMask, scale, fadeEnd);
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
        private void DisposePlanarWater()
        {
            if (_uwFogSaved) { RenderSettings.fog = _savedFogEnabled; RenderSettings.fogMode = _savedFogMode; RenderSettings.fogColor = _savedFogColor; RenderSettings.fogDensity = _savedFogDensity; _uwFogSaved = false; }
            if (_reflRt != null) { _reflRt.Release(); UnityEngine.Object.Destroy(_reflRt); _reflRt = null; }
            if (_reflCam != null) { UnityEngine.Object.Destroy(_reflCam.gameObject); _reflCam = null; }
        }
// @ashfox:adapter-world-end
