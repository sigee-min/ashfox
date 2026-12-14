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
            public AshfoxBloom bloom;
            public float exposureEv, nightEmissiveGain;
            public float[] blockLightRgb;

            public AshfoxAtmosphere Project() => new AshfoxAtmosphere {
                sunElevationDeg = sun.elevationDeg, sunAzimuthDeg = sun.azimuthDeg,
                sunKeyRgb = sun.keyRgb, skyBounceRgb = bounce.skyRgb, groundBounceRgb = bounce.groundRgb,
                fogColor = fog.color, fogDensity = fog.density, fogHeightFalloff = fog.heightFalloff,
                clouds = clouds, alpenglow = sky.alpenglow, mieHalo = sky.mieHalo,
                exposureEv = exposureEv, grade = grade, bloom = bloom, blockLightRgb = blockLightRgb,
                nightEmissiveGain = nightEmissiveGain
            };
        }

        private ResolvedLook _glbLook;
        private AshfoxAtmosphere _projectedLook;
        private AshfoxAtmosphere Look => _projectedLook ?? Manifest.atmosphere;
        private static AshfoxSdkTuning.Atmosphere Atmo => AshfoxSdkTuning.WORLD_ATMO_TUNING;

        public void ApplyGlbLook(byte[] glb)
        {
            if (glb == null || glb.Length < 20 || BitConverter.ToUInt32(glb, 0) != 0x46546C67u ||
                BitConverter.ToUInt32(glb, 16) != 0x4E4F534Au || BitConverter.ToUInt32(glb, 12) > glb.Length - 20)
                throw new InvalidDataException("Invalid look GLB");
            var json = Encoding.UTF8.GetString(glb, 20, BitConverter.ToInt32(glb, 12));
            var error = AshfoxWorldWire.GlbLookError(json);
            if (error != null) throw new InvalidDataException(error);
            var look = JsonUtility.FromJson<LookDocument>(json).extras.ashfox.look;
            _projectedLook = look.Project();
            _glbLook = look;
            ActiveTimeStage = look.anchorStage;
            ApplyAtmosphereStage();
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
