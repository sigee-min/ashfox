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
            Shader.SetGlobalFloat("_AshfoxFogDensity", fogDensity);
            Shader.SetGlobalFloat("_AshfoxFogHeightFalloff", Look?.fogHeightFalloff ?? Atmo.defaultFogHeightFalloff);
            Shader.SetGlobalFloat("_AshfoxFogRefY", Manifest.seaLevel);
            var mist = Look?.valleyMist;
            Shader.SetGlobalVector("_AshfoxValleyMist", new Vector4(mist?.altitude ?? 0f,
                Mathf.Max(0f, mist?.density ?? 0f) * Atmo.valleyMistExtinctionScale, 0f, 0f));
            _waterFogDensity = fogDensity;
            _hasWaterAtmosphere = true; _waterSunDir = sunDir; _waterSunColor = key;
            _waterSkyColor = zenith; _waterHorizonColor = horizon;
            PushWaterAtmosphere();
            PushFloraWind();
            PushWetnessGlobals();
            PushPhysicalHorizonBasis(sunDir.y, key.linear, zenith.linear, horizon.linear,
                Look?.mieHalo ?? Atmo.defaultMieHalo, Look?.alpenglow ?? Atmo.defaultAlpenglow);
            DynamicGI.UpdateEnvironment();
        }

        private static float Smooth01(float a, float b, float x) { float t = Mathf.Clamp01((x - a) / (b - a)); return t * t * (3f - 2f * t); }
        private static float RayDist(float r, float mu) => Mathf.Max(-r * mu + Mathf.Sqrt(Mathf.Max(r * r * (mu * mu - 1f) + 41216400f, 0f)), 0f);

        private static (Vector3 rOut, Vector3 mOut) EvalSkySlice(float mu, float sunY, Color s, float mie, float lift)
        {
            float tMax = RayDist(6360.2f, mu), mSc = 0.65f + Mathf.Clamp(mie, 0f, 2f) * 1.45f;
            float bME = 0.0044f * mSc, muS = Mathf.Clamp(sunY, -1f, 1f), muSC = Mathf.Max(muS, -0.25f);
            Vector3 bR = new(0.005802f, 0.013558f, 0.0331f), bO = new(0.00065f, 0.001881f, 0.000085f), sumR = Vector3.zero, sumM = Vector3.zero, odV = Vector3.zero;
            for (int i = 0; i < 8; i++)
            {
                float t0 = tMax * (i / 8f) * (i / 8f), t1 = tMax * ((i + 1) / 8f) * ((i + 1) / 8f), tM = 0.5f * (t0 + t1), ds = t1 - t0;
                float r = Mathf.Sqrt(Mathf.Max(40452144.04f + 12720.4f * tM * mu + tM * tM, 40449600f)), alt = Mathf.Max(r - 6360f, 0f);
                float dR = Mathf.Exp(-alt / 8f) * ds, dM = Mathf.Exp(-alt / 1.2f) * ds;
                odV += new Vector3(dR, dM, Mathf.Max(0f, 1f - Mathf.Abs(alt - 25f) / 15f) * ds);
                float muH = -Mathf.Sqrt(Mathf.Max(1f - (6360f / r) * (6360f / r), 0f)), vis = Smooth01(muH - 0.06f, muH + 0.03f, muS), tS = RayDist(r, muSC);
                Vector3 od = odV;
                for (int j = 0; j < 3; j++)
                {
                    float u = (j + 0.5f) / 3f, t = tS * u * u, aS = Mathf.Max(Mathf.Sqrt(Mathf.Max(r * r + 2f * r * t * muSC + t * t, 40449600f)) - 6360f, 0f);
                    od += new Vector3(Mathf.Exp(-aS / 8f), Mathf.Exp(-aS / 1.2f), Mathf.Max(0f, 1f - Mathf.Abs(aS - 25f) / 15f)) * (tS * 2f * u / 3f);
                }
                Vector3 tau = bR * od.x + Vector3.one * (bME * od.y) + bO * od.z;
                Vector3 tr = new(Mathf.Exp(-Mathf.Min(tau.x, 40f)), Mathf.Exp(-Mathf.Min(tau.y, 40f)), Mathf.Exp(-Mathf.Min(tau.z, 40f)));
                sumR += tr * (vis * dR); sumM += tr * (vis * dM);
            }
            Vector3 sv = new Vector3(s.r, s.g, s.b) * (18f * lift);
            return (Vector3.Scale(Vector3.Scale(sumR, bR), sv), Vector3.Scale(sumM, sv) * (0.003996f * mSc));
        }

        private static void PushPhysicalHorizonBasis(float sunY, Color s, Color z, Color h, float mie, float alp)
        {
            float lift = Smooth01(-0.18f, 0.06f, sunY), lowH = lift > 0f ? Mathf.Exp(-0.0055f) * Smooth01(-0.08f, 0.04f, sunY) * Mathf.Clamp(alp, 0f, 1.5f) * 0.7f : 0f;
            Vector3 hBase = Vector3.Lerp(new Vector3(0.052f, 0.068f, 0.11f), new Vector3(0.024f, 0.036f, 0.068f), 1f - Mathf.Exp(-0.0035f))
                + Vector3.Lerp(new Vector3(h.r, h.g, h.b), new Vector3(z.r, z.g, z.b), 1f - Mathf.Exp(-0.004f)) * 0.18f + new Vector3(s.r * 0.24f, s.g * 0.11f, s.b * 0.03f) * lowH;
            Vector3 hR = Vector3.zero, hM = Vector3.zero, uR = Vector3.zero;
            if (lift > 0f) { (hR, hM) = EvalSkySlice(0.001f, sunY, s, mie, lift); (uR, _) = EvalSkySlice(0.14f, sunY, s, mie, lift); }
            Shader.SetGlobalVector("_AshfoxHorizonBase", hBase); Shader.SetGlobalVector("_AshfoxHorizonRayleigh", hR);
            Shader.SetGlobalVector("_AshfoxHorizonMie", hM); Shader.SetGlobalVector("_AshfoxUpperRayleigh", uR);
        }
