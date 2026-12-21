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
        private void RebuildWaterGrid()
        {
            _hasWaterGridData = false;
            _waterPlaneY = 0f;
            if (_waterGridY != null)
                for (int i = 0; i < _waterGridY.Length; i++) _waterGridY[i] = float.NaN;
            for (int i = _waterRenderers.Count - 1; i >= 0; i--)
            {
                var r = _waterRenderers[i];
                if (r == null) { _waterRenderers.RemoveAt(i); continue; }
                if (AshfoxWorldBatch.IsUnderRole(r.transform, null, "horizon")) continue;
                StampWaterMeshToGrid(r);
            }
            if (!_hasWaterGridData)
            {
                _waterGridY = null;
                _waterGridW = 0;
            }
            RebuildShoreMapTexture();
        }
        public float SampleWaterCellY(Vector3 worldPos)
        {
            if (!_hasWaterGridData || _waterGridY == null || _waterGridW <= 0) return float.NaN;
            float half = Mathf.Max(4f, Manifest.size) * 0.5f;
            int gx = Mathf.FloorToInt((worldPos.x + half) / 4f);
            int gz = Mathf.FloorToInt((worldPos.z + half) / 4f);
            if (gx < 0 || gx >= _waterGridW || gz < 0 || gz >= _waterGridW) return float.NaN;
            return _waterGridY[gz * _waterGridW + gx];
        }
        private float SampleWaterGridY(Vector3 worldPos)
        {
            if (!_hasWaterGridData || _waterGridY == null || _waterGridW <= 0) return float.NaN;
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
            return best;
        }
        public float ResolveWaterYAt(Vector3 worldPos)
        {
            float y = SampleWaterGridY(worldPos);
            return float.IsNaN(y) ? _waterPlaneY : y;
        }
        private void ClearShoreMap()
        {
            if (_shoreTex != null) { UnityEngine.Object.Destroy(_shoreTex); _shoreTex = null; }
            _shoreBounds = Vector4.zero;
            _shoreRange = new Vector4(0f, 1f, 0f, 0f);
            PushShoreGlobals();
        }
        private void RebuildShoreMapTexture()
        {
            if (!_hasWaterGridData || _waterGridY == null || _waterGridW <= 0) { ClearShoreMap(); return; }
            int w = _waterGridW;
            float minH = float.PositiveInfinity, maxH = float.NegativeInfinity;
            for (int i = 0; i < w * w; i++)
            {
                float wy = _waterGridY[i];
                if (float.IsNaN(wy)) continue;
                if (wy < minH) minH = wy;
                if (wy > maxH) maxH = wy;
            }
            if (float.IsInfinity(minH)) { ClearShoreMap(); return; }
            minH -= 1f; maxH += 1f;
            float spanH = Mathf.Max(1f, maxH - minH);
            if (_shoreTex == null || _shoreTex.width != w || _shoreTex.height != w)
            {
                if (_shoreTex != null) UnityEngine.Object.Destroy(_shoreTex);
                _shoreTex = new Texture2D(w, w, TextureFormat.RGBA32, false, true)
                {
                    name = "AshfoxShoreMap",
                    filterMode = FilterMode.Point,
                    wrapMode = TextureWrapMode.Clamp,
                };
            }
            var pixels = new Color32[w * w];
            int[] dx = { -1, 1, 0, 0, -1, 1, -1, 1 };
            int[] dz = { 0, 0, -1, 1, -1, -1, 1, 1 };
            float[] dw = { 1f, 1f, 1f, 1f, 0.72f, 0.72f, 0.72f, 0.72f };
            for (int gz = 0; gz < w; gz++)
            {
                for (int gx = 0; gx < w; gx++)
                {
                    int idx = gz * w + gx;
                    float wy = _waterGridY[idx];
                    float prox = 0f;
                    if (!float.IsNaN(wy)) prox = 1f;
                    else
                    {
                        wy = float.NegativeInfinity;
                        for (int k = 0; k < 8; k++)
                        {
                            int nx = gx + dx[k], nz = gz + dz[k];
                            if (nx < 0 || nx >= w || nz < 0 || nz >= w) continue;
                            float nw = _waterGridY[nz * w + nx];
                            if (float.IsNaN(nw)) continue;
                            if (dw[k] > prox || (dw[k] == prox && nw > wy)) { prox = dw[k]; wy = nw; }
                        }
                    }
                    byte r = 0, g = 0, b = 0;
                    if (prox > 0f && !float.IsInfinity(wy))
                    {
                        int q = Mathf.Clamp(Mathf.RoundToInt(Mathf.Clamp01((wy - minH) / spanH) * 65535f), 0, 65535);
                        r = (byte)((q >> 8) & 0xFF);
                        g = (byte)(q & 0xFF);
                        b = (byte)Mathf.Clamp(Mathf.RoundToInt(prox * 255f), 0, 255);
                    }
                    pixels[idx] = new Color32(r, g, b, 255);
                }
            }
            _shoreTex.SetPixels32(pixels);
            _shoreTex.Apply(false, false);
            float half = Mathf.Max(4f, Manifest.size) * 0.5f;
            float invSpan = 1f / Mathf.Max(1e-4f, w * 4f);
            _shoreBounds = new Vector4(-half, -half, invSpan, invSpan);
            _shoreRange = new Vector4(minH, spanH, 1f, 0f);
            PushShoreGlobals();
        }
        private AshfoxShelterGrid ShelterGrid(int cx, int cz)
        {
            if (!_shelterGrids.TryGetValue((cx, cz), out var grid))
            {
                var boxes = FindChunkMeta(cx, cz)?.boxColliders;
                var colliders = new List<(float[] min, float[] max, string kind)>();
                if (boxes != null) foreach (var box in boxes) if (box != null) colliders.Add((box.min, box.max, box.kind));
                grid = AshfoxWetBinding.Build(colliders);
                _shelterGrids[(cx, cz)] = grid;
            }
            return grid;
        }
        public float QueryWetExposureAt(Vector3 worldPos)
        {
            worldPos = Root.transform.InverseTransformPoint(worldPos);
            float wx = AshfoxGltfSpace.ToGltfX(worldPos.x);
            float wy = worldPos.y;
            float wz = worldPos.z;
            float half = Manifest.size * 0.5f;
            int cx = Mathf.FloorToInt((wx + half) / Manifest.chunkSize);
            int cz = Mathf.FloorToInt((wz + half) / Manifest.chunkSize);
            if (!_chunks.TryGetValue((cx, cz), out var entry)) return 1f;
            if (entry.sub != null && entry.sub.subRes > 0)
            {
                float ox = -half + cx * Manifest.chunkSize, oz = -half + cz * Manifest.chunkSize;
                int lx = Mathf.Clamp(Mathf.FloorToInt(((wx - ox) / Manifest.chunkSize) * entry.sub.subRes), 0, entry.sub.subRes - 1);
                int lz = Mathf.Clamp(Mathf.FloorToInt(((wz - oz) / Manifest.chunkSize) * entry.sub.subRes), 0, entry.sub.subRes - 1);
                if (entry.sub.byCell.TryGetValue(lz * entry.sub.subRes + lx, out var spans))
                    for (int i = 0; i < spans.Count; i++)
                        if (wy >= spans[i].floorY - 0.8f && wy <= spans[i].ceilingY + 0.35f) return 0f;
            }
            return AshfoxWetBinding.RoofExposure(ShelterGrid(cx, cz), wx, wy, wz,
                (x, z) => ShelterGrid(Mathf.FloorToInt((x + half) / Manifest.chunkSize), Mathf.FloorToInt((z + half) / Manifest.chunkSize)));
        }
// @ashfox:water-grid-end

// @ashfox:water-and-atmo-start
        private static bool IsWaterRenderer(Renderer r) => r != null && (r.GetComponent<AshfoxNodeMeta>()?.waterBodies != null || AshfoxWorldBatch.IsUnderRole(r.transform, null, "water") || (r.sharedMaterial != null && AshfoxWorldBatch.IsWaterMaterialName(r.sharedMaterial.name)));
        private void ApplyWaterMaterialCached(Material mat)
        {
            if (mat == null) return;
            if (_waterMatSet.Add(mat)) _waterMaterials.Add(mat);
            ApplyWaterAtmosphere(mat);
            for (int i = _waterRenderers.Count - 1; i >= 0; i--)
            {
                var r = _waterRenderers[i];
                if (r == null) { _waterRenderers.RemoveAt(i); continue; }
                BindWaterRendererMaterials(r);
            }
        }
        public void SetWaterMaterial(Material mat) { _waterMaterial = mat; ApplyWaterMaterialCached(mat); }
        public void UpdateWater(float dt, float speed = AshfoxSdkTuning.DefaultWaterAnimSpeed)
        {
            if (_disposed || dt <= 0f) return;
            _waterTime += dt;
            float shift = Mathf.Repeat(_waterTime * speed, 1f);
            var off = new Vector2(0f, shift);
            PushWaterTime(_waterTime * Manifest.waterFlowSpeed, off);
        }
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
                SelectPrecipitation(w);
                ApplyAtmosphereStage();
                return w;
            }
            return null;
        }
        private static float WetApproachAsym(float y0, float g0, float g1, float dt, float riseSec, float fallSec)
        {
            float timeSec = (g0 + g1) * 0.5f > y0 ? riseSec : fallSec;
            float decay = Mathf.Exp(-dt / timeSec);
            return g1 + (y0 - g0) * decay - ((g1 - g0) * timeSec * (1f - decay)) / dt;
        }
        private static float WetPuddleStep(float p0, float wa, float wb, float dt)
        {
            if (dt <= 0f) return p0;
            float invSpan = AshfoxSdkTuning.WetPuddleMaxCoverage / (1f - AshfoxSdkTuning.WetPuddleThreshold);
            return WetApproachAsym(p0, Mathf.Max(0f, wa - AshfoxSdkTuning.WetPuddleThreshold) * invSpan,
                Mathf.Max(0f, wb - AshfoxSdkTuning.WetPuddleThreshold) * invSpan, dt,
                AshfoxSdkTuning.WetPuddleFillSec, AshfoxSdkTuning.WetPuddleDrainSec);
        }
        public AshfoxWetnessState GetWetness() => new AshfoxWetnessState
        {
            rainIntensity = _wetRainIntensity,
            surfaceWetness = _wetSurface,
            puddleCoverage = _wetPuddle,
        };
        public AshfoxWetnessState SetWetness(float? rainIntensity = null, float? surfaceWetness = null, float? puddleCoverage = null, float? rippleRate = null)
        {
            if (rainIntensity.HasValue && float.IsFinite(rainIntensity.Value))
            {
                _wetRainIntensity = Mathf.Clamp01(rainIntensity.Value);
                _drops = _dropTarget = _wetTargetRain = _wetRainIntensity;
            }
            if (surfaceWetness.HasValue && float.IsFinite(surfaceWetness.Value)) _wetSurface = Mathf.Clamp01(surfaceWetness.Value);
            if (puddleCoverage.HasValue && float.IsFinite(puddleCoverage.Value)) _wetPuddle = Mathf.Clamp01(puddleCoverage.Value);
            if (rippleRate.HasValue && float.IsFinite(rippleRate.Value)) _wetRippleRate = Mathf.Max(0f, rippleRate.Value);
            else if (rainIntensity.HasValue && float.IsFinite(rainIntensity.Value))
                _wetRippleRate = _wetRainIntensity > 0f && Responses.TryGetValue("rain", out var rp) ? rp.rippleRate : 0f;
            PushWetnessGlobals();
            return GetWetness();
        }
        public AshfoxWetnessState UpdateWetness(float dt)
        {
            if (_disposed || dt <= 0f || !float.IsFinite(dt)) return GetWetness();
            int steps = Math.Min(2048, Math.Max(1, Mathf.CeilToInt(dt / 0.25f)));
            float h = dt / steps;
            float decay = Mathf.Exp(-dt / AshfoxSdkTuning.WetRainRampSec);
            _drops = _dropTarget + (_drops - _dropTarget) * decay;
            float prevR = _wetRainIntensity, prevW = _wetSurface, prevP = _wetPuddle, prevT = _wetRippleTime;
            float wetness = prevW;
            float puddles = _hasWetPuddleTarget
                ? WetApproachAsym(prevP, _wetPuddleTarget, _wetPuddleTarget, dt, AshfoxSdkTuning.WetPuddleFillSec, AshfoxSdkTuning.WetPuddleDrainSec)
                : prevP;
            float thresh = AshfoxSdkTuning.WetPuddleThreshold;
            for (int i = 0; i < steps; i++)
            {
                float w0 = wetness;
                float ra = _wetTargetRain + (prevR - _wetTargetRain) * Mathf.Exp(-(i * h) / AshfoxSdkTuning.WetRainRampSec);
                float rb = _wetTargetRain + (prevR - _wetTargetRain) * Mathf.Exp(-((i + 1) * h) / AshfoxSdkTuning.WetRainRampSec);
                wetness = WetApproachAsym(w0, Mathf.Min(1f, ra / AshfoxSdkTuning.WetSaturationRain), Mathf.Min(1f, rb / AshfoxSdkTuning.WetSaturationRain), h, AshfoxSdkTuning.WetWettingSec, AshfoxSdkTuning.WetDryingSec);
                if (!_hasWetPuddleTarget)
                {
                    if ((w0 - thresh) * (wetness - thresh) >= 0f) puddles = WetPuddleStep(puddles, w0, wetness, h);
                    else { float split = (h * (thresh - w0)) / (wetness - w0); puddles = WetPuddleStep(WetPuddleStep(puddles, w0, thresh, split), thresh, wetness, h - split); }
                }
            }
            _wetRainIntensity = Mathf.Clamp01(_wetTargetRain + (prevR - _wetTargetRain) * decay);
            _wetSurface = Mathf.Clamp01(wetness);
            _wetPuddle = Mathf.Clamp01(puddles);
            if (_wetRippleRate > 0f && (_wetRainIntensity > 0f || _wetSurface > 0f)) _wetRippleTime = Mathf.Repeat(_wetRippleTime + dt, 3600f);
            if (_wetRainIntensity != prevR || _wetSurface != prevW || _wetPuddle != prevP || _wetRippleTime != prevT) PushWetnessGlobals();
            return GetWetness();
        }
        private static Color ParseHexColor(string hex, Color fallback) => !string.IsNullOrEmpty(hex) && ColorUtility.TryParseHtmlString(hex, out var c) ? c : fallback;
        private AshfoxWorldTimeStage ResolveActiveTimeStage()
        {
            var list = Manifest.worldState?.timeStages;
            if (list == null || list.Length == 0 || (_glbLook != null && ActiveTimeStage == _glbLook.anchorStage)) return AnchorStage();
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
            if (_disposed || dt <= 0f || !float.IsFinite(dt)) return;
            _ambientTime += dt;
            UpdateWetness(dt);
        }
        public float UpdateUnderwaterOptics(Camera mainCam, float waterY = float.NaN)
        {
            if (float.IsNaN(waterY) && mainCam != null) waterY = SampleWaterCellY(mainCam.transform.position);
            if (!float.IsNaN(waterY)) _waterPlaneY = waterY;
            if (mainCam == null) return 0f;
            float uw = 0f;
            if (!float.IsNaN(waterY))
            {
                float t = Mathf.Clamp01((waterY + 0.08f - mainCam.transform.position.y) / 0.20f);
                uw = t * t * (3f - 2f * t);
            }
            PushWaterFloat("_UnderwaterFactor", uw, mainCam);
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
        private SurfaceAtlas _terrainAtlas;
        private static readonly string[] SurfaceIds = { /* @ashfox:surface-ids */ };
        private static readonly string[] Climates = { /* @ashfox:climates */ };
        private void BindSurfaceQuality(Material m)
        {
            m.SetVector("surfaceGates", new Vector4(_tier.surfaceBevel ? 1 : 0, _tier.surfaceBorders ? 1 : 0,
                _tier.surfaceWeathering ? 1 : 0, _tier.surfaceVariation ? 1 : 0));
            m.SetVector("surfaceQuality", new Vector4(_tier.surfaceDetailFadeM, _tier.surfaceClearcoat ? 1 : 0, 0, 0));
        }
        private void BindSurface(Material m, SurfaceAtlas atlas)
        {
            if (atlas?.layers == null || atlas.layers.Length == 0) return;
            int count = atlas.layers.Length;
            if (count > 256 || (atlas.surfaceRects != null && atlas.surfaceRects.Length != 4 * count))
                throw new InvalidDataException("Invalid surface atlas");
            var layers = new Vector4[256];
            var rects = new Vector4[256];
            for (int i = 0; i < count; ++i)
            {
                var l = atlas.layers[i];
                int variation;
                switch (l.variation) { /* @ashfox:variations */ default: throw new InvalidDataException("Invalid surface variation"); }
                int id = Array.IndexOf(SurfaceIds, l.surfaceClass);
                if (id < 0) throw new InvalidDataException("Invalid surface class");
                layers[i] = new Vector4(variation, id, l.borderLayer, Array.IndexOf(Climates, l.weatheringClass));
                var r = atlas.surfaceRects;
                if (r != null) rects[i] = new Vector4(r[4*i], r[4*i+1], r[4*i+2], r[4*i+3]);
            }
            m.SetVectorArray("surfaceLayers", layers);
            if (atlas.surfaceRects != null) m.SetVectorArray("surfaceRects", rects);
            if (atlas.uvScale > 0) m.SetFloat("_UvScale", atlas.uvScale);
            m.SetFloat("surfaceCount", count);
            BindSurfaceQuality(m);
        }

        public IReadOnlyList<float> TerrainReliefDepthsM { get; private set; } = Array.Empty<float>();

        private IReadOnlyList<float> ReadTerrainDepths(string terrainArrayJson, int layerCount)
        {
            var meta = JsonUtility.FromJson<SurfaceAtlas>(terrainArrayJson);
            if (meta?.pomDepthM == null || layerCount <= 0 || layerCount > 255 || meta.layerCount != layerCount || meta.pomDepthM.Length != layerCount ||
                Array.Exists(meta.pomDepthM, d => !(d > 0f && d <= 0.05f)))
                throw new InvalidDataException("Invalid terrain layer relief depths");
            if (meta.layers?.Length != layerCount) throw new InvalidDataException("Invalid terrain surface layers");
            _terrainAtlas = meta;
            return Array.AsReadOnly(meta.pomDepthM);
        }

        public void BindTerrainAtlases(string terrainArrayJson, Texture2D baseAtlas, Texture2D ormhAtlas, Texture2D normAtlas, int cols, int rows, int tilePx, int layerCount, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            TerrainReliefDepthsM = ReadTerrainDepths(terrainArrayJson, layerCount);
            BindDepths(TerrainReliefDepthsM);
            RecomputeTerrainReliefDepths();
            if (_sharedBaseArr == null && baseAtlas != null) _sharedBaseArr = BuildTerrainTexture2DArray(baseAtlas, cols, rows, tilePx, layerCount, false);
            if (_sharedOrmhArr == null && ormhAtlas != null) _sharedOrmhArr = BuildTerrainTexture2DArray(ormhAtlas, cols, rows, tilePx, layerCount, true);
            if (_sharedNormArr == null && normAtlas != null) _sharedNormArr = BuildTerrainTexture2DArray(normAtlas, cols, rows, tilePx, layerCount, true);
            if (_sharedBaseArr == null) return;
            PushGlobalFloat("_AshfoxPomEnable", 1f);
            foreach (var m in _terrainArrayMatSet)
            {
                if (m == null) continue;
                BindSurface(m, _terrainAtlas);
                ApplyTerrainArraysToMaterial(m, _sharedBaseArr, _sharedOrmhArr, _sharedNormArr, scale, fadeEnd);
            }
            if (_lastTerrainCam != null) UpdateTerrainVariants(_lastTerrainCam);
        }
// @ashfox:water-and-atmo-end
