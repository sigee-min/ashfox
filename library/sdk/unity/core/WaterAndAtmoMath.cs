// Layer 2 Unity core: water elevation grid, water/flora stepping, atmosphere stage lookup, underwater optics, orient-mask packing, and terrain depth validation.
// @ashfox:water-grid-start
        private void EnsureWaterGrid()
        {
            if (_waterGridY != null) return;
            _waterGridW = Math.Max(1, Mathf.CeilToInt(Mathf.Max(4f, Manifest.size) / 4f));
            _waterGridY = new float[_waterGridW * _waterGridW];
            for (int i = 0; i < _waterGridY.Length; i++) _waterGridY[i] = float.NaN;
        }
        private static bool IsLod12Water(Renderer r) =>
            AshfoxWorldBatch.IsUnderLodTier(r.transform, null, 1) ||
            AshfoxWorldBatch.IsUnderLodTier(r.transform, null, 2);
        private void MarkWaterCell(int gx, int gz, float y)
        {
            if (gx < 0 || gx >= _waterGridW || gz < 0 || gz >= _waterGridW) return;
            int idx = gz * _waterGridW + gx;
            if (float.IsNaN(_waterGridY[idx]) || y > _waterGridY[idx]) _waterGridY[idx] = y;
            _hasWaterGridData = true;
        }
        private static bool PointInTri2D(float px, float pz, Vector3 a, Vector3 b, Vector3 c)
        {
            float d0 = (px - b.x) * (a.z - b.z) - (a.x - b.x) * (pz - b.z);
            float d1 = (px - c.x) * (b.z - c.z) - (b.x - c.x) * (pz - c.z);
            float d2 = (px - a.x) * (c.z - a.z) - (c.x - a.x) * (pz - a.z);
            return !((d0 < -1e-4f || d1 < -1e-4f || d2 < -1e-4f) && (d0 > 1e-4f || d1 > 1e-4f || d2 > 1e-4f));
        }
        private void StampWaterMeshToGrid(Renderer r)
        {
            if (IsLod12Water(r)) return;
            var mf = r.GetComponent<MeshFilter>();
            var mesh = mf != null ? mf.sharedMesh : null;
            if (mesh == null || !mesh.isReadable) return;
            EnsureWaterGrid();
            float half = Mathf.Max(4f, Manifest.size) * 0.5f;
            var ltw = r.transform.localToWorldMatrix;
            var verts = mesh.vertices;
            var tris = mesh.triangles;
            for (int t = 0; t + 2 < tris.Length; t += 3)
            {
                Vector3 v0 = ltw.MultiplyPoint3x4(verts[tris[t]]);
                Vector3 v1 = ltw.MultiplyPoint3x4(verts[tris[t + 1]]);
                Vector3 v2 = ltw.MultiplyPoint3x4(verts[tris[t + 2]]);
                Vector3 n = Vector3.Cross(v1 - v0, v2 - v0);
                float nMag = n.magnitude;
                if (nMag < 1e-6f || Mathf.Abs(n.y) < 0.75f * nMag) continue;
                float y = (v0.y + v1.y + v2.y) / 3f;
                int x0 = Mathf.Clamp(Mathf.FloorToInt((Mathf.Min(v0.x, Mathf.Min(v1.x, v2.x)) + half) / 4f), 0, _waterGridW - 1);
                int x1 = Mathf.Clamp(Mathf.FloorToInt((Mathf.Max(v0.x, Mathf.Max(v1.x, v2.x)) + half) / 4f), 0, _waterGridW - 1);
                int z0 = Mathf.Clamp(Mathf.FloorToInt((Mathf.Min(v0.z, Mathf.Min(v1.z, v2.z)) + half) / 4f), 0, _waterGridW - 1);
                int z1 = Mathf.Clamp(Mathf.FloorToInt((Mathf.Max(v0.z, Mathf.Max(v1.z, v2.z)) + half) / 4f), 0, _waterGridW - 1);
                if (x1 - x0 <= 2 && z1 - z0 <= 2)
                {
                    for (int gz = z0; gz <= z1; gz++)
                        for (int gx = x0; gx <= x1; gx++) MarkWaterCell(gx, gz, y);
                    continue;
                }
                MarkWaterCell(Mathf.FloorToInt((v0.x + half) / 4f), Mathf.FloorToInt((v0.z + half) / 4f), y);
                MarkWaterCell(Mathf.FloorToInt((v1.x + half) / 4f), Mathf.FloorToInt((v1.z + half) / 4f), y);
                MarkWaterCell(Mathf.FloorToInt((v2.x + half) / 4f), Mathf.FloorToInt((v2.z + half) / 4f), y);
                for (int gz = z0; gz <= z1; gz++)
                {
                    float pz = -half + (gz + 0.5f) * 4f;
                    for (int gx = x0; gx <= x1; gx++)
                        if (PointInTri2D(-half + (gx + 0.5f) * 4f, pz, v0, v1, v2)) MarkWaterCell(gx, gz, y);
                }
            }
        }
        public float ResolveWaterYAt(Vector3 worldPos)
        {
            if (!_hasWaterGridData || _waterGridY == null || _waterGridW <= 0) return _waterPlaneY;
            float half = Mathf.Max(4f, Manifest.size) * 0.5f;
            int cx = Mathf.Clamp(Mathf.FloorToInt((worldPos.x + half) / 4f), 0, _waterGridW - 1);
            int cz = Mathf.Clamp(Mathf.FloorToInt((worldPos.z + half) / 4f), 0, _waterGridW - 1);
            float direct = _waterGridY[cz * _waterGridW + cx];
            if (!float.IsNaN(direct)) return direct;
            float best = float.NaN; float bestDistSq = float.MaxValue;
            int x0 = Math.Max(0, cx - 2); int x1 = Math.Min(_waterGridW - 1, cx + 2);
            int z0 = Math.Max(0, cz - 2); int z1 = Math.Min(_waterGridW - 1, cz + 2);
            for (int gz = z0; gz <= z1; gz++)
                for (int gx = x0; gx <= x1; gx++)
                {
                    float y = _waterGridY[gz * _waterGridW + gx];
                    if (float.IsNaN(y)) continue;
                    float dx = (gx - cx) * 4f; float dz = (gz - cz) * 4f;
                    float d2 = dx * dx + dz * dz;
                    if (d2 < bestDistSq) { bestDistSq = d2; best = y; }
                }
            return float.IsNaN(best) ? _waterPlaneY : best;
        }
// @ashfox:water-grid-end

// @ashfox:water-and-atmo-start
        private static bool IsWaterRenderer(Renderer r) => r != null && (AshfoxWorldBatch.IsUnderRole(r.transform, null, "water") || (r.sharedMaterial != null && AshfoxWorldBatch.IsWaterMaterialName(r.sharedMaterial.name)));
        private void ApplyWaterMaterialCached(Material mat)
        {
            if (mat == null) return;
            if (_waterMatSet.Add(mat)) _waterMaterials.Add(mat);
            ApplyWaterAtmosphere(mat);
            for (int i = _waterRenderers.Count - 1; i >= 0; i--)
            {
                var r = _waterRenderers[i];
                if (r == null) { _waterRenderers.RemoveAt(i); continue; }
                r.sharedMaterial = mat;
            }
        }
        public void SetWaterMaterial(Material mat) { _waterMaterial = mat; ApplyWaterMaterialCached(mat); }
        public void UpdateWater(float dt, float speed = AshfoxSdkTuning.DefaultWaterAnimSpeed)
        {
            if (_disposed || dt <= 0f) return;
            _waterTime += dt;
            float shift = Mathf.Repeat(_waterTime * speed, 1f);
            var off = new Vector2(0f, shift);
            PushWaterTime(_waterTime, off);
        }
        private static bool IsFloraRenderer(Renderer r) => r != null && (AshfoxWorldBatch.IsUnderRole(r.transform, null, "flora_ground") || AshfoxWorldBatch.IsUnderRole(r.transform, null, "leaf_shell") || (r.sharedMaterial != null && AshfoxWorldBatch.IsFloraMaterialName(r.sharedMaterial.name)));
        public void UpdateFlora(float dt)
        {
            if (_disposed || dt <= 0f) return;
            _floraTime += dt;
            PushFloraTime(_floraTime);
        }
        public AshfoxWorldTimeStage SetTimeStage(string stage)
        {
            if (Manifest.worldState?.timeStages == null) return null;
            foreach (var s in Manifest.worldState.timeStages) if (s.stage == stage) { ActiveTimeStage = stage; ApplyAtmosphereStage(); return s; }
            return null;
        }
        public AshfoxWorldWeatherPreset SetWeather(string preset)
        {
            if (Manifest.worldState?.weatherPresets == null) return null;
            foreach (var w in Manifest.worldState.weatherPresets) if (w.preset == preset)
            {
                ActiveWeather = preset;
                _wetTargetRain = preset == "rain" ? Mathf.Clamp01(w.precipIntensity > 0f ? w.precipIntensity : 1f) : 0f;
                ApplyAtmosphereStage();
                PushWetnessGlobals();
                return w;
            }
            return null;
        }
        private static float WetReflectionTierIndex(string tier) => tier == "off" ? 0f : (tier == "ssr" ? 2f : 1f);
        private static float WetApproachMoving(float y0, float g0, float g1, float dt, float timeSec)
        {
            float decay = Mathf.Exp(-dt / timeSec);
            float lag = ((g1 - g0) * timeSec * (1f - decay)) / dt;
            return g1 + (y0 - g0) * decay - lag;
        }
        private static float WetApproachAsym(float y0, float g0, float g1, float dt, float riseSec, float fallSec) =>
            WetApproachMoving(y0, g0, g1, dt, (g0 + g1) * 0.5f > y0 ? riseSec : fallSec);
        private static float WetPuddleTarget(float wetness) =>
            (Mathf.Max(0f, wetness - AshfoxSdkTuning.WetPuddleThreshold) / (1f - AshfoxSdkTuning.WetPuddleThreshold)) * AshfoxSdkTuning.WetPuddleMaxCoverage;
        private static float WetAdvancePuddles(float p0, float w0, float w1, float dt)
        {
            bool crosses = (w0 - AshfoxSdkTuning.WetPuddleThreshold) * (w1 - AshfoxSdkTuning.WetPuddleThreshold) < 0f;
            if (!crosses) return WetApproachAsym(p0, WetPuddleTarget(w0), WetPuddleTarget(w1), dt, AshfoxSdkTuning.WetPuddleFillSec, AshfoxSdkTuning.WetPuddleDrainSec);
            float split = (dt * (AshfoxSdkTuning.WetPuddleThreshold - w0)) / (w1 - w0);
            float mid = split > 0f ? WetApproachAsym(p0, WetPuddleTarget(w0), WetPuddleTarget(AshfoxSdkTuning.WetPuddleThreshold), split, AshfoxSdkTuning.WetPuddleFillSec, AshfoxSdkTuning.WetPuddleDrainSec) : p0;
            return dt - split > 0f ? WetApproachAsym(mid, WetPuddleTarget(AshfoxSdkTuning.WetPuddleThreshold), WetPuddleTarget(w1), dt - split, AshfoxSdkTuning.WetPuddleFillSec, AshfoxSdkTuning.WetPuddleDrainSec) : mid;
        }
        public AshfoxWetnessState GetWetness() => new AshfoxWetnessState
        {
            rainIntensity = _wetRainIntensity,
            surfaceWetness = _wetSurface,
            puddleCoverage = _wetPuddle,
            reflectionTier = _wetReflectionTier,
        };
        public AshfoxWetnessState SetWetness(float? rainIntensity = null, float? surfaceWetness = null, float? puddleCoverage = null, string reflectionTier = null)
        {
            if (rainIntensity.HasValue && !float.IsNaN(rainIntensity.Value) && !float.IsInfinity(rainIntensity.Value))
            {
                _wetRainIntensity = Mathf.Clamp01(rainIntensity.Value);
                _wetTargetRain = _wetRainIntensity;
            }
            if (surfaceWetness.HasValue && !float.IsNaN(surfaceWetness.Value) && !float.IsInfinity(surfaceWetness.Value)) _wetSurface = Mathf.Clamp01(surfaceWetness.Value);
            if (puddleCoverage.HasValue && !float.IsNaN(puddleCoverage.Value) && !float.IsInfinity(puddleCoverage.Value)) _wetPuddle = Mathf.Clamp01(puddleCoverage.Value);
            if (reflectionTier == "off" || reflectionTier == "puddle_env" || reflectionTier == "ssr") _wetReflectionTier = reflectionTier;
            PushWetnessGlobals();
            return GetWetness();
        }
        public AshfoxWetnessState UpdateWetness(float dt)
        {
            if (_disposed || dt <= 0f || float.IsNaN(dt) || float.IsInfinity(dt)) return GetWetness();
            int steps = Math.Min(2048, Math.Max(1, Mathf.CeilToInt(dt / 0.25f)));
            float h = dt / steps;
            float r0 = _wetRainIntensity;
            float wetness = _wetSurface;
            float puddles = _wetPuddle;
            for (int i = 0; i < steps; i++)
            {
                float w0 = wetness;
                float ra = _wetTargetRain + (r0 - _wetTargetRain) * Mathf.Exp(-(i * h) / AshfoxSdkTuning.WetRainRampSec);
                float rb = _wetTargetRain + (r0 - _wetTargetRain) * Mathf.Exp(-((i + 1) * h) / AshfoxSdkTuning.WetRainRampSec);
                wetness = WetApproachAsym(w0, Mathf.Min(1f, ra / AshfoxSdkTuning.WetSaturationRain), Mathf.Min(1f, rb / AshfoxSdkTuning.WetSaturationRain), h, AshfoxSdkTuning.WetWettingSec, AshfoxSdkTuning.WetDryingSec);
                puddles = WetAdvancePuddles(puddles, w0, wetness, h);
            }
            _wetRainIntensity = Mathf.Clamp01(_wetTargetRain + (r0 - _wetTargetRain) * Mathf.Exp(-dt / AshfoxSdkTuning.WetRainRampSec));
            _wetSurface = Mathf.Clamp01(wetness);
            _wetPuddle = Mathf.Clamp01(puddles);
            if (_wetRainIntensity > 0f || _wetSurface > 0f) _wetRippleTime = Mathf.Repeat(_wetRippleTime + dt, 3600f);
            PushWetnessGlobals();
            return GetWetness();
        }
        private static Color ParseHexColor(string hex, Color fallback) => !string.IsNullOrEmpty(hex) && ColorUtility.TryParseHtmlString(hex, out var c) ? c : fallback;
        private AshfoxWorldTimeStage ResolveActiveTimeStage()
        {
            var list = Manifest.worldState?.timeStages;
            if (list == null || list.Length == 0) return new AshfoxWorldTimeStage { stage = "noon", sunElevationDeg = AshfoxSdkTuning.FallbackSunElevationDeg, sunAzimuthDeg = AshfoxSdkTuning.FallbackSunAzimuthDeg, skyColor = AshfoxSdkTuning.FallbackSkyColor, horizonColor = AshfoxSdkTuning.FallbackHorizonColor, fogColor = AshfoxSdkTuning.FallbackFogColor, fogDensity = AshfoxSdkTuning.FallbackFogDensity };
            foreach (var s in list) if (s.stage == ActiveTimeStage) return s;
            foreach (var s in list) if (s.stage == Manifest.worldState.defaultStage) return s;
            foreach (var s in list) if (s.stage == "noon") return s;
            return list[0];
        }
        private float ActiveWeatherFogMultiplier()
        {
            var list = Manifest.worldState?.weatherPresets;
            if (list != null) foreach (var w in list) if (w.preset == ActiveWeather) return Mathf.Max(0.1f, w.fogMultiplier);
            return 1f;
        }
        public void UpdateAtmosphere(float dt)
        {
            if (_disposed || dt <= 0f) return;
            _skyTime += dt;
            PushSkyTime(_skyTime);
            UpdateWetness(dt);
        }
        public float UpdateUnderwaterOptics(Camera mainCam, float waterY = float.NaN)
        {
            if (!float.IsNaN(waterY)) _waterPlaneY = waterY;
            if (mainCam == null) return 0f;
            float t = Mathf.Clamp01((_waterPlaneY + 0.08f - mainCam.transform.position.y) / 0.20f);
            float uw = t * t * (3f - 2f * t);
            PushWaterFloat("_WaterPlaneY", _waterPlaneY);
            PushWaterFloat("_UnderwaterFactor", uw);
            ApplyUnderwaterOptics(uw);
            return uw;
        }
        private bool HasVisibleWaterInFrustum(Camera mainCam)
        {
            if (Root == null || _waterRenderers.Count == 0) return false;
            var planes = GeometryUtility.CalculateFrustumPlanes(mainCam);
            for (int i = _waterRenderers.Count - 1; i >= 0; i--)
            {
                var r = _waterRenderers[i];
                if (r == null) { _waterRenderers.RemoveAt(i); continue; }
                if (r.enabled && r.gameObject.activeInHierarchy && GeometryUtility.TestPlanesAABB(planes, r.bounds)) return true;
            }
            return false;
        }
        private static void PackOrientMaskBits(float[] orientMask, out int lo, out int hi)
        {
            uint uLo = 0u; uint uHi = 0u;
            if (orientMask != null)
            {
                int n = Math.Min(64, orientMask.Length);
                for (int i = 0; i < n; i++)
                {
                    if (orientMask[i] <= 0.5f) continue;
                    if (i < 32) uLo |= (1u << i);
                    else uHi |= (1u << (i - 32));
                }
            }
            lo = unchecked((int)uLo);
            hi = unchecked((int)uHi);
        }
        [Serializable] private sealed class TerrainArrayMetadata
        {
            public int layerCount;
            public float[] pomDepthM;
        }

        public IReadOnlyList<float> TerrainReliefDepthsM { get; private set; } = Array.Empty<float>();

        private static IReadOnlyList<float> ReadTerrainDepths(string terrainArrayJson, int layerCount)
        {
            var meta = JsonUtility.FromJson<TerrainArrayMetadata>(terrainArrayJson);
            if (meta?.pomDepthM == null || layerCount <= 0 || meta.layerCount != layerCount || meta.pomDepthM.Length != layerCount ||
                Array.Exists(meta.pomDepthM, d => !(d > 0f) || float.IsInfinity(d)))
                throw new InvalidDataException("Invalid terrain layer relief depths");
            return Array.AsReadOnly(meta.pomDepthM);
        }

        public void BindTerrainAtlases(string terrainArrayJson, Texture2D baseAtlas, Texture2D ormhAtlas, Texture2D normAtlas, int cols, int rows, int tilePx, int layerCount, float[] orientMask = null, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            TerrainReliefDepthsM = ReadTerrainDepths(terrainArrayJson, layerCount);
            if (_sharedBaseArr == null && baseAtlas != null) _sharedBaseArr = BuildTerrainTexture2DArray(baseAtlas, cols, rows, tilePx, layerCount, false);
            if (_sharedOrmhArr == null && ormhAtlas != null) _sharedOrmhArr = BuildTerrainTexture2DArray(ormhAtlas, cols, rows, tilePx, layerCount, true);
            if (_sharedNormArr == null && normAtlas != null) _sharedNormArr = BuildTerrainTexture2DArray(normAtlas, cols, rows, tilePx, layerCount, true);
            if (_sharedBaseArr == null) return;
            PushGlobalFloat("_AshfoxPomEnable", 1f);
            foreach (var m in _terrainArrayMatSet) ApplyTerrainArraysToMaterial(m, _sharedBaseArr, _sharedOrmhArr, _sharedNormArr, orientMask, scale, fadeEnd);
        }
// @ashfox:water-and-atmo-end
