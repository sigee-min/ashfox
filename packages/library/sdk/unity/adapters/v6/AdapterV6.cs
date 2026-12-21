// Layer 3 Unity 6 URP adapter bridge: Shader.SetGlobal*, MaterialPropertyBlock/DrawMeshInstanced, and Texture2DArray.
// @ashfox:adapter-draw-start
    internal sealed class AshfoxCrowdDrawAdapter
    {
        private readonly MaterialPropertyBlock _mpb = new MaterialPropertyBlock();

        public void DrawCrowdBatch(Mesh mesh, int subMesh, Material material, Texture2D batTexture, float time, Vector4 normScale, Matrix4x4[] matrices, Vector4[] clips, Vector4[] states, int count, AshfoxWetnessState wetness)
        {
            _mpb.Clear();
            _mpb.SetTexture("_AshfoxBatTex", batTexture);
            _mpb.SetFloat("_AshfoxBatTime", time);
            _mpb.SetVector("_AshfoxBatNormScale", normScale);
            _mpb.SetVectorArray("_AshfoxBatClip", clips);
            _mpb.SetVectorArray("_AshfoxBatState", states);
            _mpb.SetFloat("uAshfoxSurfaceWetness", wetness.surfaceWetness);
            _mpb.SetFloat("uAshfoxRainIntensity", wetness.rainIntensity);
            Graphics.DrawMeshInstanced(mesh, subMesh, material, matrices, count, _mpb);
        }

        public static void DrawInstancedBatch(Mesh mesh, int subMesh, Material material, Matrix4x4[] matrices, int count) =>
            Graphics.DrawMeshInstanced(mesh, subMesh, material, matrices, count);

        public static float ResolveMetallicFactor(Material source, string propertyName)
        {
            float value = source.GetFloat(propertyName);
            if (QualitySettings.activeColorSpace != ColorSpace.Linear || source.shader == null) return value;
            int idx = source.shader.FindPropertyIndex(propertyName);
            if (idx >= 0 && (source.shader.GetPropertyFlags(idx) & UnityEngine.Rendering.ShaderPropertyFlags.Gamma) != 0)
                return Mathf.GammaToLinearSpace(value);
            return value;
        }
    }
    // Static scatter uses the existing GPU-instancing path, keeping the renderer SRP-batcher contract.
    internal sealed class AshfoxScatterDrawBatch
    {
        private readonly Mesh mesh;
        private readonly Material material;
        private readonly int subMesh, layer;
        private readonly int tier = -1;
        private readonly Transform owner;
        private readonly LODGroup lod;
        private readonly float[] transitions;
        private readonly UnityEngine.Rendering.ShadowCastingMode shadows;
        private readonly bool receiveShadows;
        private readonly List<(Transform transform, Matrix4x4 matrix, float exposure)> instances = new List<(Transform, Matrix4x4, float)>();
        private readonly Matrix4x4[] matrixBuffer = new Matrix4x4[AshfoxInstancedBatch.MaxBatch];
        private readonly float[] exposureBuffer = new float[AshfoxInstancedBatch.MaxBatch];
        private readonly MaterialPropertyBlock block = new MaterialPropertyBlock();

        internal AshfoxScatterDrawBatch(Transform owner, MeshRenderer source, Mesh mesh, Material material, int subMesh)
        {
            this.owner=owner; this.mesh=mesh; this.material=material; this.subMesh=subMesh;
            material.enableInstancing=true;
            shadows=source.shadowCastingMode; receiveShadows=source.receiveShadows; layer=source.gameObject.layer;
            lod=source.GetComponentInParent<LODGroup>(true);
            if (lod != null)
            {
                var lods=lod.GetLODs();
                transitions=new float[lods.Length];
                for(int i=0;i<lods.Length;i++)
                {
                    transitions[i]=lods[i].screenRelativeTransitionHeight;
                    foreach(var renderer in lods[i].renderers) if(renderer==source) tier=i;
                }
            }
        }

        internal void Add(Transform transform, float exposure) => instances.Add((transform, transform.localToWorldMatrix, exposure));
        private bool Visible(Camera camera)
        {
            if (owner == null || !owner.gameObject.activeInHierarchy) return false;
            if (lod==null || !lod.enabled || tier<0) return true;
            var scale=lod.transform.lossyScale;
            float size=lod.size*Mathf.Max(Mathf.Abs(scale.x),Mathf.Abs(scale.y),Mathf.Abs(scale.z));
            var center=lod.transform.TransformPoint(lod.localReferencePoint);
            float distance=Vector3.Distance(camera.transform.position,center);
            float denominator=camera.orthographic ? 2f*camera.orthographicSize : 2f*distance*Mathf.Tan(camera.fieldOfView*Mathf.Deg2Rad*0.5f);
            float relative=size/Mathf.Max(1e-4f,denominator)*QualitySettings.lodBias;
            return AshfoxWetBinding.LodTier(transitions, relative, QualitySettings.maximumLODLevel)==tier;
        }

        internal void Render(Camera camera, AshfoxWetnessState wetness, float rippleTime, Color horizon, Color zenith)
        {
            if (mesh == null || material == null || (camera.cullingMask & (1 << layer)) == 0 || !Visible(camera)) return;
            int count = 0;
            foreach (var (transform, matrix, exposure) in instances)
            {
                if (transform == null || !transform.gameObject.activeInHierarchy) continue;
                matrixBuffer[count] = matrix;
                exposureBuffer[count++] = exposure;
                if (count != matrixBuffer.Length) continue;
                Submit(camera, count, wetness, rippleTime, horizon, zenith);
                count = 0;
            }
            if (count > 0) Submit(camera, count, wetness, rippleTime, horizon, zenith);
        }

        private void Submit(Camera camera, int count, AshfoxWetnessState wetness, float rippleTime, Color horizon, Color zenith)
        {
            block.Clear();
            block.SetFloatArray("_AshfoxScatterSkyExposure", exposureBuffer);
            block.SetFloat("uAshfoxSurfaceWetness", wetness.surfaceWetness);
            block.SetFloat("uAshfoxRainIntensity", wetness.rainIntensity);
            block.SetFloat("uAshfoxPuddleCoverage", wetness.puddleCoverage);
            block.SetFloat("uAshfoxRippleTime", rippleTime);
            block.SetVector("_AshfoxPuddleHorizonColor", horizon);
            block.SetVector("_AshfoxPuddleZenithColor", zenith);
            Graphics.DrawMeshInstanced(mesh, subMesh, material, matrixBuffer, count, block, shadows, receiveShadows, layer, camera);
        }
    }
// @ashfox:adapter-draw-end

// @ashfox:adapter-world-start
        private static void PushGlobalFloat(string prop, float val) => Shader.SetGlobalFloat(prop, val);
        private static void PushSubterraneanGlobals(int oc, Vector4[] openings, int zc, Vector4[] zonesXZ, Vector4[] zonesY)
        {
            Shader.SetGlobalFloat("_AshfoxSubOpeningCount", oc);
            Shader.SetGlobalVectorArray("_AshfoxSubOpenings", openings);
            Shader.SetGlobalFloat("_AshfoxSubZoneCount", zc);
            Shader.SetGlobalVectorArray("_AshfoxSubZonesXZ", zonesXZ);
            Shader.SetGlobalVectorArray("_AshfoxSubZonesY", zonesY);
        }
        private static void ForEachLiveMaterial(List<Material> mats, Action<Material> apply)
        {
            for (int i = mats.Count - 1; i >= 0; i--)
            {
                var m = mats[i];
                if (m == null) { mats.RemoveAt(i); continue; }
                apply(m);
            }
        }
        private void PushWaterTime(float waterTime, Vector2 off)
        {
            Shader.SetGlobalFloat("_AshfoxWaterTime", waterTime);
            Action<Material> setOff = m => { m.mainTextureOffset = off; if (m.HasProperty("_BumpMap")) m.SetTextureOffset("_BumpMap", off); };
            if (_waterMaterial != null) { setOff(_waterMaterial); return; }
            ForEachLiveMaterial(_waterMaterials, setOff);
        }
        private void PushFloraTime(float floraTime)
        {
            Shader.SetGlobalFloat("_AshfoxFloraTime", floraTime);
            ForEachLiveMaterial(_floraMaterials, m => { if (m.HasProperty("_FloraTime")) m.SetFloat("_FloraTime", floraTime); });
        }
        private void PushFloraWind()
        {
            float maxAmp = AshfoxSdkTuning.WEATHER_TUNING.floraMaxAmp;
            ForEachLiveMaterial(_floraMaterials, m => { if (m.HasProperty("_FloraAmp") && _floraBaseAmp.TryGetValue(m, out float baseAmp)) m.SetFloat("_FloraAmp", Mathf.Clamp(baseAmp * _windSpeed, 0f, maxAmp)); });
        }
        private void ApplyScatterReflection(Material material)
        {
            material.SetVector("_AshfoxPuddleHorizonColor", _waterHorizonColor);
            material.SetVector("_AshfoxPuddleZenithColor", _waterSkyColor);
        }

        private void PushWetnessGlobals()
        {
            Shader.SetGlobalFloat("uAshfoxRainIntensity", _wetRainIntensity);
            Shader.SetGlobalFloat("uAshfoxSurfaceWetness", _wetSurface);
            Shader.SetGlobalFloat("uAshfoxPuddleCoverage", _wetPuddle);
            Shader.SetGlobalFloat("uAshfoxRippleTime", _wetRippleTime);
            Shader.SetGlobalFloat("_AshfoxRippleRate", _wetRippleRate);
            ApplyBoundWetMaterials();
        }
        private void PushShoreGlobals()
        {
            Shader.SetGlobalTexture("_AshfoxShoreMap", _shoreTex != null ? (Texture)_shoreTex : Texture2D.blackTexture);
            Shader.SetGlobalVector("_AshfoxShoreBounds", _shoreBounds);
            Shader.SetGlobalVector("_AshfoxShoreRange", _shoreRange);
        }
        private AshfoxSdkTuning.Tier _tier = AshfoxSdkTuning.Quality("balanced");
        private string _tierName = "balanced";
        private Ashfox.Sdk.VoxelGi.AshfoxVoxelGi _voxelGi;
        private bool _ownsVoxelGi;
        private int _giWorldGen;
        private bool _giActive;
        private readonly Dictionary<(int, int), int> _giChunkGen = new Dictionary<(int, int), int>();
        private readonly Dictionary<(int, int), List<Vector3Int>> _giChunkBricks = new Dictionary<(int, int), List<Vector3Int>>();
        private readonly Dictionary<(int, int), (int cx, int cz, int worldGen, int chunkGen)> _giBlockedChunks = new Dictionary<(int, int), (int, int, int, int)>();
        private readonly Vector4[] _giBrickKeys = new Vector4[Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.MaxBricks];
        private static WeakReference<AshfoxWorldHandle> s_giGlobalOwner;

        public Ashfox.Sdk.VoxelGi.AshfoxVoxelGi VoxelGi =>
            (!_disposed && _tierName != "mobile") ? _voxelGi : null;

        public int ActiveGiBrickCount => VoxelGi?.ActiveBrickCount ?? 0;

        private void ReleaseOwnedVoxelGi()
        {
            if (_ownsVoxelGi && _voxelGi != null) _voxelGi.Dispose();
            _voxelGi = null;
            _ownsVoxelGi = false;
        }

        private void ClearVoxelGiGlobalsIfOwner()
        {
            _giActive = false;
            for (int i = 0; i < _giBrickKeys.Length; i++) _giBrickKeys[i] = new Vector4(0f, 0f, 0f, -1f);
            if (s_giGlobalOwner == null || !s_giGlobalOwner.TryGetTarget(out var owner) || !ReferenceEquals(owner, this))
                return;
            s_giGlobalOwner = null;
            Shader.SetGlobalTexture("_AshfoxGiPacked", Texture2D.blackTexture);
            Shader.SetGlobalFloat("_AshfoxGiReady", 0f);
            Shader.SetGlobalVector("_AshfoxGiOrigin", Vector4.zero);
            Shader.SetGlobalVectorArray("_AshfoxGiBrickKeys", _giBrickKeys);
        }

        private void SyncVoxelGiGlobals()
        {
            var gi = VoxelGi;
            if (gi == null || gi.ActiveBrickCount == 0)
            {
                if (_giActive) ClearVoxelGiGlobalsIfOwner();
                return;
            }
            int count = gi.FillBrickKeys(_giBrickKeys);
            var o = gi.Origin;
            Shader.SetGlobalTexture("_AshfoxGiPacked", gi.PackedTexture);
            Shader.SetGlobalVector("_AshfoxGiAtlasSize", new Vector4(Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.AtlasWidth, Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.AtlasHeight, 0f, 0f));
            Shader.SetGlobalVector("_AshfoxGiGrid", new Vector4(Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.BrickCore, Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.BrickHalo, gi.CellScaleM, Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.AtlasCols));
            Shader.SetGlobalVector("_AshfoxGiOrigin", new Vector4(o.x, o.y, o.z, count));
            Shader.SetGlobalMatrix("_AshfoxGiInvWorld", Root != null ? Root.transform.worldToLocalMatrix : Matrix4x4.identity);
            Shader.SetGlobalVectorArray("_AshfoxGiBrickKeys", _giBrickKeys);
            Shader.SetGlobalFloat("_AshfoxGiReady", count > 0 ? 1f : 0f);
            _giActive = count > 0;
            if (_giActive) s_giGlobalOwner = new WeakReference<AshfoxWorldHandle>(this);
        }

        private int BumpChunkGiGen(int cx, int cz)
        {
            var k = (cx, cz);
            int next = _giChunkGen.TryGetValue(k, out int cur) ? cur + 1 : 1;
            _giChunkGen[k] = next;
            return next;
        }

        public (int worldGen, int chunkGen) BeginChunkGiGeneration(int cx, int cz) =>
            (_giWorldGen, _giChunkGen.TryGetValue((cx, cz), out int g) ? g : 0);

        private static Ashfox.Sdk.VoxelGi.VoxelGiBrick[] SortedGiBricks(Ashfox.Sdk.VoxelGi.VoxelGiBrick[] bricks)
        {
            if (bricks.Length <= 1) return bricks;
            var ordered = (Ashfox.Sdk.VoxelGi.VoxelGiBrick[])bricks.Clone();
            Array.Sort(ordered, (a, b) => a.Cx != b.Cx ? a.Cx.CompareTo(b.Cx) : (a.Cy != b.Cy ? a.Cy.CompareTo(b.Cy) : a.Cz.CompareTo(b.Cz)));
            return ordered;
        }

        private bool RecoverBlockedChunkGi()
        {
            var gi = VoxelGi;
            if (gi == null || _giBlockedChunks.Count == 0 || gi.ActiveBrickCount >= Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.MaxBricks)
                return false;
            var ready = new List<((int, int) key, int cx, int cz, int worldGen, int chunkGen)>(_giBlockedChunks.Count);
            List<(int, int)> stale = null;
            foreach (var kv in _giBlockedChunks)
            {
                var r = kv.Value;
                if (r.worldGen != _giWorldGen || r.chunkGen != (_giChunkGen.TryGetValue(kv.Key, out int cg) ? cg : 0) || !_chunks.ContainsKey(kv.Key))
                {
                    if (stale == null) stale = new List<(int, int)>();
                    stale.Add(kv.Key);
                    continue;
                }
                ready.Add((kv.Key, r.cx, r.cz, r.worldGen, r.chunkGen));
            }
            if (stale != null)
                for (int i = 0; i < stale.Count; i++) _giBlockedChunks.Remove(stale[i]);
            ready.Sort((a, b) => a.cx != b.cx ? a.cx.CompareTo(b.cx) : a.cz.CompareTo(b.cz));
            bool uploaded = false;
            for (int i = 0; i < ready.Count; i++)
            {
                if (gi.ActiveBrickCount >= Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.MaxBricks) break;
                var item = ready[i];
                _giBlockedChunks.Remove(item.key);
                if (item.worldGen != _giWorldGen || item.chunkGen != (_giChunkGen.TryGetValue(item.key, out int cg) ? cg : 0) || !_chunks.TryGetValue(item.key, out var record) || record.gi == null || record.gi.Length == 0)
                    continue;
                Ashfox.Sdk.VoxelGi.VoxelGiBrick[] decoded;
                try { decoded = Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.DecodePayload(record.gi, item.cx, item.cz); }
                catch (InvalidDataException) { continue; }
                var bricks = SortedGiBricks(decoded);
                var coords = _giChunkBricks.TryGetValue(item.key, out var existing) ? existing : new List<Vector3Int>(bricks.Length);
                var owned = new HashSet<Vector3Int>(coords);
                bool chunkUploaded = false;
                bool stillBlocked = false;
                for (int bi = 0; bi < bricks.Length; bi++)
                {
                    var b = bricks[bi];
                    var coord = new Vector3Int(b.Cx, b.Cy, b.Cz);
                    if (owned.Contains(coord) && gi.HasBrick(b.Cx, b.Cy, b.Cz)) continue;
                    if (gi.RegisterBrick(b) >= 0)
                    {
                        if (owned.Add(coord)) coords.Add(coord);
                        chunkUploaded = true;
                    }
                    else if (gi.ActiveBrickCount >= Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.MaxBricks)
                    {
                        stillBlocked = true;
                        break;
                    }
                }
                if (chunkUploaded)
                {
                    _giChunkBricks[item.key] = coords;
                    uploaded = true;
                }
                if (stillBlocked)
                {
                    _giBlockedChunks[item.key] = (item.cx, item.cz, item.worldGen, item.chunkGen);
                    break;
                }
            }
            if (uploaded) gi.FlushPackedTexture();
            return uploaded;
        }

        private void EvictChunkGi(int cx, int cz)
        {
            var k = (cx, cz);
            BumpChunkGiGen(cx, cz);
            _giBlockedChunks.Remove(k);
            bool hadBricks = _giChunkBricks.TryGetValue(k, out var coords);
            if (hadBricks)
            {
                _giChunkBricks.Remove(k);
                var gi = VoxelGi;
                if (gi != null)
                    for (int i = 0; i < coords.Count; i++)
                        gi.EvictBrick(coords[i].x, coords[i].y, coords[i].z);
            }
            bool recovered = RecoverBlockedChunkGi();
            if (hadBricks || recovered) SyncVoxelGiGlobals();
        }

        private void PublishChunkGiBricks(int cx, int cz, Ashfox.Sdk.VoxelGi.VoxelGiBrick[] bricks)
        {
            var k = (cx, cz);
            int gen = BumpChunkGiGen(cx, cz);
            _giBlockedChunks.Remove(k);
            bool hadOld = _giChunkBricks.TryGetValue(k, out var oldCoords);
            if (hadOld)
            {
                _giChunkBricks.Remove(k);
                var giOld = VoxelGi;
                if (giOld != null)
                    for (int i = 0; i < oldCoords.Count; i++)
                        giOld.EvictBrick(oldCoords[i].x, oldCoords[i].y, oldCoords[i].z);
            }
            var gi = VoxelGi;
            if (gi == null || bricks == null || bricks.Length == 0)
            {
                if (hadOld) RecoverBlockedChunkGi();
                SyncVoxelGiGlobals();
                return;
            }
            var ordered = SortedGiBricks(bricks);
            var added = new List<Vector3Int>(ordered.Length);
            bool blocked = false;
            for (int i = 0; i < ordered.Length; i++)
            {
                var b = ordered[i];
                if (gi.RegisterBrick(b) >= 0) added.Add(new Vector3Int(b.Cx, b.Cy, b.Cz));
                else if (gi.ActiveBrickCount >= Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.MaxBricks) { blocked = true; break; }
            }
            if (added.Count > 0)
            {
                _giChunkBricks[k] = added;
                gi.FlushPackedTexture();
            }
            if (blocked) _giBlockedChunks[k] = (cx, cz, _giWorldGen, gen);
            else if (hadOld) RecoverBlockedChunkGi();
            SyncVoxelGiGlobals();
        }

        private (byte[] bytes, Ashfox.Sdk.VoxelGi.VoxelGiBrick[] bricks) ValidateAndDecodeChunkGi(int cx, int cz, AshfoxWorldChunkMeta meta, byte[] giBin)
        {
            if (meta != null)
            {
                var vg = meta.voxelGi;
                string err = Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.ValidateChunkMeta(
                    cx, cz, meta.giBinPath, meta.giBrickCount != -1, meta.giBrickCount,
                    vg != null, vg?.schemaVersion ?? 0, vg?.cx ?? 0, vg?.cz ?? 0,
                    vg?.cellScaleM ?? 0f, vg?.boundsMin, vg?.boundsMax,
                    vg?.brickCore ?? 0, vg?.brickHalo ?? 0);
                if (err != null) { EvictChunkGi(cx, cz); throw new InvalidDataException(err); }
            }
            byte[] raw = giBin;
            string declaredPath = meta?.giBinPath;
            if (!string.IsNullOrEmpty(declaredPath) && (raw == null || raw.Length == 0))
            {
                if (!string.IsNullOrEmpty(BaseDir))
                {
                    string full = Path.Combine(BaseDir, declaredPath);
                    if (File.Exists(full)) raw = File.ReadAllBytes(full);
                }
                if (raw == null || raw.Length == 0)
                {
                    EvictChunkGi(cx, cz);
                    throw new InvalidDataException($"Voxel GI payload missing for chunk ({cx}, {cz})");
                }
            }
            if (raw == null || raw.Length == 0) return (null, null);
            Ashfox.Sdk.VoxelGi.VoxelGiBrick[] bricks;
            try
            {
                bricks = Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.DecodePayload(raw, cx, cz);
            }
            catch
            {
                EvictChunkGi(cx, cz);
                throw;
            }
            if (meta != null && meta.giBrickCount > 0 && bricks.Length != meta.giBrickCount)
            {
                EvictChunkGi(cx, cz);
                throw new InvalidDataException($"Voxel GI brick count mismatch ({bricks.Length} != {meta.giBrickCount})");
            }
            return (raw, bricks);
        }

        public bool ApplyChunkGi(int cx, int cz, byte[] giBin, (int worldGen, int chunkGen)? token = null)
        {
            if (_disposed) return false;
            var k = (cx, cz);
            if (token.HasValue && (token.Value.worldGen != _giWorldGen || token.Value.chunkGen != (_giChunkGen.TryGetValue(k, out int cg) ? cg : 0)))
                return false;
            if (!_chunks.TryGetValue(k, out var record)) return false;
            var (bytes, bricks) = ValidateAndDecodeChunkGi(cx, cz, FindChunkMeta(cx, cz), giBin);
            record.gi = bytes;
            PublishChunkGiBricks(cx, cz, bricks);
            return true;
        }

        private void ReplayResidentChunkGi()
        {
            var gi = VoxelGi;
            if (gi == null) return;
            var items = new List<(int cx, int cz, byte[] gi)>();
            foreach (var kv in _chunks)
                if (kv.Value.gi != null && kv.Value.gi.Length > 0)
                    items.Add((kv.Value.cx, kv.Value.cz, kv.Value.gi));
            items.Sort((a, b) => a.cx != b.cx ? a.cx.CompareTo(b.cx) : a.cz.CompareTo(b.cz));
            for (int i = 0; i < items.Count; i++)
            {
                var item = items[i];
                var bricks = Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.DecodePayload(item.gi, item.cx, item.cz);
                PublishChunkGiBricks(item.cx, item.cz, bricks);
            }
            if (items.Count == 0) SyncVoxelGiGlobals();
        }

        public void RegisterVoxelGi(Ashfox.Sdk.VoxelGi.AshfoxVoxelGi producer)
        {
            if (_disposed) return;
            _giWorldGen++;
            _giChunkBricks.Clear();
            _giBlockedChunks.Clear();
            if (!ReferenceEquals(_voxelGi, producer))
            {
                ReleaseOwnedVoxelGi();
                _voxelGi = producer;
                _ownsVoxelGi = false;
            }
            if (_voxelGi != null && _tierName != "mobile")
            {
                _voxelGi.SetTier(_tierName);
                ReplayResidentChunkGi();
            }
            else ClearVoxelGiGlobalsIfOwner();
        }

        private void SyncVoxelGiForTier(string quality)
        {
            if (_disposed) return;
            string prev = _tierName;
            _tierName = quality;
            if (quality == "mobile")
            {
                _giWorldGen++;
                _giChunkBricks.Clear();
                _giBlockedChunks.Clear();
                ReleaseOwnedVoxelGi();
                ClearVoxelGiGlobalsIfOwner();
                return;
            }
            if (_voxelGi == null)
            {
                _giWorldGen++;
                _giChunkBricks.Clear();
                _giBlockedChunks.Clear();
                _voxelGi = new Ashfox.Sdk.VoxelGi.AshfoxVoxelGi(quality);
                _ownsVoxelGi = true;
                ReplayResidentChunkGi();
                return;
            }
            _voxelGi.SetTier(quality);
            if (prev == "mobile")
            {
                _giWorldGen++;
                _giChunkBricks.Clear();
                _giBlockedChunks.Clear();
                ReplayResidentChunkGi();
            }
            else SyncVoxelGiGlobals();
        }

        private void DisposeVoxelGi()
        {
            UnbindWorldAtmosphere();
            _giWorldGen++;
            _giChunkGen.Clear();
            _giChunkBricks.Clear();
            _giBlockedChunks.Clear();
            ReleaseOwnedVoxelGi();
            ClearVoxelGiGlobalsIfOwner();
        }

        public void SetQuality(string quality)
        {
            _tier = AshfoxSdkTuning.Quality(quality);
            SyncVoxelGiForTier(quality);
            foreach (var m in _terrainArrayMatSet) if (m != null) BindSurfaceQuality(m);
            foreach (var m in _bakedSlots.Values) if (m != null) BindSurfaceQuality(m);
            _nextRank = 0;
            ApplyAtmosphereStage();
            if (_lastTerrainCam != null) UpdateTerrainVariants(_lastTerrainCam);
        }

        private void ApplyUnderwaterOptics(float uw) => Shader.SetGlobalFloat("_AshfoxUnderwater", uw);

        private sealed class RenderSettingsSnapshot
        {
            public bool fog;
            public FogMode fogMode;
            public Color fogColor, ambientSkyColor, ambientEquatorColor, ambientGroundColor;
            public float fogDensity, ambientIntensity;
            public UnityEngine.Rendering.AmbientMode ambientMode;
            public Light sun;

            public static RenderSettingsSnapshot Capture() => new RenderSettingsSnapshot {
                fog = RenderSettings.fog, fogMode = RenderSettings.fogMode, fogColor = RenderSettings.fogColor,
                fogDensity = RenderSettings.fogDensity, ambientMode = RenderSettings.ambientMode,
                ambientSkyColor = RenderSettings.ambientSkyColor, ambientEquatorColor = RenderSettings.ambientEquatorColor,
                ambientGroundColor = RenderSettings.ambientGroundColor, ambientIntensity = RenderSettings.ambientIntensity,
                sun = RenderSettings.sun
            };

            public void Restore()
            {
                RenderSettings.fog = fog; RenderSettings.fogMode = fogMode; RenderSettings.fogColor = fogColor;
                RenderSettings.fogDensity = fogDensity; RenderSettings.ambientMode = ambientMode;
                RenderSettings.ambientSkyColor = ambientSkyColor; RenderSettings.ambientEquatorColor = ambientEquatorColor;
                RenderSettings.ambientGroundColor = ambientGroundColor; RenderSettings.ambientIntensity = ambientIntensity;
                RenderSettings.sun = sun;
            }
        }

        private sealed class LightSnapshot
        {
            public Light light;
            public LightType type;
            public Color color;
            public float intensity;
            public Quaternion rotation;

            public static LightSnapshot Capture(Light light) => new LightSnapshot {
                light = light, type = light.type, color = light.color,
                intensity = light.intensity, rotation = light.transform.rotation
            };

            public void Restore()
            {
                if (light == null) return;
                light.type = type; light.color = color; light.intensity = intensity;
                light.transform.rotation = rotation;
            }
        }

        private sealed class WetMaterialSnapshot
        {
            public Material material;
            public bool hasSmoothness, hasGlossiness, hasRoughness, hasEntityWet, hasRippleRate;
            public float smoothness, glossiness, roughness, entityWet, rippleRate, dryRoughness;

            public static WetMaterialSnapshot Capture(Material m)
            {
                var snap = new WetMaterialSnapshot {
                    material = m,
                    hasSmoothness = m.HasProperty("_Smoothness"),
                    hasGlossiness = m.HasProperty("_Glossiness"),
                    hasRoughness = m.HasProperty("_Roughness"),
                    hasEntityWet = m.HasProperty("_AshfoxEntitySurfaceWetness"),
                    hasRippleRate = m.HasProperty("_AshfoxRippleRate")
                };
                if (snap.hasSmoothness) snap.smoothness = m.GetFloat("_Smoothness");
                if (snap.hasGlossiness) snap.glossiness = m.GetFloat("_Glossiness");
                if (snap.hasRoughness) snap.roughness = m.GetFloat("_Roughness");
                if (snap.hasEntityWet) snap.entityWet = m.GetFloat("_AshfoxEntitySurfaceWetness");
                if (snap.hasRippleRate) snap.rippleRate = m.GetFloat("_AshfoxRippleRate");
                snap.dryRoughness = snap.hasRoughness ? snap.roughness
                    : snap.hasSmoothness ? 1f - Mathf.Clamp01(snap.smoothness)
                    : snap.hasGlossiness ? 1f - Mathf.Clamp01(snap.glossiness) : 0.5f;
                return snap;
            }

            public void Restore()
            {
                if (material == null) return;
                if (hasSmoothness) material.SetFloat("_Smoothness", smoothness);
                if (hasGlossiness) material.SetFloat("_Glossiness", glossiness);
                if (hasRoughness) material.SetFloat("_Roughness", roughness);
                if (hasEntityWet) material.SetFloat("_AshfoxEntitySurfaceWetness", entityWet);
                if (hasRippleRate) material.SetFloat("_AshfoxRippleRate", rippleRate);
            }
        }

        private sealed class WaterRendererSnapshot
        {
            public Renderer renderer;
            public Material[] originalMaterials;

            public void Restore()
            {
                if (renderer != null && originalMaterials != null) renderer.sharedMaterials = originalMaterials;
            }
        }

        // Reflection-isolated URP Volume binding: avoids compile-time URP dependency in plain .NET builds.
        private sealed class VolumeExposureBinding
        {
            private const System.Reflection.BindingFlags PubInst =
                System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public;
            private readonly Component _volume;
            private readonly System.Reflection.MethodInfo _hasInstantiatedMethod;
            private readonly System.Reflection.PropertyInfo _profileProp;
            private readonly UnityEngine.Object _originalSharedProfile;
            private readonly UnityEngine.Object _targetProfile;
            private readonly bool _ownsProfile;
            private readonly System.Reflection.MethodInfo _tryGetMethod;
            private readonly System.Reflection.FieldInfo _componentsField;
            private readonly System.Reflection.FieldInfo _isDirtyField;
            private readonly object _component;
            private readonly bool _ownsComponent;
            private readonly System.Reflection.FieldInfo _postExposureField;
            private readonly object _postExposureParam;
            private readonly System.Reflection.PropertyInfo _overrideProp;
            private readonly System.Reflection.PropertyInfo _valueProp;
            private readonly bool _hasOriginalExposure;
            private readonly bool _originalOverrideState;
            private readonly float _originalValue;
            private bool _restored;

            private VolumeExposureBinding(Component volume, System.Reflection.MethodInfo hasInstantiatedMethod,
                System.Reflection.PropertyInfo profileProp, UnityEngine.Object originalSharedProfile,
                UnityEngine.Object targetProfile, bool ownsProfile,
                System.Reflection.MethodInfo tryGetMethod, System.Reflection.FieldInfo componentsField,
                System.Reflection.FieldInfo isDirtyField, object component, bool ownsComponent,
                System.Reflection.FieldInfo postExposureField, object postExposureParam,
                System.Reflection.PropertyInfo overrideProp,
                System.Reflection.PropertyInfo valueProp, bool hasOriginalExposure,
                bool originalOverrideState, float originalValue)
            {
                _volume = volume; _hasInstantiatedMethod = hasInstantiatedMethod; _profileProp = profileProp;
                _originalSharedProfile = originalSharedProfile; _targetProfile = targetProfile;
                _ownsProfile = ownsProfile; _tryGetMethod = tryGetMethod;
                _componentsField = componentsField; _isDirtyField = isDirtyField;
                _component = component; _ownsComponent = ownsComponent;
                _postExposureField = postExposureField; _postExposureParam = postExposureParam;
                _overrideProp = overrideProp; _valueProp = valueProp;
                _hasOriginalExposure = hasOriginalExposure; _originalOverrideState = originalOverrideState;
                _originalValue = originalValue;
            }

            public bool Targets(Component volume) => ReferenceEquals(_volume, volume);

            private static bool IsVolumeComponent(Component c)
            {
                var volType = Type.GetType("UnityEngine.Rendering.Volume, Unity.RenderPipelines.Core.Runtime");
                return volType != null ? volType.IsInstanceOfType(c) : c.GetType().FullName == "UnityEngine.Rendering.Volume";
            }

            public static void ValidateTarget(Component volume)
            {
                if (volume != null && !IsVolumeComponent(volume))
                    throw new ArgumentException("Unsupported postVolume target: expected UnityEngine.Rendering.Volume", nameof(volume));
            }

            private static (UnityEngine.Object profile, bool ownsProfile) AcquireTargetProfile(
                Component volume, System.Reflection.FieldInfo sharedField, System.Reflection.PropertyInfo profileProp,
                System.Reflection.MethodInfo hasInstantiated, UnityEngine.Object originalShared)
            {
                if ((bool)hasInstantiated.Invoke(volume, null))
                {
                    var existing = profileProp.GetValue(volume) as UnityEngine.Object;
                    if (existing == null)
                        throw new InvalidOperationException("Volume reports an instantiated profile but profile returned null");
                    return (existing, false);
                }
                // Reading Volume.profile when HasInstantiatedProfile() is false creates an isolated runtime clone in URP.
                var target = profileProp.GetValue(volume) as UnityEngine.Object;
                bool createdByFallback = false;
                if (target == null && originalShared == null)
                {
                    var createInst = Type.GetType("UnityEngine.ScriptableObject, UnityEngine.CoreModule")
                        ?.GetMethod("CreateInstance", new[] { typeof(Type) });
                    target = createInst?.Invoke(null, new object[] { sharedField.FieldType }) as UnityEngine.Object;
                    if (target != null)
                    {
                        createdByFallback = true;
                        profileProp.SetValue(volume, target);
                    }
                }
                bool nowInstantiated = (bool)hasInstantiated.Invoke(volume, null);
                if (target == null || !nowInstantiated || ReferenceEquals(target, originalShared))
                {
                    if (createdByFallback) UnityEngine.Object.Destroy(target);
                    throw new InvalidOperationException("Volume could not establish an isolated runtime profile clone");
                }
                return (target, true);
            }

            private static (System.Reflection.MethodInfo tryGet, System.Reflection.MethodInfo add) FindProfileMethods(Type profileType)
            {
                System.Reflection.MethodInfo tryGet = null;
                System.Reflection.MethodInfo add = null;
                var methods = profileType.GetMethods(PubInst);
                for (int i = 0; i < methods.Length; i++)
                {
                    var m = methods[i];
                    if (!m.IsGenericMethodDefinition || m.GetParameters().Length != 1) continue;
                    if (tryGet == null && m.Name == "TryGet") tryGet = m;
                    else if (add == null && m.Name == "Add") add = m;
                }
                return (tryGet, add);
            }

            private static (System.Reflection.FieldInfo field, object param, System.Reflection.PropertyInfo overrideProp, System.Reflection.PropertyInfo valueProp) ReadWritableExposure(object ca)
            {
                var peField = ca?.GetType().GetField("postExposure", PubInst);
                var pe = peField?.GetValue(ca);
                var overrideProp = pe?.GetType().GetProperty("overrideState", PubInst);
                var valueProp = pe?.GetType().GetProperty("value", PubInst);
                if (pe == null || overrideProp == null || !overrideProp.CanRead || !overrideProp.CanWrite || overrideProp.PropertyType != typeof(bool)
                    || valueProp == null || !valueProp.CanRead || !valueProp.CanWrite || valueProp.PropertyType != typeof(float))
                    throw new InvalidOperationException("Volume ColorAdjustments lacks writable postExposure parameter");
                return (peField, pe, overrideProp, valueProp);
            }

            public static VolumeExposureBinding Create(Component volume)
            {
                ValidateTarget(volume);
                if (volume == null) return null;
                var vt = volume.GetType();
                var sharedField = vt.GetField("sharedProfile", PubInst);
                var profileProp = vt.GetProperty("profile", PubInst);
                if (sharedField == null || profileProp == null || !profileProp.CanRead || !profileProp.CanWrite)
                    throw new ArgumentException("Volume component lacks sharedProfile field or profile property", nameof(volume));
                var hasInstantiated = vt.GetMethod("HasInstantiatedProfile", PubInst, null, Type.EmptyTypes, null);
                if (hasInstantiated == null || hasInstantiated.ReturnType != typeof(bool))
                    throw new InvalidOperationException("Volume component lacks HasInstantiatedProfile() to establish profile ownership safely");
                var originalShared = sharedField.GetValue(volume) as UnityEngine.Object;
                var (targetProfile, ownsProfile) = AcquireTargetProfile(volume, sharedField, profileProp, hasInstantiated, originalShared);
                System.Reflection.MethodInfo tryGetBound = null;
                System.Reflection.FieldInfo componentsField = null;
                System.Reflection.FieldInfo isDirtyField = null;
                object component = null;
                bool ownsComponent = false;
                try
                {
                    var caType = Type.GetType("UnityEngine.Rendering.Universal.ColorAdjustments, Unity.RenderPipelines.Universal.Runtime")
                        ?? vt.Assembly.GetType("UnityEngine.Rendering.Universal.ColorAdjustments");
                    if (caType == null)
                        throw new InvalidOperationException("Volume exposure binding requires URP ColorAdjustments");
                    var profileType = targetProfile.GetType();
                    var (tryGet, add) = FindProfileMethods(profileType);
                    if (tryGet == null)
                        throw new InvalidOperationException("Volume profile lacks TryGet<T>");
                    tryGetBound = tryGet.MakeGenericMethod(caType);
                    var args = new object[] { null };
                    component = (bool)tryGetBound.Invoke(targetProfile, args) ? args[0] : null;
                    if (component == null)
                    {
                        if (add == null)
                            throw new InvalidOperationException("Volume profile lacks ColorAdjustments and cannot Add it");
                        if (!ownsProfile)
                        {
                            componentsField = profileType.GetField("components", PubInst);
                            var compList = componentsField?.GetValue(targetProfile) as System.Collections.IList;
                            if (compList == null || compList.IsReadOnly)
                                throw new InvalidOperationException("Volume profile lacks mutable components list needed to restore added ColorAdjustments");
                            isDirtyField = profileType.GetField("isDirty", PubInst);
                            if (isDirtyField != null && isDirtyField.FieldType != typeof(bool)) isDirtyField = null;
                        }
                        component = add.MakeGenericMethod(caType).Invoke(targetProfile, new object[] { false });
                        ownsComponent = component != null;
                    }
                    if (component == null)
                        throw new InvalidOperationException("Volume profile could not provide ColorAdjustments");
                    var (peField, pe, overrideProp, valueProp) = ReadWritableExposure(component);
                    return new VolumeExposureBinding(volume, hasInstantiated, profileProp, originalShared,
                        targetProfile, ownsProfile, tryGetBound, componentsField, isDirtyField, component, ownsComponent,
                        peField, pe, overrideProp, valueProp, true, (bool)overrideProp.GetValue(pe), (float)valueProp.GetValue(pe));
                }
                catch
                {
                    new VolumeExposureBinding(volume, hasInstantiated, profileProp, originalShared,
                        targetProfile, ownsProfile, tryGetBound, componentsField, isDirtyField, component, ownsComponent,
                        null, null, null, null, false, false, 0f).Restore();
                    throw;
                }
            }

            private bool IsComponentAlive() =>
                _component is UnityEngine.Object obj ? obj != null : _component != null;

            private bool RemoveOwnedComponent()
            {
                if (_targetProfile == null || _componentsField == null || !IsComponentAlive()) return false;
                var list = _componentsField.GetValue(_targetProfile) as System.Collections.IList;
                if (list == null || list.IsReadOnly) return false;
                for (int i = 0; i < list.Count; i++)
                {
                    if (!ReferenceEquals(list[i], _component)) continue;
                    list.RemoveAt(i);
                    _isDirtyField?.SetValue(_targetProfile, true);
                    return true;
                }
                return false;
            }

            private UnityEngine.Object ReadCurrentProfile() =>
                _volume != null && (bool)_hasInstantiatedMethod.Invoke(_volume, null)
                    ? _profileProp.GetValue(_volume) as UnityEngine.Object
                    : null;

            private bool IsBoundExposureCurrent()
            {
                if (_targetProfile == null || _tryGetMethod == null || _postExposureField == null
                    || _postExposureParam == null || !IsComponentAlive())
                    return false;
                var args = new object[] { null };
                return (bool)_tryGetMethod.Invoke(_targetProfile, args)
                    && ReferenceEquals(args[0], _component)
                    && ReferenceEquals(_postExposureField.GetValue(_component), _postExposureParam);
            }

            private bool IsLiveTargetCurrent() =>
                !_restored && _targetProfile != null
                && ReferenceEquals(ReadCurrentProfile(), _targetProfile)
                && IsBoundExposureCurrent();

            public void Apply(float exposureEv)
            {
                if (!IsLiveTargetCurrent()) return;
                _overrideProp.SetValue(_postExposureParam, true);
                _valueProp.SetValue(_postExposureParam, exposureEv);
            }

            public void Restore()
            {
                if (_restored) return;
                _restored = true;
                UnityEngine.Object current = ReadCurrentProfile();
                if (_ownsProfile)
                {
                    if (_volume != null && _targetProfile != null && ReferenceEquals(current, _targetProfile))
                        _profileProp.SetValue(_volume, null);
                    if (_targetProfile != null && !ReferenceEquals(_targetProfile, _originalSharedProfile))
                        UnityEngine.Object.Destroy(_targetProfile);
                    return;
                }
                if (_targetProfile == null) return;
                if (_ownsComponent)
                {
                    if (RemoveOwnedComponent() && _component is UnityEngine.Object addedObj && addedObj != null)
                        UnityEngine.Object.Destroy(addedObj);
                }
                else if (_hasOriginalExposure && IsBoundExposureCurrent())
                {
                    _overrideProp.SetValue(_postExposureParam, _originalOverrideState);
                    _valueProp.SetValue(_postExposureParam, _originalValue);
                }
            }
        }

        private static WeakReference<AshfoxWorldHandle> s_renderSettingsOwner;
        private static RenderSettingsSnapshot s_sharedRenderSettingsSnapshot;
        private bool _renderSettingsBound;
        private LightSnapshot _lightSnapshot;
        private VolumeExposureBinding _volumeBinding;
        private readonly List<WetMaterialSnapshot> _wetSnapshots = new List<WetMaterialSnapshot>();
        private readonly List<WaterRendererSnapshot> _waterRendererSnapshots = new List<WaterRendererSnapshot>();

        private static bool IsRenderSettingsOwner(AshfoxWorldHandle target) =>
            s_renderSettingsOwner != null && s_renderSettingsOwner.TryGetTarget(out var owner) && ReferenceEquals(owner, target);

        public bool IsWorldAtmosphereBound =>
            _renderSettingsBound || _lightSnapshot != null || _volumeBinding != null ||
            _wetSnapshots.Count > 0 || _waterRendererSnapshots.Count > 0;

        public void ConfigureWorldAtmosphere(
            Light sunLight = null,
            Component postVolume = null,
            Material[] wetMaterials = null,
            Renderer[] waterRenderers = null,
            bool bindRenderSettings = true)
        {
            if (_disposed) return;
            // Validate all supplied targets and manifest/look data before mutating any state.
            VolumeExposureBinding.ValidateTarget(postVolume);
            (Renderer renderer, AshfoxNodeMeta meta, int?[] bodyIndices, ResolvedWater[] resolved)[] resolvedWater = null;
            if (waterRenderers != null)
            {
                resolvedWater = new (Renderer, AshfoxNodeMeta, int?[], ResolvedWater[])[waterRenderers.Length];
                for (int i = 0; i < waterRenderers.Length; i++)
                {
                    var r = waterRenderers[i];
                    if (r == null) continue;
                    var (meta, bodyIndices, resolved) = ResolveRendererWaterSlots(r);
                    resolvedWater[i] = (r, meta, bodyIndices, resolved);
                }
            }
            _ = EvaluateNativeLook(ResolveActiveTimeStage());

            bool rebindingSameVolume = postVolume != null && _volumeBinding != null && _volumeBinding.Targets(postVolume);
            VolumeExposureBinding nextVolume = postVolume != null && !rebindingSameVolume
                ? VolumeExposureBinding.Create(postVolume) : null;
            bool wasOwner = _renderSettingsBound && IsRenderSettingsOwner(this);
            bool released = false;
            try
            {
                ReleaseScopedAtmosphereBindings(releaseGlobals: !bindRenderSettings && wasOwner);
                released = true;
                _sunLight = sunLight;
                if (sunLight != null) _lightSnapshot = LightSnapshot.Capture(sunLight);
                _volumeBinding = rebindingSameVolume ? VolumeExposureBinding.Create(postVolume) : nextVolume;
                nextVolume = null;
                if (wetMaterials != null)
                {
                    var seenWet = new HashSet<Material>();
                    for (int i = 0; i < wetMaterials.Length; i++)
                    {
                        var m = wetMaterials[i];
                        if (m == null || !seenWet.Add(m)) continue;
                        bool isWater = AshfoxWorldBatch.IsWaterMaterialName(m.name) || m.HasProperty("_Extinction");
                        bool hasWet = m.HasProperty("_AshfoxEntitySurfaceWetness");
                        bool hasSmo = m.HasProperty("_Smoothness") || m.HasProperty("_Glossiness") || m.HasProperty("_Roughness");
                        if (AshfoxWetBinding.IsEligibleWetMaterial(hasWet, isWater, hasSmo))
                            _wetSnapshots.Add(WetMaterialSnapshot.Capture(m));
                    }
                }
                if (resolvedWater != null)
                {
                    for (int i = 0; i < resolvedWater.Length; i++)
                    {
                        var (r, meta, bodyIndices, resolved) = resolvedWater[i];
                        if (r == null) continue;
                        var orig = r.sharedMaterials != null ? (Material[])r.sharedMaterials.Clone() : Array.Empty<Material>();
                        _waterRendererSnapshots.Add(new WaterRendererSnapshot { renderer = r, originalMaterials = orig });
                        ApplyResolvedWaterMaterials(r, meta, bodyIndices, resolved);
                    }
                }
                if (bindRenderSettings)
                {
                    if (s_sharedRenderSettingsSnapshot == null)
                        s_sharedRenderSettingsSnapshot = RenderSettingsSnapshot.Capture();
                    s_renderSettingsOwner = new WeakReference<AshfoxWorldHandle>(this);
                    _renderSettingsBound = true;
                }
                ApplyAtmosphereStage();
            }
            catch
            {
                nextVolume?.Restore();
                if (released)
                {
                    ReleaseScopedAtmosphereBindings(releaseGlobals: bindRenderSettings || wasOwner);
                    _sunLight = null;
                    CurrentNativeLook = null;
                }
                throw;
            }
        }

        private void ReleaseScopedAtmosphereBindings(bool releaseGlobals)
        {
            _lightSnapshot?.Restore();
            _lightSnapshot = null;
            _volumeBinding?.Restore();
            _volumeBinding = null;
            for (int i = 0; i < _wetSnapshots.Count; i++) _wetSnapshots[i].Restore();
            _wetSnapshots.Clear();
            for (int i = 0; i < _waterRendererSnapshots.Count; i++) _waterRendererSnapshots[i].Restore();
            _waterRendererSnapshots.Clear();
            if (releaseGlobals)
            {
                if (IsRenderSettingsOwner(this))
                {
                    s_sharedRenderSettingsSnapshot?.Restore();
                    s_sharedRenderSettingsSnapshot = null;
                    s_renderSettingsOwner = null;
                }
                _renderSettingsBound = false;
            }
        }

        public void UnbindWorldAtmosphere()
        {
            ReleaseScopedAtmosphereBindings(releaseGlobals: true);
            _sunLight = null;
            CurrentNativeLook = null;
        }

        private void ApplyBoundWetMaterials()
        {
            if (_wetSnapshots.Count == 0) return;
            bool hasFloor = Look?.grade != null && Look.grade.hasWetRoughnessFloor;
            float floorR = hasFloor ? Look.grade.wetRoughnessFloor : AshfoxWetBinding.DefaultWetRoughnessFloor;
            for (int i = 0; i < _wetSnapshots.Count; i++)
            {
                var snap = _wetSnapshots[i];
                var m = snap.material;
                if (m == null) continue;
                float wetRough = AshfoxWetBinding.WetRoughness(snap.dryRoughness, 1f, _wetSurface, floorR, _wetPuddle);
                float smoothness = AshfoxWetBinding.RoughnessToSmoothness(wetRough);
                if (snap.hasSmoothness) m.SetFloat("_Smoothness", smoothness);
                if (snap.hasGlossiness) m.SetFloat("_Glossiness", smoothness);
                if (snap.hasRoughness) m.SetFloat("_Roughness", wetRough);
                if (snap.hasEntityWet) m.SetFloat("_AshfoxEntitySurfaceWetness", _wetSurface);
                if (snap.hasRippleRate) m.SetFloat("_AshfoxRippleRate", _wetRippleRate);
            }
        }

        private void BindSun(Vector3 sunDir, Color tint, float energy)
        {
            if (_sunLight == null) return;
            _sunLight.type = LightType.Directional;
            _sunLight.color = tint;
            _sunLight.intensity = energy;
            _sunLight.transform.rotation = Quaternion.LookRotation(-sunDir, Vector3.up);
        }

        public void ApplyAtmosphereStage()
        {
            Shader.SetGlobalFloat("_AshfoxPomSteps", _tier.pomSteps);
            Shader.SetGlobalFloat("_AshfoxPomShadowSteps", _tier.pomShadowSteps);
            Shader.SetGlobalFloat("_AshfoxPomEnable", 1f);
            var st = ResolveActiveTimeStage();
            float gain = AshfoxSdkTuning.EmissiveGain(st.stage);
            var nativeLook = EvaluateNativeLook(st);
            CurrentNativeLook = nativeLook;
            var (sunDir, _, zenith, horizon, _, fogDensity, _, _, _, key, _, _, _) =
                EvaluateAtmosphereLighting(st);
            BindSun(nativeLook.lightDir, nativeLook.sunColor, nativeLook.sunIntensity);
            if (_renderSettingsBound && IsRenderSettingsOwner(this))
            {
                RenderSettings.fog = nativeLook.fogEnabled;
                RenderSettings.fogMode = FogMode.ExponentialSquared;
                RenderSettings.fogColor = nativeLook.fogColor;
                RenderSettings.fogDensity = nativeLook.fogDensity;
                RenderSettings.ambientMode = UnityEngine.Rendering.AmbientMode.Trilight;
                RenderSettings.ambientSkyColor = nativeLook.skyColor;
                RenderSettings.ambientEquatorColor = nativeLook.equatorColor;
                RenderSettings.ambientGroundColor = nativeLook.groundColor;
                if (_sunLight != null) RenderSettings.sun = _sunLight;
            }
            _volumeBinding?.Apply(nativeLook.exposureEv);
            var block = Look == null ? Color.black : Bytes(Look.blockLightRgb).linear * (gain * Look.nightEmissiveGain);
            Shader.SetGlobalColor("_AshfoxBlockLight", block);
            Shader.SetGlobalColor("_AshfoxSunColor", key);
            Shader.SetGlobalVector("_AshfoxSunDir", sunDir);
            Shader.SetGlobalColor("_AshfoxZenithColor", zenith);
            Shader.SetGlobalColor("_AshfoxHorizonColor", horizon);
            Shader.SetGlobalFloat("_AshfoxFogDensity", fogDensity);
            Shader.SetGlobalFloat("_AshfoxFogHeightFalloff", Look?.fogHeightFalloff ?? Atmo.defaultFogHeightFalloff);
            var clouds = Look?.clouds;
            _cloudDensity = clouds != null && clouds.hasDensity ? Mathf.Max(0f, clouds.density) : Atmo.defaultCloudDensity;
            _cloudContrast = clouds != null && clouds.hasContrast ? Mathf.Max(0f, clouds.contrast) : Atmo.defaultCloudContrast;
            Shader.SetGlobalFloat("_AshfoxFogRefY", Manifest.seaLevel);
            var mist = Look?.valleyMist;
            Shader.SetGlobalVector("_AshfoxValleyMist", new Vector4(mist?.altitude ?? 0f,
                Mathf.Max(0f, mist?.density ?? 0f) * Atmo.valleyMistExtinctionScale, 0f, 0f));
            _waterFogDensity = fogDensity;
            _hasWaterAtmosphere = true; _waterSunDir = sunDir; _waterSunColor = key;
            _waterSkyColor = zenith; _waterHorizonColor = horizon;
            PushWaterAtmosphere();
            PushFloraWind();
            foreach (var material in _scatterMaterials) ApplyScatterReflection(material);
            PushWetnessGlobals();
            PushShoreGlobals();
            PushPhysicalHorizonBasis(sunDir.y, key.linear, zenith.linear, horizon.linear,
                Look?.mieHalo ?? Atmo.defaultMieHalo, Look?.alpenglow ?? Atmo.defaultAlpenglow);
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
        // URP camera depth/opaque textures drive water refraction and the opaque RGB Beer-Lambert composite.
        private static float RenderPipelineFlag(string prop)
        {
            var rp = UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline;
            var pi = rp != null ? rp.GetType().GetProperty(prop) : null;
            return pi != null && pi.PropertyType == typeof(bool) && (bool)pi.GetValue(rp) ? 1f : 0f;
        }
        // Water is one opaque pass over the scene colour captured after opaques. Built-in captures it through
        // the shader's named GrabPass; URP needs each camera's opaque texture, requested here per camera.
        // Without it the shader composites over an opaque bed colour and this logs once.
        private float WaterSceneColorFlag()
        {
            if (UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline == null) return 1f;
            int configured = RequireUrpCameraColorTextures();
            if (configured > 0 || RenderPipelineFlag("supportsCameraOpaqueTexture") > 0.5f) return 1f;
            if (configured < 0 && !_waterSceneColorWarned)
            {
                _waterSceneColorWarned = true;
                Debug.LogWarning("Ashfox: water needs the URP camera opaque texture (requiresColorTexture or the pipeline Opaque Texture); compositing water over an opaque bed colour without refraction");
            }
            return 0f;
        }
        // Cameras whose URP additional data now requires the opaque texture; -1 when that API is unavailable.
        private static int RequireUrpCameraColorTextures()
        {
            var dataType = Type.GetType("UnityEngine.Rendering.Universal.UniversalAdditionalCameraData, Unity.RenderPipelines.Universal.Runtime");
            var prop = dataType?.GetProperty("requiresColorTexture");
            int count = Camera.allCamerasCount;
            if (prop == null || !prop.CanWrite || prop.PropertyType != typeof(bool)) return -1;
            if (count == 0) return 0;
            var cams = new Camera[count];
            count = Camera.GetAllCameras(cams);
            int configured = 0;
            for (int i = 0; i < count; i++)
            {
                var cam = cams[i];
                if (cam == null) continue;
                var data = cam.GetComponent(dataType);
                if (data == null) data = cam.gameObject.AddComponent(dataType);
                if (data == null) continue;
                prop.SetValue(data, true);
                configured++;
            }
            return configured;
        }
        // Live stage sun and sky for water optics: pushed to every bound water material on each stage change and to materials bound later.
        private void ApplyWaterAtmosphere(Material m)
        {
            if (m == null) return;
            if (m.HasProperty("_HasDepthTex")) m.SetFloat("_HasDepthTex", RenderPipelineFlag("supportsCameraDepthTexture"));
            if (m.HasProperty("_HasOpaqueTex")) m.SetFloat("_HasOpaqueTex", WaterSceneColorFlag());
            if (m.HasProperty("_WaterCausticOctaves")) m.SetFloat("_WaterCausticOctaves", _tier.waterCausticOctaves);
            if (!_hasWaterAtmosphere) return;
            if (Look?.clouds != null && m.HasProperty("_CloudCoverage")) m.SetFloat("_CloudCoverage", Look.clouds.coverage);
            if (m.HasProperty("_CloudDensity")) m.SetFloat("_CloudDensity", _cloudDensity);
            if (m.HasProperty("_CloudContrast")) m.SetFloat("_CloudContrast", _cloudContrast);
            if (m.HasProperty("_SunDir")) m.SetVector("_SunDir", _waterSunDir);
            if (m.HasProperty("_SunColor")) m.SetColor("_SunColor", _waterSunColor);
            if (m.HasProperty("_SkyColor")) m.SetColor("_SkyColor", _waterSkyColor);
            if (m.HasProperty("_HorizonColor")) m.SetColor("_HorizonColor", _waterHorizonColor);
            if (m.HasProperty("_FogDensity")) m.SetFloat("_FogDensity", _waterFogDensity);
        }
        private void PushWaterAtmosphere()
        {
            ApplyWaterAtmosphere(_waterMaterial);
            ForEachLiveMaterial(_waterMaterials, ApplyWaterAtmosphere);
        }
        private void PushWaterFloat(string prop, float val, Camera camera)
        {
            Shader.SetGlobalFloat(prop, val);
            if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetFloat(prop, val);
            if (!HasVisibleWaterInFrustum(camera)) return;
            ForEachLiveMaterial(_waterMaterials, m => { if (m.HasProperty(prop)) m.SetFloat(prop, val); });
        }
        public static void ConfigureInteriorPropCulling(Camera cam)
        {
            if (cam == null) return;
            var dists = cam.layerCullDistances;
            if (dists != null && dists.Length == 32 && dists[AshfoxInteriorPropLayer] <= 0f)
            {
                dists[AshfoxInteriorPropLayer] = AshfoxInteriorCullDistM;
                cam.layerCullDistances = dists;
                cam.layerCullSpherical = true;
            }
        }
        public static Texture2DArray BuildTerrainTexture2DArray(Texture2D atlas, int cols, int rows, int tilePx, int layerCount, bool linear)
        {
            if (atlas == null || cols <= 0 || rows <= 0 || tilePx <= 0 || layerCount <= 0 || layerCount > 255 ||
                (long)cols * rows < layerCount || (long)cols * tilePx != atlas.width || (long)rows * tilePx != atlas.height) return null;
            var arr = new Texture2DArray(tilePx, tilePx, layerCount, atlas.format, true, linear) { wrapMode = TextureWrapMode.Repeat, filterMode = FilterMode.Trilinear, anisoLevel = 16 };
            for (int l = 0; l < layerCount; l++)
            {
                int x0 = (l % cols) * tilePx; int y0 = atlas.height - (l / cols + 1) * tilePx;
                Graphics.CopyTexture(atlas, 0, 0, x0, y0, tilePx, tilePx, arr, l, 0, 0, 0);
            }
            arr.Apply(true, false); return arr;
        }
        private static void BindDepths(IReadOnlyList<float> depths)
        {
            if (depths.Count > 256) throw new InvalidDataException("Terrain layer index exceeds byte range");
            var packed = new Vector4[256];
            for (int i = 0; i < depths.Count; i++) packed[i] = new Vector4(depths[i],0,0,0);
            Shader.SetGlobalVectorArray("_AshfoxDepths", packed);
        }

        private static void ApplyTerrainArraysToMaterial(Material m, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float scale, float fadeEnd)
        {
            if (m == null) return;
            if (m.HasProperty("_BaseArr")) m.SetTexture("_BaseArr", baseArr);
            if (m.HasProperty("_OrmhArr") && ormhArr != null) m.SetTexture("_OrmhArr", ormhArr);
            if (m.HasProperty("_NormArr") && normArr != null) m.SetTexture("_NormArr", normArr);
            if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", Mathf.Clamp(scale, 0f, 0.05f));
            if (m.HasProperty("_PomFadeStart")) m.SetFloat("_PomFadeStart", AshfoxSdkTuning.PomFadeStartM);
            if (m.HasProperty("_TileSize")) m.SetFloat("_TileSize", baseArr.width);
            if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd);
        }
        private static void ApplyTerrainArraysToRenderer(Renderer r, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float scale, float fadeEnd)
        {
            if (r == null || IsWaterRenderer(r)) return;
            foreach (var m in r.sharedMaterials) ApplyTerrainArraysToMaterial(m, baseArr, ormhArr, normArr, scale, fadeEnd);
        }
        public static void BindTerrainArray(GameObject scope, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            Shader.SetGlobalFloat("_AshfoxPomEnable", 1f);
            if (scope == null || baseArr == null) return;
            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) ApplyTerrainArraysToRenderer(r, baseArr, ormhArr, normArr, scale, fadeEnd);
        }
        public static void BindTerrainPom(GameObject scope, Texture2D heightMap, float scale = AshfoxSdkTuning.PomHeightScale, float fadeEnd = AshfoxSdkTuning.PomFadeEndM)
        {
            if (scope == null || heightMap == null) return;
            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) {
                foreach (var m in r.sharedMaterials) {
                    if (m == null || IsWaterRenderer(r)) continue;
                    if (m.HasProperty("_ParallaxMap")) { m.SetTexture("_ParallaxMap", heightMap); if (m.HasProperty("_Parallax")) m.SetFloat("_Parallax", scale); m.EnableKeyword("_PARALLAXMAP"); }
                    if (m.HasProperty("_HeightMap")) { m.SetTexture("_HeightMap", heightMap); if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", scale); if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd); }
                }
            }
        }
// @ashfox:adapter-world-end
