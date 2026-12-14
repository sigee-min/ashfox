        private AshfoxSdkTuning.Tier _tier = AshfoxSdkTuning.Quality("balanced");
        private Component _volume;
        private static bool _aoHint;
        private const System.Reflection.BindingFlags Members = System.Reflection.BindingFlags.Instance |
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic;

        private static object ReadMember(object target, string name)
        {
            var type = target?.GetType();
            return type?.GetField(name, Members)?.GetValue(target) ?? type?.GetProperty(name, Members)?.GetValue(target);
        }

        private static void WriteMember(object target, string name, object value)
        {
            var type = target.GetType();
            var property = type.GetProperty(name, Members);
            if (property?.CanWrite == true) property.SetValue(target, value);
            else
            {
                var field = type.GetField(name, Members) ?? type.GetField("m_" + char.ToUpperInvariant(name[0]) + name.Substring(1), Members);
                if (field != null) field.SetValue(target, field.FieldType.IsEnum ? Enum.ToObject(field.FieldType, value) : value);
            }
        }

        private static Type Universal(string name) =>
            Type.GetType("UnityEngine.Rendering.Universal." + name + ", Unity.RenderPipelines.Universal.Runtime");

        private static object Override(object profile, string name)
        {
            var type = Universal(name);
            if (type == null) return null;
            var list = (System.Collections.IList)ReadMember(profile, "components");
            foreach (var item in list)
                if (type.IsInstanceOfType(item)) { WriteMember(item, "active", true); return item; }
            var add = profile.GetType().GetMethod("Add", new[] { typeof(Type), typeof(bool) });
            return add.Invoke(profile, new object[] { type, false });
        }

        private static void Parameter(object component, string name, object value)
        {
            var parameter = ReadMember(component, name);
            if (parameter == null) return;
            WriteMember(parameter, "overrideState", true);
            WriteMember(parameter, "value", value);
        }

        public void ConfigureWorldPostVolume(Component volume)
        {
            _volume = volume;
            // Volume.profile creates a private profile when sharedProfile is empty.
            var profile = ReadMember(volume, "profile");
            var look = Look;
            if (profile == null) return;
            var dof = Override(profile, "DepthOfField");
            if (dof != null) WriteMember(dof, "active", false);
            if (look == null) return;
            var mode = Universal("TonemappingMode");
            if (mode != null) Parameter(Override(profile, "Tonemapping"), "mode", Enum.Parse(mode, "ACES"));
            var bloom = Override(profile, "Bloom");
            Parameter(bloom, "threshold", look.bloom.threshold);
            Parameter(bloom, "intensity", look.bloom.intensity);
            Parameter(bloom, "scatter", _tier.bloomScatter);
            Parameter(bloom, "maxIterations", _tier.bloomMips);
            var adjustments = Override(profile, "ColorAdjustments");
            Parameter(adjustments, "postExposure", ExposureEv);
            Parameter(adjustments, "contrast", (look.grade.contrast - 1f) * 100f);
            Parameter(adjustments, "saturation", (look.grade.saturation - 1f) * 100f);
            var split = Override(profile, "SplitToning");
            Parameter(split, "shadows", Bytes(look.grade.coolRgb));
            Parameter(split, "highlights", Bytes(look.grade.warmRgb));
            Parameter(Override(profile, "Vignette"), "intensity", _tier.vignette);
        }

        private float ExposureEv => HasLens ? 0f : Look.exposureEv;
        private static Vector4 GradeVector(float[] rgb, float value) => new Vector4(rgb[0], rgb[1], rgb[2], value);

        private void BindGrade()
        {
            if (Look == null) return;
            var grade = Look.grade;
            Shader.SetGlobalVector("_AshfoxCool", GradeVector(grade.coolRgb, grade.contrast));
            Shader.SetGlobalVector("_AshfoxWarm", GradeVector(grade.warmRgb, grade.saturation));
            Shader.SetGlobalVector("_AshfoxBloom", new Vector4(Look.bloom.threshold, Look.bloom.intensity, _tier.bloomScatter, 0f));
            Shader.SetGlobalFloat("_AshfoxEV", ExposureEv);
            if (_volume != null) ConfigureWorldPostVolume(_volume);
        }

        public void SetQuality(string quality)
        {
            _tier = AshfoxSdkTuning.Quality(quality);
            foreach (var m in _terrainArrayMatSet) if (m != null) BindSurfaceQuality(m);
            foreach (var m in _bakedSlots.Values) if (m != null) BindSurfaceQuality(m);
            _nextRank = 0;
            foreach (var view in _views.Values) view.ResetLens();
            ApplyAtmosphereStage();
        }

        private void BindQuality()
        {
            Shader.SetGlobalFloat("_AshfoxPomSteps", _tier.pomSteps);
            Shader.SetGlobalFloat("_AshfoxPomShadowSteps", _tier.pomShadowSteps);
            Shader.SetGlobalFloat("_AshfoxPomEnable", 1f);
            var asset = UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline;
            if (asset?.GetType().Name != "UniversalRenderPipelineAsset") return;
            WriteMember(asset, "shadowCascadeCount", _tier.csmCascades);
            WriteMember(asset, "shadowDistance", (float)_tier.csmMaxFar);
            WriteMember(asset, "shadowDepthBias", _tier.shadowDepthBias);
            WriteMember(asset, "shadowNormalBias", _tier.shadowNormalBias);
            WriteMember(asset, "mainLightShadowmapResolution", _tier.csmMapSize);
            WriteMember(asset, "supportsSoftShadows", SoftShadows);
            WriteMember(asset, "msaaSampleCount", Math.Max(1, _tier.msaaSamples));
            WriteMember(asset, "renderScale", _tier.renderScale);
            var splits = _tier.splits;
            switch (splits.Length)
            {
                case 2: WriteMember(asset, "cascade2Split", splits[0]); break;
                case 3: WriteMember(asset, "cascade3Split", new Vector2(splits[0], splits[1])); break;
                case 4: WriteMember(asset, "cascade4Split", new Vector3(splits[0], splits[1], splits[2])); break;
            }
            ConfigureOcclusion(asset);
        }

        private bool SoftShadows => _tier.shadowFilter == "pcss";

        private void ConfigureOcclusion(object asset)
        {
            bool found = false;
            if (ReadMember(asset, "m_RendererDataList") is Array renderers)
                foreach (var data in renderers)
                    if (ReadMember(data, "rendererFeatures") is System.Collections.IList features)
                        foreach (var feature in features) found |= ConfigureFeature(feature);
            if (found || _aoHint) return;
            Debug.LogWarning("Ashfox: add Screen Space Ambient Occlusion to the URP renderer to enable tiered AO.");
            _aoHint = true;
        }

        private bool ConfigureFeature(object feature)
        {
            if (feature?.GetType().Name != "ScreenSpaceAmbientOcclusion") return false;
            var settings = ReadMember(feature, "m_Settings");
            if (settings == null) return false;
            WriteMember(settings, "Intensity", _tier.ssaoIntensity);
            WriteMember(settings, "Radius", _tier.ssaoRadius);
            WriteMember(settings, "Downsample", _tier.gtaoScale < 1f);
            feature.GetType().GetMethod("SetActive").Invoke(feature, new object[] { _tier.gtaoScale > 0 });
            return true;
        }
