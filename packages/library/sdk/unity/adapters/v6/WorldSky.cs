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

        private void BindSun(Vector3 sunDir, Color key)
        {
            if (_sunLight == null) return;
            _sunLight.type = LightType.Directional;
            _sunLight.shadows = SoftShadows ? LightShadows.Soft : LightShadows.Hard;
            float peak = Math.Max(key.r, Math.Max(key.g, key.b));
            _sunLight.color = peak > 0 ? key * (1f / peak) : Color.black;
            _sunLight.intensity = peak;
            _sunLight.shadowBias = _tier.shadowDepthBias;
            _sunLight.shadowNormalBias = _tier.shadowNormalBias;
            _sunLight.transform.rotation = Quaternion.LookRotation(-sunDir, Vector3.up);
        }

        public void ApplyAtmosphereStage()
        {
            BindQuality();
            BindGrade();
            var st = ResolveActiveTimeStage();
            bool night = st.stage == "night";
            float gain = AshfoxSdkTuning.EmissiveGain(st.stage);
            var sunDir = SolarDirection(st.sunAzimuthDeg, st.sunElevationDeg);
            var lightDir = SolarDirection(st.sunAzimuthDeg, Mathf.Abs(st.sunElevationDeg));
            var (zenith, horizon) = ReadAtmosphereSkyColors(st);
            var haze = ParseHexColor(st.fogColor, horizon);
            var ambient = Rgb(st.ambientRgb?.Length == 3 ? st.ambientRgb : Atmo.fallbackAmbientRgb);
            var key = Look == null ? ambient : Rgb(Look.sunKeyRgb);
            var sky = Look == null ? zenith : Rgb(Look.skyBounceRgb);
            var ground = Look == null ? haze : Bytes(Look.groundBounceRgb);
            if (night)
            {
                sky = Color.Lerp(sky, ParseHexColor(Atmo.nightSkyFillHex, sky), Atmo.nightHemiSkyMix);
                ground = Color.Lerp(ground, ParseHexColor(Atmo.nightBounceFillHex, ground), Atmo.nightHemiBounceMix);
                key = Color.Lerp(key, sky, Atmo.nightKeyTintMix) * Atmo.nightFillRatio;
            }
            else key *= 1f + gain * Atmo.twilightKeyBoost;
            RenderSettings.ambientMode = UnityEngine.Rendering.AmbientMode.Trilight;
            RenderSettings.ambientSkyColor = Color.Lerp(sky, ambient, Atmo.hemiDayAmbientMix) *
                (1f + (night ? Atmo.nightHemiBoost : Atmo.hemiDayBoost + gain * Atmo.twilightHemiBoost));
            RenderSettings.ambientEquatorColor = ambient;
            RenderSettings.ambientGroundColor = Color.Lerp(ground, haze, Atmo.hemiGroundFogMix);
            RenderSettings.fog = true;
            RenderSettings.fogMode = FogMode.ExponentialSquared;
            RenderSettings.fogColor = haze;
            RenderSettings.fogDensity = Mathf.Max(0f, st.fogDensity) * ActiveWeatherFogMultiplier();
            BindSun(lightDir, key);
            BindSky(zenith, horizon, sunDir, key, ground);
            var block = Look == null ? Color.black : Bytes(Look.blockLightRgb).linear * (gain * Look.nightEmissiveGain);
            Shader.SetGlobalColor("_AshfoxBlockLight", block);
            Shader.SetGlobalColor("_AshfoxSunColor", key);
            Shader.SetGlobalVector("_AshfoxSunDir", sunDir);
            Shader.SetGlobalColor("_AshfoxZenithColor", zenith);
            Shader.SetGlobalColor("_AshfoxHorizonColor", horizon);
            _hasWaterAtmosphere = true; _waterSunDir = sunDir; _waterSunColor = key;
            _waterSkyColor = zenith; _waterHorizonColor = horizon;
            PushWaterAtmosphere();
            PushWetnessGlobals();
            Shader.SetGlobalFloat("_AshfoxAerialNear", Atmo.aerialNearMeters);
            Shader.SetGlobalFloat("_AshfoxAerialMid", Atmo.aerialMidMeters);
            Shader.SetGlobalFloat("_AshfoxAerialFar", AshfoxSdkTuning.AerialFarMeters);
            DynamicGI.UpdateEnvironment();
        }
