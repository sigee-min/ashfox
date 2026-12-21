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

        public sealed class AshfoxNativeLookState
        {
            public string stage = "";
            public Vector3 sunDir, lightDir;
            public Quaternion sunRotation = Quaternion.identity;
            public Color sunColor = Color.black;
            public Vector3 sunLinearRgb;
            public float sunIntensity;
            public Color skyColor = Color.black, horizonColor = Color.black, equatorColor = Color.black, groundColor = Color.black;
            public Vector3 skyLinearRgb, groundLinearRgb;
            public float ambientIntensity;
            public bool fogEnabled;
            public Color fogColor = Color.black;
            public float fogDensity;
            public float exposureEv;
            public float cloudCoverage, cloudDensity, overcastFactor;
            public bool hasClouds, hasWeather, hasWetRoughnessFloor;
            public float rain, wetness, puddleLevel, rippleRate, wetRoughnessFloor;
            public float directHorizontalLuminance, skyHorizontalLuminance, directToSkyRatio;
            public string[] unsupportedControls = Array.Empty<string>();
        }

        private static readonly string[] NativeUnsupportedControls = {
            "volumetricCloudShapes", "fogHeightFalloff", "alpenglow", "mieHalo",
            "shadowFade", "highlightFade", "puddleRipplePattern",
            "waterBeerLambertDepthWithoutDepthTex", "waterCaustics", "waterGodRays",
            "waterToksvig", "waterFoamAnimation"
        };
        private static readonly string[] NativeUnsupportedWithMist = {
            "volumetricCloudShapes", "fogHeightFalloff", "valleyMist", "alpenglow", "mieHalo",
            "shadowFade", "highlightFade", "puddleRipplePattern",
            "waterBeerLambertDepthWithoutDepthTex", "waterCaustics", "waterGodRays",
            "waterToksvig", "waterFoamAnimation"
        };

        private ResolvedLook _glbLook;
        private AshfoxAtmosphere _projectedLook;
        private float _cloudDensity = 1f, _cloudContrast = 1f;
        public AshfoxNativeLookState CurrentNativeLook { get; private set; }
        private AshfoxAtmosphere Look => _projectedLook ?? Manifest.atmosphere;
        private static AshfoxSdkTuning.Atmosphere Atmo => AshfoxSdkTuning.WORLD_ATMO_TUNING;

        public void ApplyGlbLook(byte[] glb)
        {
            if (!ResolvedCamera.TryReadGlbChunks(glb, out string json, out _, out _))
                throw new InvalidDataException("Invalid look GLB");
            var error = AshfoxWorldWire.GlbLookError(json);
            if (error != null) throw new InvalidDataException(error);
            var look = JsonUtility.FromJson<LookDocument>(json).extras.ashfox.look;
            var projected = look.Project();
            var doc = (Dictionary<string, object>)new AshfoxWorldWire.JsonCursor(json).ReadDocument();
            var lookDoc = (Dictionary<string, object>)((Dictionary<string, object>)((Dictionary<string, object>)doc["extras"])["ashfox"])["look"];
            projected.BindWeatherAndClouds(lookDoc);
            var validationError = projected.Validate();
            if (validationError != null) throw new InvalidDataException(validationError);
            _projectedLook = projected;
            _glbLook = look;
            ActiveTimeStage = look.anchorStage;
            ApplyLookWeather();
            ApplyAtmosphereStage();
        }

        private void ApplyLookWeather()
        {
            var w = Look?.weather;
            _hasWetPuddleTarget = false;
            _wetPuddleTarget = 0f;
            if (w == null)
            {
                _wetRainIntensity = _wetTargetRain = _drops = _dropTarget = 0f;
                _wetSurface = _wetPuddle = _wetRippleRate = 0f;
                return;
            }
            var err = w.Validate();
            if (err != null) throw new InvalidDataException(err);
            _wetRainIntensity = _wetTargetRain = _drops = _dropTarget = w.rain;
            _wetSurface = w.wetness;
            _wetPuddle = w.puddleLevel;
            _wetRippleRate = w.rippleRate;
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
        private static float SrgbToLinear(float v) { float c = Mathf.Clamp01(v); return c <= 0.04045f ? c / 12.92f : Mathf.Pow((c + 0.055f) / 1.055f, 2.4f); }
        private static float LinearToSrgb(float v) { float c = Mathf.Clamp01(v); return c <= 0.0031308f ? c * 12.92f : 1.055f * Mathf.Pow(c, 1f / 2.4f) - 0.055f; }
        private static Color LinearToSrgbColor(Color c) => new Color(LinearToSrgb(c.r), LinearToSrgb(c.g), LinearToSrgb(c.b));
        internal static float Rec709Luminance(float r, float g, float b) => 0.2126f * r + 0.7152f * g + 0.0722f * b;
        internal static Vector3 DecodeSrgbBytesToLinear(float[] rgb) =>
            new Vector3(SrgbToLinear(rgb[0] * (1f / byte.MaxValue)), SrgbToLinear(rgb[1] * (1f / byte.MaxValue)), SrgbToLinear(rgb[2] * (1f / byte.MaxValue)));
        private static Color LinearToNormalizedSrgb(Vector3 lin, out float peak)
        {
            peak = Mathf.Max(lin.x, Mathf.Max(lin.y, lin.z));
            return peak <= 0f ? Color.black : LinearToSrgbColor(new Color(lin.x / peak, lin.y / peak, lin.z / peak));
        }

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

        internal AshfoxNativeLookState EvaluateNativeLook(AshfoxWorldTimeStage st)
        {
            var lookErr = Look?.Validate();
            if (lookErr != null) throw new InvalidDataException(lookErr);
            if (!float.IsFinite(st.fogDensity) || st.fogDensity < 0f)
                throw new InvalidDataException("stage.fogDensity must be finite and non-negative");
            if (!float.IsFinite(st.sunElevationDeg) || !float.IsFinite(st.sunAzimuthDeg))
                throw new InvalidDataException("stage sun angles must be finite");
            float elevation = st.sunElevationDeg;
            float lightEl = elevation >= 0f ? elevation : Mathf.Max(18f, 10f - elevation);
            var sunDir = SolarDirection(st.sunAzimuthDeg, elevation);
            var lightDir = SolarDirection(st.sunAzimuthDeg, lightEl);
            var sunLinColor = Rgb(Look?.sunKeyRgb?.Length == 3 ? Look.sunKeyRgb : Atmo.defaultSunKeyRgb);
            var skyLinColor = Rgb(Look?.skyBounceRgb?.Length == 3 ? Look.skyBounceRgb : Atmo.defaultSkyBounceRgb);
            var sunLin = new Vector3(sunLinColor.r, sunLinColor.g, sunLinColor.b);
            var skyLin = new Vector3(skyLinColor.r, skyLinColor.g, skyLinColor.b);
            var groundLin = DecodeSrgbBytesToLinear(Look?.groundBounceRgb?.Length == 3 ? Look.groundBounceRgb : Atmo.defaultGroundBounceRgb);
            var sunColor = LinearToNormalizedSrgb(sunLin, out float sunIntensity);
            float skyPeak = Mathf.Max(skyLin.x, Mathf.Max(skyLin.y, skyLin.z));
            float groundPeak = Mathf.Max(groundLin.x, Mathf.Max(groundLin.y, groundLin.z));
            float ambientIntensity = Mathf.Max(skyPeak, groundPeak);
            var skyAmbient = ambientIntensity > 0f
                ? LinearToSrgbColor(new Color(skyLin.x / ambientIntensity, skyLin.y / ambientIntensity, skyLin.z / ambientIntensity))
                : Color.black;
            var groundAmbient = ambientIntensity > 0f
                ? LinearToSrgbColor(new Color(groundLin.x / ambientIntensity, groundLin.y / ambientIntensity, groundLin.z / ambientIntensity))
                : Color.black;
            var (zenith, horizon) = ReadAtmosphereSkyColors(st);
            bool hasClouds = Look?.clouds != null;
            float cloudCov = hasClouds ? Look.clouds.coverage : 0f;
            float cloudDen = hasClouds ? (Look.clouds.hasDensity ? Look.clouds.density : Atmo.defaultCloudDensity) : 0f;
            float overcast = hasClouds ? Mathf.Clamp01(cloudCov * Mathf.Clamp01(cloudDen)) : 0f;
            var rayleighHor = Color.Lerp(horizon, zenith, 0.25f);
            var equator = overcast > 0f ? Color.Lerp(rayleighHor, skyAmbient, overcast * 0.45f) : rayleighHor;
            float fogDensity = st.fogDensity * ActiveWeatherFogMultiplier();
            var rawFog = Color.Lerp(ParseHexColor(st.fogColor, horizon), horizon, Atmo.fogHorizonMix);
            float fogLuma = Rec709Luminance(SrgbToLinear(rawFog.r), SrgbToLinear(rawFog.g), SrgbToLinear(rawFog.b));
            var overcastFog = LinearToSrgbColor(new Color(fogLuma, fogLuma, fogLuma));
            var fogColor = overcast > 0f ? Color.Lerp(rawFog, overcastFog, overcast * 0.45f) : rawFog;
            float cosIncidence = Mathf.Max(0f, sunDir.y);
            float directHorLum = Rec709Luminance(sunLin.x, sunLin.y, sunLin.z) * cosIncidence;
            float skyHorLum = Rec709Luminance(skyLin.x, skyLin.y, skyLin.z);
            float ratio = skyHorLum > 0f ? directHorLum / skyHorLum : (directHorLum > 0f ? float.PositiveInfinity : 0f);
            bool hasFloor = Look?.grade != null && Look.grade.hasWetRoughnessFloor;
            float wetFloor = hasFloor ? Look.grade.wetRoughnessFloor : AshfoxWetBinding.DefaultWetRoughnessFloor;
            bool hasMist = Look?.valleyMist != null && Look.valleyMist.density > 0f;
            return new AshfoxNativeLookState {
                stage = st.stage ?? "",
                sunDir = sunDir, lightDir = lightDir,
                sunRotation = Quaternion.LookRotation(-lightDir, Vector3.up),
                sunColor = sunColor, sunLinearRgb = sunLin, sunIntensity = sunIntensity,
                skyColor = skyAmbient, horizonColor = horizon, equatorColor = equator, groundColor = groundAmbient,
                skyLinearRgb = skyLin, groundLinearRgb = groundLin, ambientIntensity = ambientIntensity,
                fogEnabled = fogDensity > 0f, fogColor = fogColor, fogDensity = fogDensity,
                exposureEv = Look != null ? Look.exposureEv : 0f,
                cloudCoverage = cloudCov, cloudDensity = cloudDen, overcastFactor = overcast,
                hasClouds = hasClouds, hasWeather = Look?.weather != null, hasWetRoughnessFloor = hasFloor,
                rain = _wetRainIntensity, wetness = _wetSurface, puddleLevel = _wetPuddle, rippleRate = _wetRippleRate,
                wetRoughnessFloor = wetFloor,
                directHorizontalLuminance = directHorLum, skyHorizontalLuminance = skyHorLum, directToSkyRatio = ratio,
                unsupportedControls = hasMist ? NativeUnsupportedWithMist : NativeUnsupportedControls
            };
        }

        private (Vector3 sunDir, Vector3 lightDir, Color zenith, Color horizon, Color haze, float fogDensity,
            Color ambient, Color tint, float energy, Color key, Color sky, Color ground, float hemiEnergy)
            EvaluateAtmosphereLighting(AshfoxWorldTimeStage st)
        {
            bool night = st.stage == "night";
            float elevation = st.sunElevationDeg;
            float lightEl = elevation >= 0f ? elevation : Mathf.Max(18f, 10f - elevation);
            float day = night ? 0f : Mathf.Clamp01((elevation + 6f) / 24f);
            float warmth = 1f - Mathf.Clamp01((lightEl - 12f) / 42f);
            var sunDir = SolarDirection(st.sunAzimuthDeg, elevation);
            var lightDir = SolarDirection(st.sunAzimuthDeg, lightEl);
            var (zenith, horizon) = ReadAtmosphereSkyColors(st);
            var haze = Color.Lerp(ParseHexColor(st.fogColor, horizon), horizon, Atmo.fogHorizonMix);
            float fogDensity = Mathf.Max(0f, st.fogDensity) * ActiveWeatherFogMultiplier();
            var ambient = Rgb(st.ambientRgb?.Length == 3 ? st.ambientRgb : Atmo.fallbackAmbientRgb);
            var rawKey = Rgb(Look?.sunKeyRgb?.Length == 3 ? Look.sunKeyRgb : Atmo.defaultSunKeyRgb);
            float rawPeak = Mathf.Max(rawKey.r, Mathf.Max(rawKey.g, rawKey.b));
            Color tint, key;
            float energy;
            if (rawPeak <= 0f)
            {
                tint = Color.black; key = Color.black; energy = 0f;
            }
            else
            {
                tint = LinearToSrgbColor(rawKey * (1f / rawPeak));
                tint = Color.Lerp(ParseHexColor(Atmo.sunNightHex, tint),
                    Color.Lerp(tint, ParseHexColor(Atmo.sunWarmHex, tint), warmth * Atmo.sunWarmMix), day);
                if (1f - day > Atmo.nightKeyTintThreshold)
                    tint = Color.Lerp(tint, ParseHexColor(Atmo.nightSkyFillHex, tint), (1f - day) * Atmo.nightKeyTintMix);
                float twilight = night ? 0f : 1f - day, fill = night ? Atmo.nightFillRatio : 1f;
                energy = (Mathf.Lerp(Mathf.Max(Atmo.sunNightMin, Atmo.sunNightBase * rawPeak / Atmo.refSunKeyMax),
                    rawPeak * Atmo.sunKeyScale, day) + Atmo.twilightKeyBoost * twilight) * fill;
                key = tint * (Atmo.skyNightSunScale + (1f - Atmo.skyNightSunScale) * day);
            }
            var skyBounce = LinearToSrgbColor(Rgb(Look?.skyBounceRgb?.Length == 3 ? Look.skyBounceRgb : Atmo.defaultSkyBounceRgb));
            var sky = Color.Lerp(Color.Lerp(zenith, skyBounce, Atmo.hemiSkyBounceMix), Color.white, Atmo.hemiSkyMixWhite);
            sky = Color.Lerp(sky, LinearToSrgbColor(ambient), day * Atmo.hemiDayAmbientMix);
            sky = Color.Lerp(sky, ParseHexColor(Atmo.nightSkyFillHex, sky), (1f - day) * Atmo.nightHemiSkyMix);
            var ground = Color.Lerp(Bytes(Look?.groundBounceRgb?.Length == 3 ? Look.groundBounceRgb : Atmo.defaultGroundBounceRgb),
                haze, Atmo.hemiGroundFogMix);
            var warm = Color.Lerp(ParseHexColor(Atmo.hemiGroundWarmHex, ground), Color.white, Atmo.hemiGroundWarmWhiteMix);
            ground = Color.Lerp(ground, Color.Lerp(ParseHexColor(Atmo.hemiGroundCoolHex, ground), warm, day), day * Atmo.hemiGroundDayMix);
            ground = Color.Lerp(ground, ParseHexColor(Atmo.nightBounceFillHex, ground), (1f - day) * Atmo.nightHemiBounceMix);
            float hemiEnergy = (1f + Atmo.hemiDayBoost * day + (night ? Atmo.nightHemiBoost : Atmo.twilightHemiBoost) * (1f - day)) * (night ? Atmo.nightFillRatio : 1f);
            return (sunDir, lightDir, zenith, horizon, haze, fogDensity, ambient, tint, energy, key, sky, ground, hemiEnergy);
        }
