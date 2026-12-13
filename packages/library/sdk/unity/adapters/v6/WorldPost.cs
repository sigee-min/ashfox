        private static Vector4 GradeVector(float[] rgb, float value) =>
            new Vector4(rgb?[0] ?? 255f, rgb?[1] ?? 255f, rgb?[2] ?? 255f, value);
        private void BindGrade()
        {
            var atmo = Manifest.atmosphere;
            var grade = atmo?.grade;
            Shader.SetGlobalVector("_AshfoxCool", GradeVector(grade?.coolRgb, grade?.contrast ?? 1f));
            Shader.SetGlobalVector("_AshfoxWarm", GradeVector(grade?.warmRgb, grade?.saturation ?? 1f));
            Shader.SetGlobalVector("_AshfoxBloom", new Vector4(AshfoxSdkTuning.BloomThreshold,
                AshfoxSdkTuning.BloomStrength, AshfoxSdkTuning.BloomRadius, 0f));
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
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Bloom", c => SetParamValue(c, "intensity", 0f));
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.ColorAdjustments", c => { SetParamValue(c, "contrast", 0f); SetParamValue(c, "saturation", 0f); SetParamValue(c, "postExposure", 0f); });
            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Vignette", c => { SetParamValue(c, "intensity", AshfoxSdkTuning.GradeVignette); });
        }
