        private void BindSky(Color zenith, Color horizon, Vector3 sunDir, Color key, Color ground)
        {
            if (_skyboxMat == null || Look == null) return;
            _skyboxMat.SetColor("_ZenithColor", zenith);
            _skyboxMat.SetColor("_HorizonColor", horizon);
            _skyboxMat.SetColor("_GroundColor", ground);
            _skyboxMat.SetVector("_SunDir", sunDir);
            _skyboxMat.SetColor("_SunColor", key);
            _skyboxMat.SetFloat("_CloudCover", Look.clouds.coverage);
            _skyboxMat.SetFloat("_CloudAltitude", Look.clouds.altitude);
            _skyboxMat.SetInt("_CloudLayers", _tier.cloudLayers);
            _skyboxMat.SetFloat("_MieHalo", Look.mieHalo);
            _skyboxMat.SetFloat("_Alpenglow", Look.alpenglow);
        }

        private void BindSun(Vector3 sunDir, Color tint, float energy)
        {
            if (_sunLight == null) return;
            _sunLight.type = LightType.Directional;
            _sunLight.shadows = SoftShadows ? LightShadows.Soft : LightShadows.Hard;
            _sunLight.color = tint;
            _sunLight.intensity = energy;
            _sunLight.shadowBias = _tier.shadowDepthBias;
            _sunLight.shadowNormalBias = _tier.shadowNormalBias;
            _sunLight.transform.rotation = Quaternion.LookRotation(-sunDir, Vector3.up);
        }

        public void ApplyAtmosphereStage()
        {
            BindQuality();
            BindGrade();
            var st = ResolveActiveTimeStage();
            float gain = AshfoxSdkTuning.EmissiveGain(st.stage);
            var (sunDir, lightDir, zenith, horizon, haze, fogDensity, ambient, tint, energy, key, sky, ground, hemiEnergy) =
                EvaluateAtmosphereLighting(st);
            RenderSettings.ambientMode = UnityEngine.Rendering.AmbientMode.Trilight;
            RenderSettings.ambientSkyColor = sky * hemiEnergy;
            RenderSettings.ambientEquatorColor = ambient;
            RenderSettings.ambientGroundColor = ground;
            RenderSettings.fog = true;
            RenderSettings.fogMode = FogMode.ExponentialSquared;
            RenderSettings.fogColor = haze;
            RenderSettings.fogDensity = fogDensity;
            BindSun(lightDir, tint, energy);
            BindSky(zenith, horizon, sunDir, key, ground);
            var block = Look == null ? Color.black : Bytes(Look.blockLightRgb).linear * (gain * Look.nightEmissiveGain);
            Shader.SetGlobalColor("_AshfoxBlockLight", block);
            Shader.SetGlobalColor("_AshfoxSunColor", key);
            Shader.SetGlobalVector("_AshfoxSunDir", sunDir);
            Shader.SetGlobalColor("_AshfoxZenithColor", zenith);
            Shader.SetGlobalColor("_AshfoxHorizonColor", horizon);
            Shader.SetGlobalColor("_AshfoxFogColor", haze);
            Shader.SetGlobalFloat("_AshfoxFogDensity", fogDensity);
            Shader.SetGlobalFloat("_AshfoxFogHeightFalloff", Look?.fogHeightFalloff ?? Atmo.defaultFogHeightFalloff);
            Shader.SetGlobalFloat("_AshfoxFogRefY", Manifest.seaLevel);
            var mist = Look?.valleyMist;
            Shader.SetGlobalVector("_AshfoxValleyMist", new Vector4(mist?.altitude ?? 0f,
                Mathf.Max(0f, mist?.density ?? 0f) * Atmo.valleyMistExtinctionScale, 0f, 0f));
            _waterFogColor = haze; _waterFogDensity = fogDensity;
            _hasWaterAtmosphere = true; _waterSunDir = sunDir; _waterSunColor = key;
            _waterSkyColor = zenith; _waterHorizonColor = horizon;
            PushWaterAtmosphere();
            PushFloraWind();
            PushWetnessGlobals();
            Shader.SetGlobalFloat("_AshfoxAerialNear", Atmo.aerialNearMeters);
            Shader.SetGlobalFloat("_AshfoxAerialMid", Atmo.aerialMidMeters);
            Shader.SetGlobalFloat("_AshfoxAerialFar", AshfoxSdkTuning.AerialFarMeters);
            DynamicGI.UpdateEnvironment();
        }
