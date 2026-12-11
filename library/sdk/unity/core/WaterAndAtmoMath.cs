// @ashfox:wet-binding-start
    internal sealed class AshfoxShelterGrid { public float minX, minZ, cellSize; public int cols, rows; public float[] maxTopY; }
    internal static class AshfoxWetBinding
    {
        internal static AshfoxShelterGrid Build(IEnumerable<(float[] min, float[] max, string kind)> colliders)
        {
            if (colliders == null) return null;
            float minX = float.PositiveInfinity, maxX = float.NegativeInfinity, minZ = float.PositiveInfinity, maxZ = float.NegativeInfinity;
            int count = 0;
            foreach (var c in colliders)
            {
                if ((c.kind != "structure" && c.kind != "overhang" && c.kind != "bridge")) continue;
                if (c.min == null || c.max == null || c.min.Length < 3 || c.max.Length < 3) continue;
                count++;
                if (c.min[0] < minX) minX = c.min[0]; if (c.max[0] > maxX) maxX = c.max[0];
                if (c.min[2] < minZ) minZ = c.min[2]; if (c.max[2] > maxZ) maxZ = c.max[2];
            }
            if (count == 0) return null;
            float span = Math.Max(Math.Max(0.5f, maxX - minX), Math.Max(0.5f, maxZ - minZ));
            float cellSize = Math.Max(0.5f, MathF.Ceiling((span / 128f) * 2f) * 0.5f);
            float originX = MathF.Floor(minX / cellSize) * cellSize;
            float originZ = MathF.Floor(minZ / cellSize) * cellSize;
            int cols = Math.Max(1, (int)Math.Ceiling((maxX - originX) / cellSize));
            int rows = Math.Max(1, (int)Math.Ceiling((maxZ - originZ) / cellSize));
            var tops = new float[cols * rows];
            for (int i = 0; i < tops.Length; i++) tops[i] = float.NegativeInfinity;
            foreach (var c in colliders)
            {
                if ((c.kind != "structure" && c.kind != "overhang" && c.kind != "bridge")) continue;
                if (c.min == null || c.max == null || c.min.Length < 3 || c.max.Length < 3) continue;
                int gx0 = Math.Clamp((int)Math.Floor((c.min[0] - originX) / cellSize), 0, cols - 1);
                int gx1 = Math.Clamp((int)Math.Floor((c.max[0] - 1e-4f - originX) / cellSize), 0, cols - 1);
                int gz0 = Math.Clamp((int)Math.Floor((c.min[2] - originZ) / cellSize), 0, rows - 1);
                int gz1 = Math.Clamp((int)Math.Floor((c.max[2] - 1e-4f - originZ) / cellSize), 0, rows - 1);
                if (gx1 < gx0) gx0 = gx1 = Math.Clamp((int)Math.Floor(((c.min[0] + c.max[0]) * 0.5f - originX) / cellSize), 0, cols - 1);
                if (gz1 < gz0) gz0 = gz1 = Math.Clamp((int)Math.Floor(((c.min[2] + c.max[2]) * 0.5f - originZ) / cellSize), 0, rows - 1);
                float topY = c.max[1];
                for (int gz = gz0; gz <= gz1; gz++)
                {
                    int rowOff = gz * cols;
                    for (int gx = gx0; gx <= gx1; gx++) if (topY > tops[rowOff + gx]) tops[rowOff + gx] = topY;
                }
            }
            return new AshfoxShelterGrid { minX = originX, minZ = originZ, cellSize = cellSize, cols = cols, rows = rows, maxTopY = tops };
        }
        internal static bool Open(AshfoxShelterGrid grid, int x, int z, float y) =>
            grid == null || x < 0 || x >= grid.cols || z < 0 || z >= grid.rows || grid.maxTopY[z * grid.cols + x] < y + 0.35f;

        internal static float RoofExposure(AshfoxShelterGrid grid, float wx, float wy, float wz, Func<float, float, AshfoxShelterGrid> neighbor)
        {
            if (grid == null) return 1f;
            int gx = (int)Math.Floor((wx - grid.minX) / grid.cellSize);
            int gz = (int)Math.Floor((wz - grid.minZ) / grid.cellSize);
            if (Open(grid, gx, gz, wy)) return 1f;
            bool IsOpen(int x, int z)
            {
                if (x >= 0 && x < grid.cols && z >= 0 && z < grid.rows) return Open(grid, x, z, wy);
                float px = grid.minX + (x + 0.5f) * grid.cellSize, pz = grid.minZ + (z + 0.5f) * grid.cellSize;
                var other = neighbor(px, pz);
                if (other == null) return true;
                return Open(other, (int)Math.Floor((px - other.minX) / other.cellSize), (int)Math.Floor((pz - other.minZ) / other.cellSize), wy);
            }
            float cx = grid.minX + gx * grid.cellSize, cz = grid.minZ + gz * grid.cellSize;
            float edge = float.PositiveInfinity;
            if (IsOpen(gx - 1, gz)) edge = Math.Min(edge, wx - cx);
            if (IsOpen(gx + 1, gz)) edge = Math.Min(edge, cx + grid.cellSize - wx);
            if (IsOpen(gx, gz - 1)) edge = Math.Min(edge, wz - cz);
            if (IsOpen(gx, gz + 1)) edge = Math.Min(edge, cz + grid.cellSize - wz);
            return edge < 0.5f ? 0.28f * (1f - Math.Max(0f, edge) / 0.5f) : 0f;
        }

        internal static T BindChunkMaterial<T>(T imported, bool hasExposure, bool supportsExposure, Func<T> allocate, AshfoxOwnedVariants<T> owned)
        {
            return hasExposure && supportsExposure ? owned.Track(allocate()) : imported;
        }

        internal static float ScatterProbeOffset(float height) => Math.Clamp(height * 0.5f, 0.15f, 0.5f);
        internal static float EntityExposure(float x, float y, float z, Func<float,float,float,float> owningQuery) =>
            Math.Clamp(owningQuery(x,y+0.9f,z),0f,1f);

        internal static int LodTier(float[] transitions, float relativeHeight, int maxLevel)
        {
            for (int tier = Math.Min(maxLevel, transitions.Length - 1); tier < transitions.Length; tier++)
                if (relativeHeight >= transitions[tier]) return tier;
            return -1;
        }

        internal static float[] MergeExposureParts(IReadOnlyList<(int vertexCount, float[] exposure)> parts, int totalVertices)
        {
            var values = new float[totalVertices];
            int offset = 0;
            bool any = false;
            foreach (var part in parts)
            {
                if (part.vertexCount < 0 || offset + part.vertexCount > values.Length) return null;
                if (part.exposure != null)
                {
                    if (part.exposure.Length != part.vertexCount) return null;
                    Array.Copy(part.exposure, 0, values, offset, part.vertexCount);
                    any = true;
                }
                else for (int i = 0; i < part.vertexCount; i++) values[offset + i] = -1f;
                offset += part.vertexCount;
            }
            return any && offset == totalVertices ? values : null;
        }
    }

    internal sealed class AshfoxOwnedVariants<T>
    {
        private readonly HashSet<T> allocated = new HashSet<T>();
        internal T Track(T resource) { allocated.Add(resource); return resource; }
        internal void Release(Action<T> destroy)
        {
            foreach (var resource in allocated) destroy(resource);
            allocated.Clear();
        }
    }
// @ashfox:wet-binding-end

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
        private void RebuildShoreMapTexture()
        {
            if (!_hasWaterGridData || _waterGridY == null || _waterGridW <= 0)
            {
                if (_shoreTex != null) { UnityEngine.Object.Destroy(_shoreTex); _shoreTex = null; }
                _shoreBounds = Vector4.zero;
                _shoreRange = new Vector4(0f, 1f, 0f, 0f);
                PushWetnessGlobals();
                return;
            }
            int w = _waterGridW;
            float minH = float.PositiveInfinity, maxH = float.NegativeInfinity;
            for (int i = 0; i < w * w; i++)
            {
                float wy = _waterGridY[i];
                if (float.IsNaN(wy)) continue;
                if (wy < minH) minH = wy;
                if (wy > maxH) maxH = wy;
            }
            if (float.IsInfinity(minH))
            {
                if (_shoreTex != null) { UnityEngine.Object.Destroy(_shoreTex); _shoreTex = null; }
                _shoreBounds = Vector4.zero;
                _shoreRange = new Vector4(0f, 1f, 0f, 0f);
                PushWetnessGlobals();
                return;
            }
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
            PushWetnessGlobals();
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
