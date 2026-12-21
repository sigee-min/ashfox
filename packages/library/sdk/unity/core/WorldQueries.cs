        public bool UnloadChunk(int cx, int cz)
        {
            if (!_chunks.TryGetValue((cx, cz), out var entry)) return false;
            _chunks.Remove((cx, cz));
            EvictChunkGi(cx, cz);
            if (entry.water != null && entry.water.Count > 0)
            {
                var drop = new HashSet<Renderer>(entry.water);
                _waterRenderers.RemoveAll(r => r == null || drop.Contains(r));
                RebuildWaterGrid();
                if (!_hasWaterGridData)
                {
                    PushGlobalFloat("_UnderwaterFactor", 0f);
                    ApplyUnderwaterOptics(0f);
                    if (_waterMaterial != null && _waterMaterial.HasProperty("_UnderwaterFactor")) _waterMaterial.SetFloat("_UnderwaterFactor", 0f);
                    ForEachLiveMaterial(_waterMaterials, m => { if (m.HasProperty("_UnderwaterFactor")) m.SetFloat("_UnderwaterFactor", 0f); });
                }
            }
            if (entry.flora != null && entry.flora.Count > 0)
            {
                var drop = new HashSet<Renderer>(entry.flora);
                _floraRenderers.RemoveAll(r => r == null || drop.Contains(r));
            }
            _shelterGrids.Remove((cx, cz));
            _weatherRevision++;
            if (entry.colliderHost != null) UnityEngine.Object.Destroy(entry.colliderHost);
            if (entry.td != null) UnityEngine.Object.Destroy(entry.td);
            if (entry.go != null) UnityEngine.Object.Destroy(entry.go);
            return true;
        }
        public List<AshfoxWorldChunkMeta> ChunksInRadius(Vector3 pos, float viewRadius = 160f)
        {
            var list = new List<AshfoxWorldChunkMeta>(); float rSq = viewRadius * viewRadius; float gx = AshfoxGltfSpace.ToGltfX(pos.x);
            if (Manifest.chunks == null) return list;
            foreach (var c in Manifest.chunks)
                if (c.boundsMin != null && c.boundsMax != null && c.boundsMin.Length >= 3 && c.boundsMax.Length >= 3 &&
                    AshfoxWorldBatch.ChunkDistanceSq(c, c.cx, c.cz, Manifest.size, Manifest.chunkSize, gx, pos.z) <= rSq) list.Add(c);
            return list;
        }
        // @ashfox:adapter-world
        public AshfoxWorldNightLight[] GetActiveNightLights() => ActiveTimeStage == "night" ? (Manifest.worldState?.nightLights ?? Array.Empty<AshfoxWorldNightLight>()) : Array.Empty<AshfoxWorldNightLight>();
        public AshfoxWorldNightLight[] GetActiveSubterraneanLights() => Manifest.worldState?.subterraneanLights ?? Array.Empty<AshfoxWorldNightLight>();
        private float? SampleSurfaceHeightGltf(float gx, float gz)
        {
            float half = Manifest.size * 0.5f; int cx = Mathf.FloorToInt((gx + half) / Manifest.chunkSize); int cz = Mathf.FloorToInt((gz + half) / Manifest.chunkSize);
            if (!_chunks.TryGetValue((cx, cz), out var entry) || entry.height == null) return null;
            var fmt = Manifest.heightBin; int n = fmt != null ? fmt.samplesPerAxis : 0;
            if (n <= 0 || fmt.spacing <= 0f || entry.height.Length < n * n * 2) return null;
            float ox = -half + cx * Manifest.chunkSize; float oz = -half + cz * Manifest.chunkSize;
            float fx = Mathf.Clamp((gx - ox) / fmt.spacing - 0.5f, 0f, n - 1);
            float fz = Mathf.Clamp((gz - oz) / fmt.spacing - 0.5f, 0f, n - 1);
            return fmt.decodeMin + SampleHeight01(entry.height, n, fx, fz) * (fmt.decodeMax - fmt.decodeMin);
        }
        private AshfoxSubSpanRecord? PickSubSpanGltf(float gx, float gz, float refY, bool requireWalkable)
        {
            float half = Manifest.size * 0.5f; int cx = Mathf.FloorToInt((gx + half) / Manifest.chunkSize); int cz = Mathf.FloorToInt((gz + half) / Manifest.chunkSize);
            if (!_chunks.TryGetValue((cx, cz), out var entry) || entry.sub == null || entry.sub.subRes <= 0) return null;
            float ox = -half + cx * Manifest.chunkSize; float oz = -half + cz * Manifest.chunkSize;
            int lx = Mathf.Clamp(Mathf.FloorToInt(((gx - ox) / Manifest.chunkSize) * entry.sub.subRes), 0, entry.sub.subRes - 1);
            int lz = Mathf.Clamp(Mathf.FloorToInt(((gz - oz) / Manifest.chunkSize) * entry.sub.subRes), 0, entry.sub.subRes - 1);
            if (!entry.sub.byCell.TryGetValue(lz * entry.sub.subRes + lx, out var list)) return null;
            AshfoxSubSpanRecord? best = null; float bestScore = float.MaxValue;
            foreach (var r in list)
            {
                if (r.ceilingY - r.floorY < 1.5f || (requireWalkable && !r.walkable)) continue;
                bool inside = refY >= r.floorY - 0.8f && refY <= r.ceilingY + 0.35f;
                float score = (inside ? 0f : 1000f) + Mathf.Abs(r.floorY - refY);
                if (score < bestScore) { bestScore = score; best = r; }
            }
            return best;
        }
        public AshfoxVerticalSpan? SampleVerticalSpanAt(float wx, float wz, float refY)
        {
            float gx = AshfoxGltfSpace.ToGltfX(wx);
            float? surf = SampleSurfaceHeightGltf(gx, wz);
            var sub = PickSubSpanGltf(gx, wz, refY, false);
            if (sub.HasValue)
            {
                var r = sub.Value;
                bool insideSub = refY >= r.floorY - 0.8f && refY <= r.ceilingY - 0.3f;
                bool closerSub = !surf.HasValue || Mathf.Abs(r.floorY - refY) <= Mathf.Abs(surf.Value - refY);
                if (insideSub || closerSub) return new AshfoxVerticalSpan { floorY = r.floorY, ceilingY = r.ceilingY, subterranean = true, skyAccess = r.skyAccess };
            }
            if (!surf.HasValue) return null;
            return new AshfoxVerticalSpan { floorY = surf.Value, ceilingY = float.PositiveInfinity, subterranean = false, skyAccess = 1f };
        }
        public float? HeightAt(float wx, float wz, float? refY = null)
        {
            float gx = AshfoxGltfSpace.ToGltfX(wx);
            if (!refY.HasValue) return SampleSurfaceHeightGltf(gx, wz);
            var sub = PickSubSpanGltf(gx, wz, refY.Value, true);
            float? surf = SampleSurfaceHeightGltf(gx, wz);
            if (sub.HasValue && (!surf.HasValue || (refY.Value >= sub.Value.floorY - 0.8f && refY.Value <= sub.Value.ceilingY - 0.3f) || Mathf.Abs(sub.Value.floorY - refY.Value) <= Mathf.Abs(surf.Value - refY.Value)))
                return sub.Value.floorY;
            return surf;
        }
        public void UpdateSubterraneanAtmosphere(Vector3 cameraWorldPos)
        {
            var span = SampleVerticalSpanAt(cameraWorldPos.x, cameraWorldPos.z, cameraWorldPos.y);
            float factor = (span.HasValue && span.Value.subterranean && cameraWorldPos.y <= span.Value.ceilingY + 0.5f) ? Mathf.Clamp01(1f - span.Value.skyAccess) : 0f;
            PushGlobalFloat("_AshfoxCameraSubterranean", factor);
        }
        public bool? IsWalkableAt(float wx, float wz, float? refY = null)
        {
            float gxGltf = AshfoxGltfSpace.ToGltfX(wx);
            if (refY.HasValue)
            {
                var span = SampleVerticalSpanAt(wx, wz, refY.Value);
                if (span.HasValue && span.Value.subterranean)
                {
                    var sub = PickSubSpanGltf(gxGltf, wz, refY.Value, false);
                    return sub.HasValue && sub.Value.walkable && (sub.Value.ceilingY - sub.Value.floorY >= 1.5f);
                }
            }
            wx = gxGltf;
            float half = Manifest.size * 0.5f; int cx = Mathf.FloorToInt((wx + half) / Manifest.chunkSize); int cz = Mathf.FloorToInt((wz + half) / Manifest.chunkSize);
            if (!_chunks.TryGetValue((cx, cz), out var entry) || entry.nav == null) return null;
            int navRes = 0; foreach (var cm in Manifest.chunks) if (cm.cx == cx && cm.cz == cz) { navRes = cm.navRes; break; }
            if (navRes <= 0) return null;
            float ox = -half + cx * Manifest.chunkSize; float oz = -half + cz * Manifest.chunkSize;
            int gx = Mathf.Clamp(Mathf.FloorToInt(((wx - ox) / Manifest.chunkSize) * navRes), 0, navRes - 1);
            int gz = Mathf.Clamp(Mathf.FloorToInt(((wz - oz) / Manifest.chunkSize) * navRes), 0, navRes - 1);
            int bit = gz * navRes + gx; return ((entry.nav[bit >> 3] >> (bit & 7)) & 1) == 1;
        }
        public AshfoxWorldPathResult FindPath(Vector2 fromXz, Vector2 toXz) => FindPathCore(new Vector3(fromXz.x, 0f, fromXz.y), new Vector3(toXz.x, 0f, toXz.y), false);
        public AshfoxWorldPathResult FindPath(Vector3 fromPos, Vector3 toPos) => FindPathCore(fromPos, toPos, true);
        private AshfoxWorldPathResult FindPathCore(Vector3 fromPos, Vector3 toPos, bool use3D)
        {
            var res = new AshfoxWorldPathResult(); var nodes = Manifest.navGraph?.nodes; var edges = Manifest.navGraph?.edges;
            if (nodes == null || nodes.Length == 0) return res;
            AshfoxWorldNavNode start = nodes[0], goal = nodes[0]; float sd = float.MaxValue, gd = float.MaxValue;
            foreach (var n in nodes) {
                var up = AshfoxGltfSpace.ToUnity(n.position);
                float d0 = use3D ? Vector3.Distance(new Vector3(up.x, up.y * 2.5f, up.z), new Vector3(fromPos.x, fromPos.y * 2.5f, fromPos.z)) : Vector2.Distance(new Vector2(up.x, up.z), new Vector2(fromPos.x, fromPos.z));
                float d1 = use3D ? Vector3.Distance(new Vector3(up.x, up.y * 2.5f, up.z), new Vector3(toPos.x, toPos.y * 2.5f, toPos.z)) : Vector2.Distance(new Vector2(up.x, up.z), new Vector2(toPos.x, toPos.z));
                if (d0 < sd) { sd = d0; start = n; }
                if (d1 < gd) { gd = d1; goal = n; }
            }
            var byId = new Dictionary<string, AshfoxWorldNavNode>(); var adj = new Dictionary<string, List<(string to, float cost)>>();
            foreach (var n in nodes) { byId[n.id] = n; adj[n.id] = new List<(string, float)>(); }
            if (edges != null) foreach (var e in edges) { adj[e.from].Add((e.to, e.cost)); adj[e.to].Add((e.from, e.cost)); }
            var dist = new Dictionary<string, float> { [start.id] = 0f }; var prev = new Dictionary<string, string>(); var open = new HashSet<string> { start.id };
            while (open.Count > 0) {
                string cur = null; float best = float.MaxValue; foreach (var id in open) { if (dist[id] < best) { best = dist[id]; cur = id; } }
                open.Remove(cur); if (cur == goal.id) break;
                foreach (var e in adj[cur]) { float nd = best + e.cost; if (!dist.ContainsKey(e.to) || nd < dist[e.to]) { dist[e.to] = nd; prev[e.to] = cur; open.Add(e.to); } }
            }
            if (!dist.TryGetValue(goal.id, out float total)) return res;
            res.found = true; res.totalCost = total;
            for (string s = goal.id; s != null; s = prev.TryGetValue(s, out var p) ? p : null) res.nodeIds.Add(s);
            res.nodeIds.Reverse(); foreach (var id in res.nodeIds) { res.waypoints.Add(AshfoxGltfSpace.ToUnity(byId[id].position)); }
            return res;
        }
        public List<AshfoxWorldZone> ZonesAt(float wx, float wz)
        {
            var hits = new List<AshfoxWorldZone>();
            wx = AshfoxGltfSpace.ToGltfX(wx);
            if (Manifest.zones != null) foreach (var z in Manifest.zones) if (wx >= z.bounds.minX && wx <= z.bounds.maxX && wz >= z.bounds.minZ && wz <= z.bounds.maxZ) hits.Add(z);
            return hits;
        }
        private static uint EncounterNext(uint s) { s ^= s << AshfoxSdkTuning.EncounterXa; s ^= s >> AshfoxSdkTuning.EncounterXb; s ^= s << AshfoxSdkTuning.EncounterXc; return s; }
        public AshfoxWorldEncounterRoll RollEncounter(string zoneName, int seed, string timeOfDay = "any")
        {
            AshfoxWorldZone zone = null; if (Manifest.zones != null) foreach (var z in Manifest.zones) if (z.name == zoneName) { zone = z; break; }
            if (zone?.encounter?.entries == null || zone.spawnPoints.Count == 0) return null;
            var pool = new List<AshfoxWorldEncounterEntry>(); foreach (var e in zone.encounter.entries) if (timeOfDay == "any" || e.time == "any" || e.time == timeOfDay) pool.Add(e);
            if (pool.Count == 0) return null;
            uint s = unchecked((uint)seed ^ AshfoxSdkTuning.EncounterSeedMix); if (s == 0u) s = AshfoxSdkTuning.EncounterSeedMix;
            double total = 0.0; foreach (var e in pool) total += e.weight;
            s = EncounterNext(s); double pick = (s / 4294967296.0) * total; AshfoxWorldEncounterEntry chosen = pool[pool.Count - 1];
            foreach (var e in pool) { if (pick < e.weight) { chosen = e; break; } pick -= e.weight; }
            int span = Math.Max(0, chosen.countMax - chosen.countMin);
            s = EncounterNext(s); int raw = chosen.countMin + (int)Math.Floor((s / 4294967296.0) * (span + 1));
            int desired = chosen.crowd > 0 ? chosen.crowd : raw;
            int maxAct = zone.encounter.maxActive;
            int count = Math.Max(1, maxAct > 0 ? Math.Min(maxAct, desired) : desired);
            s = EncounterNext(s); var pos = zone.spawnPoints[(int)Math.Floor((s / 4294967296.0) * zone.spawnPoints.Count)];
            return new AshfoxWorldEncounterRoll { model = chosen.model, count = count, position = pos };
        }
        public void Dispose()
        {
            if (_disposed) return; _disposed = true;
            _lifeModels.Clear();
            CanopyGlb = null; CanopyFile = ""; _canopyAcquired = false;
            if (CanopyObject != null) { UnityEngine.Object.Destroy(CanopyObject); CanopyObject = null; }
            DisposeVoxelGi();
            DisposeAmbience();
            DisposeAmbient();
            _waterRenderers.Clear(); _waterMaterials.Clear(); _waterMatSet.Clear(); _floraRenderers.Clear(); _floraMaterials.Clear(); _floraMatSet.Clear(); _scatterMaterials.Clear(); _terrainArrayMatSet.Clear();
            _ownedChunkMaterials.Release(mat => { if (mat != null) UnityEngine.Object.Destroy(mat); });
            _sharedChunkMaterials.Clear();
            _terrainSurfaces.Clear(); _terrainVariantSets.Clear(); _uv2Scratch.Clear(); _terrainDepthsBuf = null; _lastTerrainCam = null;
            _shelterGrids.Clear();
            _sharedStructureMeshes.Clear();
            _interiorPropNodes.Clear();
            for (int i = 0; i < _settlementObjects.Count; i++) if (_settlementObjects[i] != null) UnityEngine.Object.Destroy(_settlementObjects[i]);
            _settlementObjects.Clear();
            if (_shoreTex != null) { UnityEngine.Object.Destroy(_shoreTex); _shoreTex = null; }
            if (_sharedBaseArr != null) { UnityEngine.Object.Destroy(_sharedBaseArr); _sharedBaseArr = null; }
            if (_sharedOrmhArr != null) { UnityEngine.Object.Destroy(_sharedOrmhArr); _sharedOrmhArr = null; }
            if (_sharedNormArr != null) { UnityEngine.Object.Destroy(_sharedNormArr); _sharedNormArr = null; }
            ReleaseFaces();
            _waterMaterial = null; _sunLight = null;
            foreach (var kv in _chunks) { if (kv.Value.colliderHost != null) UnityEngine.Object.Destroy(kv.Value.colliderHost); if (kv.Value.td != null) UnityEngine.Object.Destroy(kv.Value.td); if (kv.Value.go != null) UnityEngine.Object.Destroy(kv.Value.go); }
            _chunks.Clear(); if (Root != null) UnityEngine.Object.Destroy(Root); _onDispose?.Invoke();
        }
    }
