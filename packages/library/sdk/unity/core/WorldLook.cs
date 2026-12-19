        [Serializable] private sealed class LookDocument { public LookExtras extras; }
        [Serializable] private sealed class LookExtras { public LookEnvelope ashfox; }
        [Serializable] private sealed class LookEnvelope { public ResolvedLook look; }
        [Serializable] private sealed class LookSky { public float[] zenithRgb, horizonRgb; public float alpenglow, mieHalo; }
        [Serializable] private sealed class LookSun { public float[] keyRgb; public float elevationDeg, azimuthDeg; }
        [Serializable] private sealed class LookBounce { public float[] skyRgb, groundRgb, ambientRgb; }
        [Serializable] private sealed class LookFog { public string color; public float density, heightFalloff; }
        [Serializable] private sealed class ResolvedLook
        {
            public string anchorStage;
            public LookSky sky;
            public LookSun sun;
            public LookBounce bounce;
            public LookFog fog;
            public AshfoxClouds clouds;
            public AshfoxGrade grade;
            public AshfoxValleyMist valleyMist;
            public AshfoxWeather weather;
            public float exposureEv, nightEmissiveGain;
            public float[] blockLightRgb;

            public AshfoxAtmosphere Project() => new AshfoxAtmosphere {
                sunElevationDeg = sun.elevationDeg, sunAzimuthDeg = sun.azimuthDeg,
                sunKeyRgb = sun.keyRgb, skyBounceRgb = bounce.skyRgb, groundBounceRgb = bounce.groundRgb,
                fogColor = fog.color, fogDensity = fog.density, fogHeightFalloff = fog.heightFalloff,
                clouds = clouds, alpenglow = sky.alpenglow, mieHalo = sky.mieHalo,
                exposureEv = exposureEv, grade = grade, valleyMist = valleyMist, weather = weather,
                blockLightRgb = blockLightRgb, nightEmissiveGain = nightEmissiveGain
            };
        }

        private ResolvedLook _glbLook;
        private AshfoxAtmosphere _projectedLook;
        private float _cloudDensity = 1f, _cloudContrast = 1f;
        private AshfoxAtmosphere Look => _projectedLook ?? Manifest.atmosphere;
        private static AshfoxSdkTuning.Atmosphere Atmo => AshfoxSdkTuning.WORLD_ATMO_TUNING;

        public void ApplyGlbLook(byte[] glb)
        {
            if (!ResolvedCamera.TryReadGlbChunks(glb, out string json, out _, out _))
                throw new InvalidDataException("Invalid look GLB");
            var error = AshfoxWorldWire.GlbLookError(json);
            if (error != null) throw new InvalidDataException(error);
            var look = JsonUtility.FromJson<LookDocument>(json).extras.ashfox.look;
            _projectedLook = look.Project();
            var doc = (Dictionary<string, object>)new AshfoxWorldWire.JsonCursor(json).ReadDocument();
            var lookDoc = (Dictionary<string, object>)((Dictionary<string, object>)((Dictionary<string, object>)doc["extras"])["ashfox"])["look"];
            _projectedLook.BindWeatherAndClouds(lookDoc);
            _glbLook = look;
            ActiveTimeStage = look.anchorStage;
            ApplyLookWeather();
            ApplyAtmosphereStage();
        }

        private void ApplyLookWeather()
        {
            var w = Look?.weather;
            if (w == null) return;
            _wetRainIntensity = _wetTargetRain = _drops = _dropTarget = Mathf.Clamp01(w.rain);
            _wetSurface = Mathf.Clamp01(w.wetness);
            _wetPuddle = Mathf.Clamp01(w.puddleLevel);
            _wetRippleRate = Mathf.Max(0f, w.rippleRate);
        }

        private AshfoxWorldTimeStage AnchorStage() => new AshfoxWorldTimeStage {
            stage = _glbLook?.anchorStage ?? "noon",
            sunElevationDeg = Look?.sunElevationDeg ?? Atmo.fallbackSunElevationDeg,
            sunAzimuthDeg = Look?.sunAzimuthDeg ?? Atmo.fallbackSunAzimuthDeg,
            skyColor = Atmo.fallbackSkyColor, horizonColor = Atmo.fallbackHorizonColor,
            ambientRgb = _glbLook?.bounce.ambientRgb ?? Atmo.fallbackAmbientRgb,
            fogColor = Look?.fogColor ?? Atmo.fallbackFogColor,
            fogDensity = Look?.fogDensity ?? Atmo.fallbackFogDensity
        };

        private readonly Dictionary<Material,Material> _bakedSlots = new Dictionary<Material,Material>();
        private void BindBakedSlots(Renderer r)
        {
            var slots = r.sharedMaterials;
            for (int i = 0; i < slots.Length; i++)
            {
                var src = slots[i];
                if (src == null || src.HasProperty("_BaseArr") || src.HasProperty("_ActorMaterial")) continue;
                if (!_bakedSlots.TryGetValue(src, out var material))
                {
                    material = AshfoxAssetActor.CreateActorWetMaterial(src);
                    material.SetFloat("_BakedStructure", 1f);
                    var tables = r.GetComponent<AshfoxNodeMeta>()?.surfaces;
                    if (tables != null && i < tables.Length) BindSurface(material, tables[i]);
                    material.SetFloat("_AshfoxEntitySkyExposure", 0f);
                    _bakedSlots.Add(src, _ownedChunkMaterials.Track(material));
                }
                slots[i] = material;
            }
            r.sharedMaterials = slots;
        }
        private static Color Rgb(float[] rgb) => new Color(rgb[0], rgb[1], rgb[2]);
        private static Color Bytes(float[] rgb) => Rgb(rgb) * (1f / byte.MaxValue);
        private static float LinearToSrgb(float v) { float c = Mathf.Clamp01(v); return c <= 0.0031308f ? c * 12.92f : 1.055f * Mathf.Pow(c, 1f / 2.4f) - 0.055f; }
        private static Color LinearToSrgbColor(Color c) => new Color(LinearToSrgb(c.r), LinearToSrgb(c.g), LinearToSrgb(c.b));

        private (Color zenith, Color horizon) ReadAtmosphereSkyColors(AshfoxWorldTimeStage stage)
        {
            if (_glbLook != null && stage.stage == _glbLook.anchorStage)
                return (Bytes(_glbLook.sky.zenithRgb), Bytes(_glbLook.sky.horizonRgb));
            return (ParseHexColor(stage.skyColor, ParseHexColor(Atmo.fallbackSkyColor, Color.black)),
                    ParseHexColor(stage.horizonColor, ParseHexColor(Atmo.fallbackHorizonColor, Color.black)));
        }

        private static Vector3 SolarDirection(float azimuth, float elevation)
        {
            float az = azimuth * Mathf.Deg2Rad, el = elevation * Mathf.Deg2Rad;
            return new Vector3(AshfoxGltfSpace.ToUnityX(Mathf.Sin(az) * Mathf.Cos(el)),
                Mathf.Sin(el), Mathf.Cos(az) * Mathf.Cos(el)).normalized;
        }

        private (Vector3 sunDir, Vector3 lightDir, Color zenith, Color horizon, Color haze, float fogDensity,
            Color ambient, Color tint, float energy, Color key, Color sky, Color ground, float hemiEnergy)
            EvaluateAtmosphereLighting(AshfoxWorldTimeStage st)
        {
            bool night = st.stage == "night";
            float elevation = st.sunElevationDeg;
            float lightEl = elevation >= 0f ? elevation : Mathf.Max(18f, 10f - elevation);
            float day = Mathf.Clamp01((elevation + 6f) / 24f);
            float warmth = 1f - Mathf.Clamp01((lightEl - 12f) / 42f);
            var sunDir = SolarDirection(st.sunAzimuthDeg, elevation);
            var lightDir = SolarDirection(st.sunAzimuthDeg, lightEl);
            var (zenith, horizon) = ReadAtmosphereSkyColors(st);
            var haze = Color.Lerp(ParseHexColor(st.fogColor, horizon), horizon, Atmo.fogHorizonMix);
            float fogDensity = Mathf.Max(0f, st.fogDensity) * ActiveWeatherFogMultiplier();
            var ambient = Rgb(st.ambientRgb?.Length == 3 ? st.ambientRgb : Atmo.fallbackAmbientRgb);
            var rawKey = Rgb(Look?.sunKeyRgb?.Length == 3 ? Look.sunKeyRgb : Atmo.defaultSunKeyRgb);
            float peak = Mathf.Max(rawKey.r, Mathf.Max(rawKey.g, rawKey.b), 1e-4f);
            var tint = LinearToSrgbColor(rawKey * (1f / peak));
            tint = Color.Lerp(ParseHexColor(Atmo.sunNightHex, tint),
                Color.Lerp(tint, ParseHexColor(Atmo.sunWarmHex, tint), warmth * Atmo.sunWarmMix), day);
            if (1f - day > Atmo.nightKeyTintThreshold)
                tint = Color.Lerp(tint, ParseHexColor(Atmo.nightSkyFillHex, tint), (1f - day) * Atmo.nightKeyTintMix);
            float twilight = night ? 0f : 1f - day, fill = night ? Atmo.nightFillRatio : 1f;
            float energy = (Mathf.Lerp(Mathf.Max(Atmo.sunNightMin, Atmo.sunNightBase * peak / Atmo.refSunKeyMax),
                peak * Atmo.sunKeyScale, day) + Atmo.twilightKeyBoost * twilight) * fill;
            var key = tint * (Atmo.skyNightSunScale + (1f - Atmo.skyNightSunScale) * day);
            var skyBounce = LinearToSrgbColor(Rgb(Look?.skyBounceRgb?.Length == 3 ? Look.skyBounceRgb : Atmo.defaultSkyBounceRgb));
            var sky = Color.Lerp(Color.Lerp(zenith, skyBounce, Atmo.hemiSkyBounceMix), Color.white, Atmo.hemiSkyMixWhite);
            sky = Color.Lerp(sky, LinearToSrgbColor(ambient), day * Atmo.hemiDayAmbientMix);
            sky = Color.Lerp(sky, ParseHexColor(Atmo.nightSkyFillHex, sky), (1f - day) * Atmo.nightHemiSkyMix);
            var ground = Color.Lerp(Bytes(Look?.groundBounceRgb?.Length == 3 ? Look.groundBounceRgb : Atmo.defaultGroundBounceRgb),
                haze, Atmo.hemiGroundFogMix);
            var warm = Color.Lerp(ParseHexColor(Atmo.hemiGroundWarmHex, ground), Color.white, Atmo.hemiGroundWarmWhiteMix);
            ground = Color.Lerp(ground, Color.Lerp(ParseHexColor(Atmo.hemiGroundCoolHex, ground), warm, day), day * Atmo.hemiGroundDayMix);
            ground = Color.Lerp(ground, ParseHexColor(Atmo.nightBounceFillHex, ground), (1f - day) * Atmo.nightHemiBounceMix);
            float hemiEnergy = (1f + Atmo.hemiDayBoost * day + (night ? Atmo.nightHemiBoost : Atmo.twilightHemiBoost) * (1f - day)) * fill;
            return (sunDir, lightDir, zenith, horizon, haze, fogDensity, ambient, tint, energy, key, sky, ground, hemiEnergy);
        }
